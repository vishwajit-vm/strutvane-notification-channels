/**
 * The small pure modules: settings (strict, every refusal names the setting), Twilio and VAPID
 * checks, the outbound-URL rules, text and redaction helpers, routes, errors and the rate limiter.
 */
import { createECDH } from 'node:crypto'
import {
  AnonymousNotifiable,
  MemoryCacheStore,
  Notification,
  notifiable,
} from '@strutvane/framework'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  ChannelDeliveryError,
  configError,
  errorCode,
  invalid,
  isDeliveryError,
  isNcError,
  issue,
  isTenantRequired,
  isUniqueViolation,
  MAX_ISSUES,
  NcError,
} from '../src/errors.ts'
import { checkOutboundUrl, hostAllowed, isLocalEnvironment, isSafeLink } from '../src/hosts.ts'
import { isPackageChannel } from '../src/names.ts'
import {
  checkVapidKeys,
  fromBase64Url,
  generateVapidKeys,
  publicKeyOf,
  toBase64Url,
} from '../src/push/keys.ts'
import { ChannelRateLimiter } from '../src/rate-limit.ts'
import { maskPhone, originOf } from '../src/redact.ts'
import { phoneRoute, routeOf } from '../src/routes.ts'
import { checkTwilio, resolveSettings } from '../src/settings.ts'
import { codePoints, hasControl, isCleanText, utf8Bytes } from '../src/text.ts'
import { StepClock } from './helpers/app.ts'

const HEX = '0123456789abcdef0123456789abcdef'
/** Fake credentials (never real ones). */
const FAKE_TOKEN = 'tok' // trufflehog:ignore
const CREDENTIAL_URL = 'https://u:p@a.com' // trufflehog:ignore

