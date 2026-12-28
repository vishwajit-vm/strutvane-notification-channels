/**
 * Delivery building blocks without an app: the transport's retry and error mapping, RFC 8291
 * encryption (the RFC's own test vector) and RFC 8292 VAPID, quiet hours (windows over midnight,
 * time zones, DST), preference precedence, the deferral job and the SMS providers.
 */
import { createPublicKey, verify } from 'node:crypto'
import { HttpClientError, type QueuedNotification } from '@strutvane/framework'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { fromClientError, retryAfterSeconds, Transport } from '../src/http/transport.ts'
import { Deferral, MIN_DEFER_SECONDS } from '../src/preferences/deferral.ts'
import { isTimeZone, localMinute, quietUntil, TIME } from '../src/preferences/quiet-hours.ts'
import { allows, switchable } from '../src/preferences/resolve.ts'
import {
  encryptPayload,
  MAX_PLAINTEXT,
  subscriptionKeys,
  vapidAuthorization,
} from '../src/push/crypto.ts'
import { checkVapidKeys, fromBase64Url, generateVapidKeys } from '../src/push/keys.ts'
import { LogSmsProvider, OUTBOX_SIZE } from '../src/sms/log-provider.ts'
import { TwilioSmsProvider } from '../src/sms/twilio-provider.ts'
import { MemoryLogger } from './helpers/app.ts'

/** A fake Twilio API secret (never a real one). */
const FAKE_SECRET = 'shh' // trufflehog:ignore

type Fetch = NonNullable<ConstructorParameters<typeof Transport>[0]['fetcher']>

function response(status: number, body = '', headers: Record<string, string> = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(headers),
    url: 'https://x.example.com',
    body: Buffer.from(body),
    text: () => body,
    json: () => JSON.parse(body) as unknown,
  }
}

interface SeenOptions {
  readonly allow?: readonly string[]
  readonly timeoutMs?: number
}

function transport(
  answers: (() => unknown)[],
  attempts = 3,
  extra: { readonly allow?: readonly string[]; readonly timeoutMs?: number } = {},
) {
  const logger = new MemoryLogger()
  const waits: number[] = []
  const seen: SeenOptions[] = []
  let calls = 0
  let clock = 0
  const fetcher = (async (_url: URL, options: SeenOptions) => {
    seen.push(options)
    const answer = answers[Math.min(calls++, answers.length - 1)]
    return answer?.()
  }) as unknown as Fetch
  const sut = new Transport({
    logger,
    timeoutMs: extra.timeoutMs ?? 1000,
    attempts,
    allow: extra.allow ?? [],
    fetcher,
    resolver: async () => ['93.184.216.34'],
    // Waiting moves the fake clock, so the overall deadline can be tested without real time.
    sleep: async (ms) => {
      waits.push(ms)
      clock += ms
    },
    now: () => clock,
  })
  const post = (isPublic?: boolean) =>
    sut.post({
      channel: 'slack',
      url: new URL('https://hooks.slack.com/services/secret'),
      headers: {},
      body: '{}',
      ...(isPublic === undefined ? {} : { public: isPublic }),
    })
  return { post, waits, logger, seen, calls: () => calls }
}

