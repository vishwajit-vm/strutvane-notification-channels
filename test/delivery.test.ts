/**
 * Delivery building blocks without an app: the transport's retry and error mapping, RFC 8291
 * encryption (the RFC's own test vector) and RFC 8292 VAPID, quiet hours (windows over midnight,
 * time zones, DST), preference precedence, the deferral job and the SMS providers.
 */
import { createPublicKey, verify } from 'node:crypto'
import { HttpClientError, MemoryCacheStore, type QueuedNotification } from '@strutvane/framework'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { dnsTimeout, isExtraRefused, type ResolverLike, resolveHost } from '../src/http/resolver.ts'
import { fromClientError, retryAfterSeconds, Transport } from '../src/http/transport.ts'
import {
  DEFERRAL_WINDOW_SECONDS,
  Deferral,
  DeferralBudget,
  type DelayingQueues,
  isQueuedClass,
  MAX_DEFERRALS,
  MAX_JITTER_SECONDS,
  MIN_DEFER_SECONDS,
} from '../src/preferences/deferral.ts'
import { isTimeZone, localMinute, quietUntil, TIME } from '../src/preferences/quiet-hours.ts'
import { allows, switchable } from '../src/preferences/resolve.ts'
import {
  encryptPayload,
  MAX_PLAINTEXT,
  subscriptionKeys,
  vapidAuthorization,
} from '../src/push/crypto.ts'
import { checkVapidKeys, fromBase64Url, generateVapidKeys } from '../src/push/keys.ts'
import { SENT_TTL_SECONDS } from '../src/sent.ts'
import { LogSmsProvider, OUTBOX_SIZE } from '../src/sms/log-provider.ts'
import { TwilioSmsProvider } from '../src/sms/twilio-provider.ts'
import { MemoryLogger, StepClock } from './helpers/app.ts'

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
      code: 'notification_channels_provider_unavailable',
      retryable: true,
      status: 502,
    })
    expect(down.calls()).toBe(2)
    // A long Retry-After is not waited for here: the queue retries the job later.
    const later = transport([() => response(429, '', { 'retry-after': '3600' })])
    await expect(later.post()).rejects.toMatchObject({
      code: 'notification_channels_rate_limited',
      retryable: true,
    })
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
    await expect(t.post()).rejects.toMatchObject({
      code: 'notification_channels_rate_limited',
      retryable: true,
    })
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
      code: 'notification_channels_redirect_refused',
      retryable: false,
    })
    expect(redirect.calls()).toBe(1)
    const blocked = transport([
      () => {
        throw new HttpClientError('ssrf_blocked', 'private')
      },
    ])
    await expect(blocked.post()).rejects.toMatchObject({
      code: 'notification_channels_blocked_address',
    })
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
    expect(map('ssrf_blocked')).toBe('notification_channels_blocked_address:false')
    expect(map('too_many_redirects')).toBe('notification_channels_redirect_refused:false')
    expect(map('timeout')).toBe('notification_channels_timeout:true')
    expect(map('dns_failed')).toBe('notification_channels_network:true')
    expect(map('connection_failed')).toBe('notification_channels_network:true')
    expect(map('response_too_large')).toBe('notification_channels_provider_rejected:false')
    expect(map('invalid_url')).toBe('notification_channels_invalid_route:false')
    expect(fromClientError(new Error('x'), 'teams')).toMatchObject({
      code: 'notification_channels_network',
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

  it('never defers by more than a day (property)', async () => {
    await fc.assert(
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
    labelKey: 'notification-channels.types.invoice-paid',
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
  const delaying = (keeps = true): DelayingQueues => ({
    defaultConnection: 'database',
    keepsDelayedJobs: (name) => keeps && name !== 'sync',
  })
  const manager = () => ({ register: () => undefined }) as never
  class Queued {
    static readonly queue = { connection: 'redis', queue: 'notify' }
    readonly data = { n: 1 }
  }
  class Plain {
    readonly data = { n: 1 }
  }

  it('enqueues the same delivery at the window end plus jitter, on the class connection', async () => {
    const jobs: QueuedNotification[] = []
    const registered: unknown[] = []
    const deferral = new Deferral({
      queue: () => ({ enqueue: async (job) => void jobs.push(job) }),
      manager: () => ({ register: (c: unknown) => void registered.push(c) }) as never,
      queues: () => delaying(),
      now: () => 1_000_000,
      jitter: () => 30,
    })
    const notification = new Queued() as never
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
      options: { connection: 'redis', queue: 'notify', delaySeconds: MIN_DEFER_SECONDS + 30 },
    })
    expect(registered).toEqual([Queued])
    await deferral.defer(
      new Plain() as never,
      delivery({ tenantId: undefined, context: {} }),
      'sms',
      1_000_000 + 7_200_000,
    )
    expect(jobs[1]).not.toHaveProperty('locale')
    expect(jobs[1]).not.toHaveProperty('tenantId')
    expect(jobs[1]?.options).toEqual({ delaySeconds: 7230 })
  })

  it('keeps the jitter between 0 and 10 minutes, at random by default', async () => {
    const jobs: QueuedNotification[] = []
    const make = (jitter?: () => number) =>
      new Deferral({
        queue: () => ({ enqueue: async (job) => void jobs.push(job) }),
        manager,
        queues: () => delaying(),
        now: () => 0,
        ...(jitter === undefined ? {} : { jitter }),
      })
    await make(() => 10_000).defer(new Plain() as never, delivery(), 'sms', 0)
    await make(() => -5).defer(new Plain() as never, delivery(), 'sms', 0)
    for (let i = 0; i < 20; i++) await make().defer(new Plain() as never, delivery(), 'sms', 0)
    const delays = jobs.map((job) => job.options.delaySeconds ?? 0)
    expect(delays[0]).toBe(MIN_DEFER_SECONDS + MAX_JITTER_SECONDS)
    expect(delays[1]).toBe(MIN_DEFER_SECONDS)
    for (const delay of delays) {
      expect(delay).toBeGreaterThanOrEqual(MIN_DEFER_SECONDS)
      expect(delay).toBeLessThanOrEqual(MIN_DEFER_SECONDS + MAX_JITTER_SECONDS)
    }
  })

  it('refuses without a queue, a notifiable key or a connection that keeps delayed jobs', async () => {
    const enqueue = async () => undefined
    const build = (over: Partial<ConstructorParameters<typeof Deferral>[0]>) =>
      new Deferral({
        queue: () => ({ enqueue }),
        manager,
        queues: () => delaying(),
        now: () => 0,
        ...over,
      })
    const plain = new Plain() as never
    expect(await build({ queue: () => undefined }).defer(plain, delivery(), 'sms', 0)).toBe(false)
    expect(await build({}).defer(plain, delivery({ notifiable: undefined }), 'sms', 0)).toBe(false)
    expect(await build({ queues: () => undefined }).defer(plain, delivery(), 'sms', 0)).toBe(false)
    expect(await build({ queues: () => delaying(false) }).defer(plain, delivery(), 'sms', 0)).toBe(
      false,
    )
    class OnSync {
      static readonly queue = { connection: 'sync' }
      readonly data = {}
    }
    expect(await build({}).defer(new OnSync() as never, delivery(), 'sms', 0)).toBe(false)
  })

  it('refuses to defer the same delivery again from inside its own enqueue', async () => {
    const jobs: QueuedNotification[] = []
    let inner: boolean | undefined
    const deferral: Deferral = new Deferral({
      queue: () => ({
        async enqueue(job) {
          jobs.push(job)
          // A driver that runs the job inline would reach the pipeline (and this call) again.
          inner = await deferral.defer(new Plain() as never, delivery(), 'sms', 0)
        },
      }),
      manager,
      queues: () => delaying(),
      now: () => 0,
    })
    expect(await deferral.defer(new Plain() as never, delivery(), 'sms', 0)).toBe(true)
    expect(inner).toBe(false)
    expect(jobs).toHaveLength(1)
  })

  it('defers one delivery a few times at most, and never when the budget store fails', async () => {
    const store = new MemoryCacheStore({ clock: new StepClock() })
    const budget = new DeferralBudget(
      () => store,
      (value) => `h${value.length}`,
      2,
    )
    const jobs: QueuedNotification[] = []
    const deferral = new Deferral({
      queue: () => ({ enqueue: async (job) => void jobs.push(job) }),
      manager,
      queues: () => delaying(),
      now: () => 0,
      budget,
    })
    const results: boolean[] = []
    for (let i = 0; i < 3; i++)
      results.push(await deferral.defer(new Plain() as never, delivery(), 'sms', 0))
    expect(results).toEqual([true, true, false])
    expect(jobs).toHaveLength(2)
    // Another channel of the same notification has its own budget.
    expect(await deferral.defer(new Plain() as never, delivery(), 'slack', 0)).toBe(true)
    const broken = new DeferralBudget(
      () => ({ increment: async () => Promise.reject(new Error('down')) }) as never,
      (value) => value,
    )
    expect(await broken.take('n1', 'sms')).toBe(false)
    expect(MAX_DEFERRALS).toBe(5)
    expect(DEFERRAL_WINDOW_SECONDS).toBeLessThan(SENT_TTL_SECONDS)
  })

  it('tells queued classes from plain ones', () => {
    expect(isQueuedClass(new Queued() as never)).toBe(true)
    expect(isQueuedClass(new Plain() as never)).toBe(false)
    class Off {
      static readonly queue = false
      readonly data = {}
    }
    expect(isQueuedClass(new Off() as never)).toBe(false)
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
      code: 'notification_channels_provider_rejected',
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

describe('the package resolver and the extra refused addresses', () => {
  const fake = (v4: () => Promise<string[]>, v6: () => Promise<string[]>) => {
    const made: { timeout: number; tries: number }[] = []
    let cancelled = 0
    return {
      made,
      cancelled: () => cancelled,
      make: (options: { timeout: number; tries: number }): ResolverLike => {
        made.push(options)
        return { resolve4: v4, resolve6: v6, cancel: () => void cancelled++ }
      },
    }
  }

  it('asks A and AAAA once, within the timeout, and keeps what answered', async () => {
    const both = fake(
      async () => ['93.184.216.34'],
      async () => ['2606:2800:220:1::1'],
    )
    expect(await resolveHost('hooks.slack.com', 3000, both.make)).toEqual([
      '93.184.216.34',
      '2606:2800:220:1::1',
    ])
    expect(both.made).toEqual([{ timeout: 3000, tries: 1 }])
    const v4only = fake(
      async () => ['93.184.216.34'],
      async () => {
        throw new Error('ENODATA')
      },
    )
    expect(await resolveHost('x.example', 100, v4only.make)).toEqual(['93.184.216.34'])
  })

  it('fails when neither family answers', async () => {
    const none = fake(
      async () => {
        throw new Error('ENOTFOUND')
      },
      async () => {
        throw new Error('ENOTFOUND')
      },
    )
    await expect(resolveHost('nope.invalid', 100, none.make)).rejects.toThrow('ENOTFOUND')
    const odd = fake(
      async () => {
        throw 'not an error'
      },
      async () => [],
    )
    await expect(resolveHost('nope.invalid', 100, odd.make)).rejects.toThrow('no addresses')
  })

  it('bounds the DNS time by the attempt and refuses the cloud host-agent address', () => {
    expect(dnsTimeout(10_000)).toBe(3333)
    expect(dnsTimeout(60_000)).toBe(5000)
    expect(dnsTimeout(30)).toBe(100)
    expect(isExtraRefused('168.63.129.16')).toBe(true)
    expect(isExtraRefused('::ffff:168.63.129.16')).toBe(true)
    // Embedded in IPv6: IPv4-compatible, NAT64 and the 6to4 /48 it owns.
    expect(isExtraRefused('::a83f:8110')).toBe(true)
    expect(isExtraRefused('64:ff9b::a83f:8110')).toBe(true)
    expect(isExtraRefused('2002:a83f:8110::1')).toBe(true)
    expect(isExtraRefused('2002:a83f:8111::1')).toBe(false)
    expect(isExtraRefused('168.63.129.17')).toBe(false)
    expect(isExtraRefused('hooks.slack.com')).toBe(false)
  })

  const direct = (
    resolver: (host: string) => Promise<readonly string[]>,
    url = 'https://hooks.slack.com/services/secret',
    answers: (() => unknown)[] = [() => response(200)],
    extra: { readonly retryAmbiguous?: boolean } = {},
  ) => {
    let calls = 0
    const seen: { resolver?: (host: string) => Promise<readonly string[]> }[] = []
    const sut = new Transport({
      logger: new MemoryLogger(),
      timeoutMs: 1000,
      attempts: 3,
      allow: [],
      fetcher: (async (_url: URL, options: (typeof seen)[number]) => {
        seen.push(options)
        return answers[Math.min(calls++, answers.length - 1)]?.()
      }) as unknown as Fetch,
      resolver,
      sleep: async () => undefined,
      now: () => 0,
    })
    const post = () =>
      sut.post({ channel: 'sms', url: new URL(url), headers: {}, body: '{}', ...extra })
    return { post, seen, calls: () => calls }
  }

  it('refuses the extra address from DNS or as a literal, before any request', async () => {
    const viaDns = direct(async () => ['93.184.216.34', '168.63.129.16'])
    await expect(viaDns.post()).rejects.toMatchObject({
      code: 'notification_channels_blocked_address',
      retryable: false,
    })
    expect(viaDns.calls()).toBe(0)
    const literal = direct(async () => [], 'https://168.63.129.16/x')
    await expect(literal.post()).rejects.toMatchObject({
      code: 'notification_channels_blocked_address',
    })
    expect(literal.calls()).toBe(0)
  })

  it('hands safeFetch the one answer it resolved, and none for an IP literal', async () => {
    const named = direct(async () => ['93.184.216.34'])
    await named.post()
    expect(await named.seen[0]?.resolver?.('hooks.slack.com')).toEqual(['93.184.216.34'])
    const literal = direct(async () => [], 'https://93.184.216.34/x')
    await literal.post()
    expect(literal.seen[0]?.resolver).toBeUndefined()
  })

  it('retries a DNS failure, then reports it as retryable', async () => {
    let lookups = 0
    const flaky = direct(async () => {
      lookups++
      if (lookups === 1) throw new Error('ETIMEOUT')
      return ['93.184.216.34']
    })
    expect((await flaky.post()).status).toBe(200)
    const down = direct(async () => {
      throw new Error('ETIMEOUT')
    })
    await expect(down.post()).rejects.toMatchObject({
      code: 'notification_channels_network',
      reason: 'dns_failed',
      retryable: true,
    })
    expect(down.calls()).toBe(0)
  })

  it('never retries a timeout after the request went out when retryAmbiguous is false', async () => {
    const timeout = () => {
      throw new HttpClientError('timeout', 'slow')
    }
    const once = direct(async () => ['93.184.216.34'], undefined, [timeout, () => response(200)], {
      retryAmbiguous: false,
    })
    await expect(once.post()).rejects.toMatchObject({
      code: 'notification_channels_timeout',
      reason: 'ambiguous',
      retryable: false,
    })
    expect(once.calls()).toBe(1)
    const again = direct(async () => ['93.184.216.34'], undefined, [timeout, () => response(200)])
    expect((await again.post()).status).toBe(200)
    // A 5xx may come after the provider took the request: not retried either. A 429 is.
    const gateway = direct(
      async () => ['93.184.216.34'],
      undefined,
      [() => response(504), () => response(200)],
      {
        retryAmbiguous: false,
      },
    )
    await expect(gateway.post()).rejects.toMatchObject({
      reason: 'ambiguous',
      status: 504,
      retryable: false,
    })
    expect(gateway.calls()).toBe(1)
    const busy = direct(
      async () => ['93.184.216.34'],
      undefined,
      [() => response(429), () => response(200)],
      {
        retryAmbiguous: false,
      },
    )
    expect((await busy.post()).status).toBe(200)
  })
})