describe('resolveSettings', () => {
  it('has safe defaults', () => {
    const settings = resolveSettings(undefined)
    expect(settings.channels).toEqual(['slack', 'teams', 'sms'])
    expect(settings.http).toEqual({ timeoutMs: 10_000, attempts: 3, allow: [] })
    expect(settings.slack.hosts).toEqual(['hooks.slack.com', 'hooks.slack-gov.com'])
    expect(settings.sms).toMatchObject({
      driver: 'log',
      from: undefined,
      allowLogInProduction: false,
    })
    expect(settings.webPush.keys).toBeUndefined()
    expect(settings.preferences).toMatchObject({
      notifiable: 'users',
      quietHours: 'defer',
      permission: null,
      screenPermission: 'notification-channels.preferences',
    })
    expect(settings.path).toBe('/api/_notification-channels')
    expect(settings.routes).toBe(true)
  })

  it('reads every setting, trimming env values and de-duplicating lists', () => {
    const keys = generateVapidKeys()
    const settings = resolveSettings({
      channels: ['slack', 'slack', 'web-push'],
      http: { timeoutMs: 500, attempts: 1, allow: ['10.0.0.0/8'] },
      slack: { hosts: ['*.example.com'], rateLimit: { max: 2, perSeconds: 10 } },
      teams: { hosts: ['*'] },
      sms: {
        driver: ' twilio ',
        from: 'ACME',
        allowLogInProduction: true,
        twilio: { accountSid: ' ' },
      },
      webPush: {
        ...keys,
        subject: 'https://example.com/contact',
        ttlSeconds: 0,
        maxSubscriptions: 1,
      },
      preferences: {
        notifiable: 'members',
        quietHours: 'skip',
        urgentTypes: ['security-alert'],
        permission: 'notifications.manage',
        screenPermission: null,
        types: {
          'a-b': { channels: null },
          digest: { label: 'Digest', channels: ['mail'], default: false, locked: true },
        },
      },
      path: '/api/_prefs',
      routes: false,
    })
    expect(settings.channels).toEqual(['slack', 'web-push'])
    expect(settings.sms).toMatchObject({
      driver: 'twilio',
      from: 'ACME',
      twilio: { accountSid: undefined },
    })
    expect(settings.webPush.keys?.publicKey).toBe(keys.publicKey)
    expect(settings.preferences.types).toEqual({
      'a-b': { type: 'a-b', label: 'a-b', channels: null, default: true, locked: false },
      digest: { type: 'digest', label: 'Digest', channels: ['mail'], default: false, locked: true },
    })
    expect(settings.preferences.screenPermission).toBeNull()
    expect(settings.routes).toBe(false)
  })

  it.each<[string, unknown, RegExp]>([
    ['not an object', 'x', /notificationChannels must be an object/],
    ['unknown key', { colour: 1 }, /colour is not a setting/],
    ['unknown nested key', { http: { proxy: 1 } }, /http\.proxy is not a setting/],
    ['unknown channel', { channels: ['pager'] }, /channels must only hold/],
    ['too many channels', { channels: Array.from({ length: 101 }, () => 'sms') }, /at most 100/],
    ['timeout too small', { http: { timeoutMs: 1 } }, /http\.timeoutMs must be a whole number/],
    ['attempts not whole', { http: { attempts: 1.5 } }, /http\.attempts/],
    ['allow *', { http: { allow: ['*'] } }, /wildcards are not allowed/],
    ['allow everything (IPv4)', { http: { allow: ['0.0.0.0/0'] } }, /wider than \/8/],
    ['allow everything (IPv6)', { http: { allow: ['::/0'] } }, /wider than \/32/],
    ['allow a bad prefix', { http: { allow: ['10.0.0.0/33'] } }, /not a valid CIDR range/],
    ['allow a wildcard host', { http: { allow: ['*.com'] } }, /wildcards are not allowed/],
    ['allow metadata', { http: { allow: ['169.254.169.254/32'] } }, /metadata or link-local/],
    ['allow a range over metadata', { http: { allow: ['169.0.0.0/8'] } }, /metadata or link-local/],
    ['allow IPv6 metadata', { http: { allow: ['fd00:ec2::254'] } }, /metadata or link-local/],
    [
      'allow mapped metadata',
      { http: { allow: ['::ffff:169.254.169.254'] } },
      /metadata or link-local/,
    ],
    ['allow link-local IPv6', { http: { allow: ['fe80::/64'] } }, /metadata or link-local/],
    ['bad country prefix', { sms: { allowedCountries: ['44'] } }, /sms\.allowedCountries/],
    ['bad host', { slack: { hosts: ['https://x'] } }, /slack\.hosts must only hold/],
    [
      'bad rate limit',
      { teams: { rateLimit: { max: 0, perSeconds: 1 } } },
      /teams\.rateLimit\.max/,
    ],
    ['bad driver', { sms: { driver: 'Twilio!' } }, /sms\.driver/],
    ['driver not a string', { sms: { driver: 1 } }, /sms\.driver must be a string/],
    ['bad sender', { sms: { from: '12345' } }, /SMS_FROM must be/],
    ['bad boolean', { sms: { allowLogInProduction: 'yes' } }, /must be true or false/],
    ['web push without keys', { channels: ['web-push'] }, /needs VAPID_PUBLIC_KEY/],
    ['bad notifiable', { preferences: { notifiable: 'Users!' } }, /preferences\.notifiable/],
    ['bad quiet hours', { preferences: { quietHours: 'drop' } }, /"defer" or "skip"/],
    ['bad permission', { preferences: { permission: 'manage' } }, /permission name/],
    ['bad types', { preferences: { types: [] } }, /keyed by notification type/],
    ['bad type name', { preferences: { types: { 'Bad Type': {} } } }, /is not a notification type/],
    ['* as type', { preferences: { types: { '*': {} } } }, /is not a notification type/],
    [
      'bad label',
      { preferences: { types: { a: { label: 'x\u202E' } } } },
      /label must be plain text/,
    ],
    [
      'bad type channels',
      { preferences: { types: { a: { channels: ['Bad!'] } } } },
      /channels must only hold/,
    ],
    [
      'too many types',
      {
        preferences: {
          types: Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`t${i}`, {}])),
        },
      },
      /at most 200/,
    ],
    ['bad urgent type', { preferences: { urgentTypes: ['A B'] } }, /urgentTypes/],
    ['bad path', { path: '/api/prefs' }, /path must be/],
    ['bad routes', { routes: 1 }, /routes must be true or false/],
  ])('refuses %s', (_name, value, message) => {
    expect(() => resolveSettings(value)).toThrow(message)
    try {
      resolveSettings(value)
    } catch (error) {
      expect(error).toMatchObject({ code: 'nc_invalid_config', status: 500 })
    }
  })
})