describe('Transport', () => {
  it('returns 2xx and 4xx answers, with text and lenient JSON', async () => {
    const ok = transport([() => response(200, '{"a":1}')])
    const answer = await ok.post()
    expect([answer.status, answer.ok, answer.text(), answer.json()]).toEqual([
      200,
      true,
      '{"a":1}',
      { a: 1 },
    ])
    const bad = transport([() => response(400, 'not json')])
    const refused = await bad.post()
    expect([refused.status, refused.json()]).toEqual([400, undefined])
  })

  it('retries 5xx and 429 with backoff, honours Retry-After, and gives up after the last attempt', async () => {
    const t = transport([
      () => response(503),
      () => response(429, '', { 'retry-after': '2' }),
      () => response(200),
    ])
    expect((await t.post()).status).toBe(200)
    expect(t.waits).toEqual([500, 2000])
    const down = transport([() => response(502)], 2)
    await expect(down.post()).rejects.toMatchObject({
      code: 'nc_provider_unavailable',
      retryable: true,
      status: 502,
    })
    expect(down.calls()).toBe(2)
    // A long Retry-After is not waited for here: the queue retries the job later.
    const later = transport([() => response(429, '', { 'retry-after': '3600' })])
    await expect(later.post()).rejects.toMatchObject({ code: 'nc_rate_limited', retryable: true })
    expect(later.calls()).toBe(1)
    expect(later.logger.dump()).toContain('"retryAfter":3600')
    expect(later.logger.dump()).not.toContain('secret')
  })

  it('keeps every attempt and wait inside one deadline (timeout + 10 s)', async () => {
    // Retry-After 8 s twice would be 16 s of waiting; the budget is 1 s + 10 s.
    const t = transport(
      [
        () => response(429, '', { 'retry-after': '8' }),
        () => response(429, '', { 'retry-after': '8' }),
        () => response(200),
      ],
      5,
    )
    await expect(t.post()).rejects.toMatchObject({ code: 'nc_rate_limited', retryable: true })
    expect(t.waits).toEqual([8000])
    expect(t.calls()).toBe(2)
    // The second attempt only gets what is left of the deadline.
    expect(t.seen.map((o) => o.timeoutMs)).toEqual([1000, 1000])
    // 5 s timeout, 15 s budget: after a 12 s Retry-After only 3 s remain for the next attempt.
    const tight = transport(
      [() => response(429, '', { 'retry-after': '12' }), () => response(200)],
      3,
      { timeoutMs: 5000 },
    )
    expect((await tight.post()).status).toBe(200)
    expect(tight.seen.map((o) => o.timeoutMs)).toEqual([5000, 3000])
  })

  it('applies http.allow to webhooks only, never to always-public providers', async () => {
    const t = transport([() => response(200)], 1, { allow: ['10.0.0.0/8'] })
    await t.post()
    await t.post(true)
    expect(t.seen.map((o) => o.allow)).toEqual([['10.0.0.0/8'], []])
  })

  it('refuses redirects and never retries a permanent failure', async () => {
    const redirect = transport([() => response(301, '', { location: 'http://10.0.0.1/' })])
    await expect(redirect.post()).rejects.toMatchObject({
      code: 'nc_redirect_refused',
      retryable: false,
    })
    expect(redirect.calls()).toBe(1)
    const blocked = transport([
      () => {
        throw new HttpClientError('ssrf_blocked', 'private')
      },
    ])
    await expect(blocked.post()).rejects.toMatchObject({ code: 'nc_blocked_address' })
    expect(blocked.calls()).toBe(1)
    const flaky = transport([
      () => {
        throw new HttpClientError('connection_failed', 'reset')
      },
      () => response(200),
    ])
    expect((await flaky.post()).status).toBe(200)
  })

  it('maps every client error to a delivery error', () => {
    const map = (code: string) => {
      const error = fromClientError(new HttpClientError(code as never, 'm'), 'teams')
      return `${error.code}:${error.retryable}`
    }
    expect(map('ssrf_blocked')).toBe('nc_blocked_address:false')
    expect(map('too_many_redirects')).toBe('nc_redirect_refused:false')
    expect(map('timeout')).toBe('nc_timeout:true')
    expect(map('dns_failed')).toBe('nc_network:true')
    expect(map('connection_failed')).toBe('nc_network:true')
    expect(map('response_too_large')).toBe('nc_provider_rejected:false')
    expect(map('invalid_url')).toBe('nc_invalid_route:false')
    expect(fromClientError(new Error('x'), 'teams')).toMatchObject({
      code: 'nc_network',
      reason: 'unexpected',
    })
  })

  it('reads Retry-After seconds only', () => {
    expect(retryAfterSeconds(null)).toBeUndefined()
    expect(retryAfterSeconds(' 5 ')).toBe(5)
    expect(retryAfterSeconds('Wed, 21 Oct 2026 07:28:00 GMT')).toBeUndefined()
    expect(retryAfterSeconds('-1')).toBeUndefined()
  })
})