describe('checkTwilio', () => {
  const base = {
    accountSid: `AC${HEX}`,
    authToken: FAKE_TOKEN,
    apiKey: undefined,
    apiSecret: undefined,
    messagingServiceSid: undefined,
  }
  it('accepts an auth token or an API key, and a sender or a messaging service', () => {
    expect(() => checkTwilio(base, '+15550000000')).not.toThrow()
    expect(() =>
      checkTwilio(
        { ...base, authToken: undefined, apiKey: `SK${HEX}`, apiSecret: 's' },
        '+15550000000',
      ),
    ).not.toThrow()
    expect(() => checkTwilio({ ...base, messagingServiceSid: `MG${HEX}` }, undefined)).not.toThrow()
  })
  it.each<[string, Record<string, unknown>, string | undefined, RegExp]>([
    ['no account', { accountSid: undefined }, '+1', /TWILIO_ACCOUNT_SID/],
    ['bad account', { accountSid: 'AC123' }, '+1', /TWILIO_ACCOUNT_SID/],
    ['bad key', { apiKey: 'SK1', apiSecret: 's' }, '+1', /TWILIO_API_KEY/],
    ['key without secret', { apiKey: `SK${HEX}` }, '+1', /TWILIO_API_SECRET/],
    ['no credentials', { authToken: undefined }, '+1', /Set TWILIO_AUTH_TOKEN/],
    ['bad service', { messagingServiceSid: 'MG1' }, '+1', /TWILIO_MESSAGING_SERVICE_SID/],
    ['no sender', {}, undefined, /Set SMS_FROM/],
  ])('refuses %s', (_name, change, from, message) => {
    expect(() => checkTwilio({ ...base, ...change }, from)).toThrow(message)
  })
})

describe('VAPID keys', () => {
  it('generates a pair that checks, and refuses broken or mismatched keys', () => {
    const keys = generateVapidKeys()
    const checked = checkVapidKeys({ ...keys, subject: 'mailto:ops@example.com' })
    expect(checked.publicKey).toBe(keys.publicKey)
    expect(checked.signingKey.asymmetricKeyType).toBe('ec')
    expect(JSON.stringify(checked)).not.toContain(keys.privateKey)
    const other = generateVapidKeys()
    const subject = 'mailto:ops@example.com'
    expect(() =>
      checkVapidKeys({ publicKey: undefined, privateKey: keys.privateKey, subject }),
    ).toThrow(/needs VAPID/)
    expect(() =>
      checkVapidKeys({ publicKey: 'AAAA', privateKey: keys.privateKey, subject }),
    ).toThrow(/VAPID_PUBLIC_KEY is not/)
    expect(() =>
      checkVapidKeys({ publicKey: keys.publicKey, privateKey: 'AAAA', subject }),
    ).toThrow(/VAPID_PRIVATE_KEY is not a base64url/)
    expect(() =>
      checkVapidKeys({
        publicKey: keys.publicKey,
        privateKey: toBase64Url(Buffer.alloc(32)),
        subject,
      }),
    ).toThrow(/not a valid P-256/)
    expect(() =>
      checkVapidKeys({ publicKey: keys.publicKey, privateKey: other.privateKey, subject }),
    ).toThrow(/not one key pair/)
    for (const bad of [undefined, 'http://example.com', 'not a url', `mailto:${'a'.repeat(200)}`])
      expect(() => checkVapidKeys({ ...keys, subject: bad })).toThrow(/VAPID_SUBJECT/)
  })

  it('decodes base64url strictly and refuses points off the curve', () => {
    expect(fromBase64Url('')).toBeUndefined()
    expect(fromBase64Url('a+b/')).toBeUndefined()
    expect(fromBase64Url('AQID==')).toEqual(Buffer.from([1, 2, 3]))
    expect(publicKeyOf(Buffer.alloc(64))).toBeUndefined()
    expect(publicKeyOf(Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]))).toBeUndefined()
    const ecdh = createECDH('prime256v1')
    ecdh.generateKeys()
    expect(publicKeyOf(ecdh.getPublicKey())).toBeDefined()
  })
})

describe('outbound URLs', () => {
  const rules = {
    channel: 'slack',
    hosts: ['hooks.slack.com', '*.example.com'],
    environment: 'production',
  }
  const reason = (raw: unknown, env = 'production'): string | undefined => {
    try {
      checkOutboundUrl(raw, { ...rules, environment: env })
      return undefined
    } catch (error) {
      return isDeliveryError(error) ? `${error.code}:${error.reason}` : 'other'
    }
  }

  it('allows https to an allowed host only, without credentials, fragments or ports', () => {
    expect(checkOutboundUrl('https://hooks.slack.com/services/x', rules).hostname).toBe(
      'hooks.slack.com',
    )
    expect(checkOutboundUrl(new URL('https://a.example.com/x'), rules).hostname).toBe(
      'a.example.com',
    )
    expect(reason(42)).toBe('nc_invalid_route:not_a_url')
    expect(reason('nope')).toBe('nc_invalid_route:not_a_url')
    expect(reason(`https://hooks.slack.com/${'x'.repeat(2048)}`)).toBe('nc_invalid_route:not_a_url')
    expect(reason('http://hooks.slack.com/x')).toBe('nc_invalid_route:not_https')
    expect(reason('https://u:p@hooks.slack.com/x')).toBe('nc_invalid_route:credentials') // trufflehog:ignore
    expect(reason('https://hooks.slack.com/x#y')).toBe('nc_invalid_route:fragment')
    expect(reason('https://hooks.slack.com:444/x')).toBe('nc_invalid_route:port')
    expect(reason('https://example.com/x')).toBe('nc_host_not_allowed:host_not_allowed')
    expect(reason('https://hooks.slack.com.evil.com/x')).toBe(
      'nc_host_not_allowed:host_not_allowed',
    )
    // Local and testing allow plain http and ports, for a receiver on this machine.
    expect(reason('http://hooks.slack.com:8080/x', 'local')).toBeUndefined()
  })

  it('matches host patterns exactly (property: a suffix never matches without a dot)', () => {
    expect(hostAllowed('HOOKS.slack.com', ['hooks.slack.com'])).toBe(true)
    expect(hostAllowed('example.com', ['*.example.com'])).toBe(false)
    expect(hostAllowed('anything', ['*'])).toBe(true)
    expect(isLocalEnvironment('testing')).toBe(true)
    expect(isLocalEnvironment('staging')).toBe(false)
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z]{1,10}$/), (label) => {
        expect(hostAllowed(`${label}example.com`, ['*.example.com'])).toBe(false)
        expect(hostAllowed(`${label}.example.com`, ['*.example.com'])).toBe(true)
      }),
    )
  })

  it('accepts only safe links', () => {
    expect(isSafeLink('https://a.example.com', 'production')).toBe(true)
    expect(isSafeLink('/a/b', 'production', true)).toBe(true)
    for (const bad of [
      '',
      1,
      '/a',
      '//evil.com',
      'javascript:alert(1)',
      'http://a.example.com',
      CREDENTIAL_URL,
      'nope',
    ])
      expect(isSafeLink(bad, 'production'), String(bad)).toBe(false)
    expect(isSafeLink('/a\u0000', 'production', true)).toBe(false)
    expect(isSafeLink('/a\\b', 'production', true)).toBe(false)
  })
})