describe('web push crypto', () => {
  const UA =
    'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'
  const AUTH = 'BTBZMqHH6r4Tts7J_aSIgg'

  it('reproduces the RFC 8291 Section 5 example exactly', () => {
    const keys = subscriptionKeys({ p256dh: UA, auth: AUTH })
    expect(keys).toBeDefined()
    if (keys === undefined) return
    const body = encryptPayload(
      Buffer.from('V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24', 'base64url'),
      keys,
      {
        salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'),
        senderPrivateKey: Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url'),
      },
    )
    expect(body.toString('base64url')).toBe(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    )
  })

  it('refuses broken subscription keys and oversized payloads', () => {
    expect(subscriptionKeys({ p256dh: UA, auth: 'AAAA' })).toBeUndefined()
    expect(subscriptionKeys({ p256dh: 'AAAA', auth: AUTH })).toBeUndefined()
    expect(subscriptionKeys({ p256dh: '***', auth: AUTH })).toBeUndefined()
    const keys = subscriptionKeys({ p256dh: UA, auth: AUTH })
    if (keys === undefined) throw new Error('keys')
    expect(() => encryptPayload(Buffer.alloc(MAX_PLAINTEXT + 1), keys)).toThrow(RangeError)
    // A fresh salt and sender key every time: two encryptions never match.
    const a = encryptPayload(Buffer.from('x'), keys)
    const b = encryptPayload(Buffer.from('x'), keys)
    expect(a.equals(b)).toBe(false)
    expect(encryptPayload(Buffer.alloc(MAX_PLAINTEXT), keys).length).toBeLessThanOrEqual(4096 + 86)
  })

  it('always generates a 32-byte private key, even when the scalar starts with zero bytes', () => {
    // Node's ECDH drops leading zero bytes; about 1 key in 256 used to come out at 31 bytes and be
    // refused by checkVapidKeys. 2,000 keys miss that case with a chance of about 1 in 2,500.
    for (let i = 0; i < 2000; i++) {
      const keys = generateVapidKeys()
      expect(fromBase64Url(keys.privateKey)?.length).toBe(32)
      if (fromBase64Url(keys.privateKey)?.[0] === 0)
        expect(() => checkVapidKeys({ ...keys, subject: 'mailto:ops@example.com' })).not.toThrow()
    }
  })

  it('signs a VAPID token for the push service origin, valid for 12 hours', () => {
    const pair = generateVapidKeys()
    const keys = checkVapidKeys({ ...pair, subject: 'mailto:ops@example.com' })
    const now = Date.UTC(2026, 11, 28)
    const header = vapidAuthorization('https://push.example.com', keys, now)
    const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header)
    expect(match?.[4]).toBe(pair.publicKey)
    expect(JSON.parse(Buffer.from(match?.[1] ?? '', 'base64url').toString())).toEqual({
      typ: 'JWT',
      alg: 'ES256',
    })
    expect(JSON.parse(Buffer.from(match?.[2] ?? '', 'base64url').toString())).toEqual({
      aud: 'https://push.example.com',
      exp: now / 1000 + 12 * 3600,
      sub: 'mailto:ops@example.com',
    })
    const point = Buffer.from(pair.publicKey, 'base64url')
    const key = createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: point.subarray(1, 33).toString('base64url'),
        y: point.subarray(33).toString('base64url'),
      },
      format: 'jwk',
    })
    expect(
      verify(
        'sha256',
        Buffer.from(`${match?.[1]}.${match?.[2]}`),
        { key, dsaEncoding: 'ieee-p1363' },
        Buffer.from(match?.[3] ?? '', 'base64url'),
      ),
    ).toBe(true)
  })
})