describe('text and redaction', () => {
  it('finds control and bidi characters, counts code points and bytes', () => {
    expect(hasControl('a\nb')).toBe(false)
    expect(hasControl('a\nb', false)).toBe(true)
    for (const char of ['\u0000', '\u007f', '\u0085', '\u2028', '\u2029', '\u202e', '\u2066'])
      expect(hasControl(`x${char}`), char.codePointAt(0)?.toString(16)).toBe(true)
    expect(codePoints('😀a')).toBe(2)
    expect(utf8Bytes('€')).toBe(3)
    expect(isCleanText('ok', 2)).toBe(true)
    expect(isCleanText('', 2)).toBe(false)
    expect(isCleanText('abc', 2)).toBe(false)
    expect(isCleanText(1, 2)).toBe(false)
  })

  it('masks phone numbers and keeps only a URL origin', () => {
    expect(maskPhone('+919812345678')).toBe('+91******5678')
    expect(maskPhone('+12345')).toBe('+***')
    expect(originOf('https://hooks.slack.com/services/secret')).toBe('https://hooks.slack.com')
    expect(originOf(new URL('https://a.example.com/x'))).toBe('https://a.example.com')
    expect(originOf('nope')).toBe('invalid')
    fc.assert(
      fc.property(fc.stringMatching(/^\+[1-9][0-9]{7,14}$/), (phone) => {
        const masked = maskPhone(phone)
        const digits = phone.slice(1)
        // Only the first two and last four digits remain; the rest are stars, one per digit.
        expect(masked).toBe(
          `+${digits.slice(0, 2)}${'*'.repeat(digits.length - 6)}${digits.slice(-4)}`,
        )
      }),
    )
  })
})

describe('routes', () => {
  class Ping extends Notification<Record<string, never>> {
    static override readonly type: string = 'ping'
    via(): readonly string[] {
      return ['sms']
    }
  }

  it('looks up the general hook, then the channel hook, never on anonymous ones', () => {
    const ping = new Ping({})
    const general = notifiable({ type: 'users', id: '1', routes: { sms: '+15550000000' } })
    expect(routeOf(general, 'sms', ping)).toBe('+15550000000')
    const specific = {
      notificationKey: () => ({ type: 'users', id: '1' }),
      routeNotificationFor: () => null,
      routeNotificationForWebPush: () => ({ endpoint: 'x' }),
    }
    expect(routeOf(specific, 'web-push', ping)).toEqual({ endpoint: 'x' })
    expect(routeOf({ routeNotificationForSms: () => undefined }, 'sms', ping)).toBeUndefined()
    expect(routeOf(new AnonymousNotifiable(), 'sms', ping)).toBeUndefined()
  })

  it('normalises phone numbers to E.164', () => {
    expect(phoneRoute('+1 (555) 123-4567')).toBe('+15551234567')
    expect(phoneRoute('5551234567')).toBeUndefined()
    expect(phoneRoute(15551234567)).toBeUndefined()
    expect(phoneRoute(`+1${'5'.repeat(40)}`)).toBeUndefined()
  })
})

describe('errors', () => {
  it('builds problems and issues from the catalog', () => {
    const error = invalid(Array.from({ length: 30 }, (_, i) => issue(['p', i], 'required')))
    expect(error).toMatchObject({ code: 'nc_validation_failed', status: 422 })
    expect(error.issues).toHaveLength(MAX_ISSUES)
    expect(issue(['x'], 'too_many', { max: 3 })).toMatchObject({ field: 'x', params: { max: 3 } })
    expect(issue(['x'], 'no_such_code').message).toBe('The value is invalid.')
    expect(isNcError(configError('x'))).toBe(true)
    expect(isNcError(new Error('x'))).toBe(false)
    expect(new NcError('nc_rate_limited', { hint: 'h' })).toMatchObject({ status: 429, hint: 'h' })
    const delivery = new ChannelDeliveryError('nc_timeout', 'sms', {
      retryable: true,
      status: 504,
      cause: new Error('c'),
    })
    expect(delivery.message).toContain('(sms, HTTP 504)')
    expect(delivery.cause).toBeInstanceOf(Error)
    expect(
      new ChannelDeliveryError('nc_network', 'x', { retryable: true, message: 'm' }).message,
    ).toBe('m')
  })

  it('recognises tenant and unique errors from every engine, and gives log-safe codes', () => {
    const named = (name: string, code?: string) => Object.assign(new Error('m'), { name, code })
    expect(isTenantRequired(named('TenantRequiredError'))).toBe(true)
    expect(isTenantRequired(named('Error', 'tenant_required'))).toBe(true)
    expect(isTenantRequired('x')).toBe(false)
    for (const code of ['23505', 'SQLITE_CONSTRAINT_UNIQUE', 'ER_DUP_ENTRY', 'unique_violation'])
      expect(isUniqueViolation(named('Error', code))).toBe(true)
    expect(isUniqueViolation(named('UniqueViolationError'))).toBe(true)
    expect(isUniqueViolation(named('Error'))).toBe(false)
    expect(isUniqueViolation(null)).toBe(false)
    expect(errorCode(named('Error', 'ECONNRESET'))).toBe('ECONNRESET')
    expect(errorCode(named('TypeError', 'has spaces in it'))).toBe('TypeError')
    expect(errorCode({ name: 'a b' })).toBe('error')
    expect(errorCode('x')).toBe('error')
  })

  it('names the package channels', () => {
    expect(isPackageChannel('slack')).toBe(true)
    expect(isPackageChannel('mail')).toBe(false)
  })
})

describe('ChannelRateLimiter', () => {
  it('counts per channel and tenant, and refuses over the limit (retryable)', async () => {
    const store = new MemoryCacheStore({ clock: new StepClock() })
    const limiter = new ChannelRateLimiter(() => store, new Uint8Array(32).fill(1))
    const limit = { max: 1, perSeconds: 60 }
    await limiter.hit('sms', 't1', limit)
    await expect(limiter.hit('sms', 't1', limit)).rejects.toMatchObject({
      code: 'nc_rate_limited',
      reason: 'channel_limit',
      retryable: true,
    })
    await limiter.hit('sms', 't2', limit)
    await limiter.hit('sms', undefined, limit)
  })

  it('counts a recipient across tenants under a keyed hash the cache never sees in the clear', async () => {
    const store = new MemoryCacheStore({ clock: new StepClock() })
    const keys: string[] = []
    const watched = new Proxy(store, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver)
        if (typeof value !== 'function') return value
        return (key: unknown, ...rest: unknown[]) => {
          if (typeof key === 'string') keys.push(key)
          return Reflect.apply(value, target, [key, ...rest])
        }
      },
    })
    const limit = { max: 1, perSeconds: 60 }
    const one = new ChannelRateLimiter(() => watched, new Uint8Array(32).fill(1))
    await one.hitRecipient('sms', '+15550000000', limit)
    await expect(one.hitRecipient('sms', '+15550000000', limit)).rejects.toMatchObject({
      code: 'nc_rate_limited',
      reason: 'recipient_limit',
    })
    await one.hitRecipient('sms', '+15550000001', limit)
    expect(keys.join(' ')).not.toContain('5550000000')
    expect(one.subject('+15550000000')).toMatch(/^[0-9a-f]{32}$/)
    // Another key gives another hash: a leaked cache can't be reversed by hashing every number.
    const other = new ChannelRateLimiter(() => store, new Uint8Array(32).fill(2))
    expect(other.subject('+15550000000')).not.toBe(one.subject('+15550000000'))
  })
})