describe('quiet hours', () => {
  const at = (iso: string) => Date.parse(iso)

  it('knows windows within a day and over midnight', () => {
    const night = { start: '22:00', end: '07:00', timezone: 'UTC' }
    expect(quietUntil(night, at('2026-12-28T21:59:30Z'))).toBeUndefined()
    expect(quietUntil(night, at('2026-12-28T22:00:00Z'))).toBe(at('2026-12-29T07:00:00Z'))
    expect(quietUntil(night, at('2026-12-29T06:59:59Z'))).toBe(at('2026-12-29T07:00:00Z'))
    expect(quietUntil(night, at('2026-12-29T07:00:00Z'))).toBeUndefined()
    const lunch = { start: '12:00', end: '13:00', timezone: 'UTC' }
    expect(quietUntil(lunch, at('2026-12-28T12:30:00Z'))).toBe(at('2026-12-28T13:00:00Z'))
    expect(quietUntil(lunch, at('2026-12-28T13:30:00Z'))).toBeUndefined()
    expect(
      quietUntil({ start: '09:00', end: '09:00', timezone: 'UTC' }, at('2026-12-28T09:00:00Z')),
    ).toBeUndefined()
  })

  it('uses the user’s time zone, across a DST change', () => {
    const berlin = { start: '22:00', end: '07:00', timezone: 'Europe/Berlin' }
    // 21:30 UTC is 22:30 in Berlin in winter (UTC+1).
    expect(quietUntil(berlin, at('2026-12-28T21:30:00Z'))).toBe(at('2026-12-29T06:00:00Z'))
    // The night of 28-29 March 2026 loses an hour: a minute count still ends inside the morning.
    const until = quietUntil(berlin, at('2026-03-28T22:30:00Z')) ?? 0
    expect(localMinute(until, 'Europe/Berlin')).toBeGreaterThanOrEqual(7 * 60)
    expect(localMinute(at('2026-12-28T00:00:00Z'), 'Asia/Kolkata')).toBe(5 * 60 + 30)
  })

  it('checks times and zones', () => {
    expect(TIME.test('23:59')).toBe(true)
    expect(TIME.test('24:00')).toBe(false)
    expect(isTimeZone('America/New_York')).toBe(true)
    expect(isTimeZone('Mars/Olympus')).toBe(false)
    expect(isTimeZone('../etc')).toBe(false)
    expect(isTimeZone(1)).toBe(false)
  })

  it('never defers by more than a day (property)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1439 }),
        fc.integer({ min: 0, max: 1439 }),
        fc.integer({ min: Date.UTC(2026, 0, 1), max: Date.UTC(2027, 0, 1) }),
        (start, end, now) => {
          const hhmm = (m: number) =>
            `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
          const until = quietUntil({ start: hhmm(start), end: hhmm(end), timezone: 'UTC' }, now)
          if (until !== undefined) {
            expect(until).toBeGreaterThan(now - 60_000)
            expect(until - now).toBeLessThanOrEqual(24 * 3600 * 1000)
          }
        },
      ),
    )
  })
})

describe('preference precedence', () => {
  const type = (
    over: Partial<{ channels: readonly string[] | null; default: boolean; locked: boolean }> = {},
  ) => ({
    type: 'invoice-paid',
    label: 'Paid',
    channels: null,
    default: true,
    locked: false,
    ...over,
  })

  it('takes the most specific choice, then the type default', () => {
    const choices = [
      { type: '*', channel: '*', enabled: false },
      { type: '*', channel: 'sms', enabled: true },
      { type: 'invoice-paid', channel: '*', enabled: false },
      { type: 'invoice-paid', channel: 'slack', enabled: true },
    ]
    expect(allows(choices, 'invoice-paid', 'slack', type())).toBe(true)
    expect(allows(choices, 'invoice-paid', 'sms', type())).toBe(false)
    // A type the app did not list is not governed: wildcards don't reach it.
    expect(allows(choices, 'other', 'sms', undefined)).toBe(true)
    expect(allows(choices, 'other', 'teams', undefined)).toBe(true)
    expect(allows(choices, 'invoice-paid', 'teams', type())).toBe(false)
    expect(allows([], 'invoice-paid', 'sms', type({ default: false }))).toBe(false)
    expect(allows([], 'unknown', 'sms', undefined)).toBe(true)
  })

  it('always allows locked types and channels outside the type’s list', () => {
    const off = [{ type: '*', channel: '*', enabled: false }]
    expect(allows(off, 'invoice-paid', 'sms', type({ locked: true }))).toBe(true)
    expect(allows(off, 'invoice-paid', 'teams', type({ channels: ['sms'] }))).toBe(true)
    expect(switchable(type({ channels: ['sms'] }), 'sms')).toBe(true)
    expect(switchable(undefined, 'sms')).toBe(true)
  })
})

describe('Deferral', () => {
  const delivery = (over: Record<string, unknown> = {}) =>
    ({
      id: 'n1',
      type: 'invoice-paid',
      notifiable: { type: 'users', id: '1' },
      tenantId: 't1',
      context: { locale: 'de' },
      ...over,
    }) as never

  it('enqueues the same delivery at the window end, at least a minute ahead', async () => {
    const jobs: QueuedNotification[] = []
    const registered: unknown[] = []
    const deferral = new Deferral(
      () => ({ enqueue: async (job) => void jobs.push(job) }),
      () => ({ register: (c: unknown) => void registered.push(c) }) as never,
      () => 1_000_000,
    )
    const notification = { data: { n: 1 }, constructor: class {} } as never
    expect(await deferral.defer(notification, delivery(), 'sms', 1_000_000 + 10_000)).toBe(true)
    expect(jobs[0]).toEqual({
      id: 'n1',
      type: 'invoice-paid',
      data: { n: 1 },
      channel: 'sms',
      notifiable: { kind: 'key', type: 'users', id: '1' },
      locale: 'de',
      tenantId: 't1',
      afterCommit: false,
      options: { delaySeconds: MIN_DEFER_SECONDS },
    })
    expect(registered).toHaveLength(1)
    await deferral.defer(
      notification,
      delivery({ tenantId: undefined, context: {} }),
      'sms',
      1_000_000 + 7_200_000,
    )
    expect(jobs[1]).not.toHaveProperty('locale')
    expect(jobs[1]).not.toHaveProperty('tenantId')
    expect(jobs[1]?.options).toEqual({ delaySeconds: 7200 })
  })

  it('does nothing without a queue or a notifiable key', async () => {
    const manager = () => ({ register: () => undefined }) as never
    const none = new Deferral(
      () => undefined,
      manager,
      () => 0,
    )
    expect(await none.defer({} as never, delivery(), 'sms', 0)).toBe(false)
    const queue = new Deferral(
      () => ({ enqueue: async () => undefined }),
      manager,
      () => 0,
    )
    expect(await queue.defer({} as never, delivery({ notifiable: undefined }), 'sms', 0)).toBe(
      false,
    )
  })
})

describe('SMS providers', () => {
  it('keeps the last 50 texts in the log outbox', async () => {
    const logger = new MemoryLogger()
    const provider = new LogSmsProvider(logger)
    for (let i = 0; i < OUTBOX_SIZE + 5; i++)
      await provider.send(
        { to: '+15550000000', content: `n${i}`, from: undefined },
        { notificationId: `id${i}`, tenantId: undefined },
      )
    expect(provider.outbox).toHaveLength(OUTBOX_SIZE)
    expect(provider.outbox[0]?.content).toBe('n5')
    expect(logger.dump()).not.toContain('n54')
  })

  it('Twilio: refuses without an account, uses an API key and a messaging service', async () => {
    const sent: { url: string; headers: Record<string, string>; body: string }[] = []
    const fake = {
      post: async (request: { url: URL; headers: Record<string, string>; body: string }) => {
        sent.push({ url: request.url.href, headers: request.headers, body: request.body })
        return {
          status: 400,
          ok: false,
          headers: new Headers(),
          text: () => '',
          json: () => 'nope',
        }
      },
    } as unknown as Transport
    const settings = {
      accountSid: undefined,
      authToken: undefined,
      apiKey: undefined,
      apiSecret: undefined,
      messagingServiceSid: undefined,
    }
    const sms = { to: '+15551234567', content: 'hi', from: undefined }
    const context = { notificationId: 'n', tenantId: undefined }
    await expect(new TwilioSmsProvider(settings, fake).send(sms, context)).rejects.toMatchObject({
      reason: 'twilio_not_configured',
    })
    const sid = `AC${'1'.repeat(32)}`
    const key = `SK${'2'.repeat(32)}`
    const service = `MG${'3'.repeat(32)}`
    const provider = new TwilioSmsProvider(
      {
        ...settings,
        accountSid: sid,
        apiKey: key,
        apiSecret: FAKE_SECRET,
        messagingServiceSid: service,
      },
      fake,
    )
    await expect(provider.send(sms, context)).rejects.toMatchObject({
      code: 'nc_provider_rejected',
      reason: 'twilio_rejected',
      status: 400,
    })
    expect(sent[0]?.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`)
    expect(sent[0]?.headers['authorization']).toBe(
      `Basic ${Buffer.from(`${key}:${FAKE_SECRET}`).toString('base64')}`,
    )
    expect(Object.fromEntries(new URLSearchParams(sent[0]?.body))).toEqual({
      To: '+15551234567',
      Body: 'hi',
      MessagingServiceSid: service,
    })
  })
})
