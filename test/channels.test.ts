/**
 * The channels end to end, through the framework's notification manager and the real `safeFetch`,
 * against a local receiver standing in for Slack, Teams, Twilio and a push service: what is sent,
 * what is refused (SSRF, redirects, hosts), preferences and quiet hours, rate limits, SMS drivers,
 * and web push decrypted by an independent receiver.
 */
import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHmac,
  createPublicKey,
  randomBytes,
  verify,
} from 'node:crypto'
import {
  type Application,
  Notification,
  type NotificationManager,
  NotificationManagerToken,
  NotificationQueueToken,
  notifiable,
  type QueuedNotification,
  safeFetch,
} from '@strutvane/framework'
import { describe, expect, it } from 'vitest'
import { Transport } from '../src/http/transport.ts'
import { SlackMessage } from '../src/messages/slack.ts'
import { SmsMessage } from '../src/messages/sms.ts'
import { TeamsMessage } from '../src/messages/teams.ts'
import { WebPushMessage } from '../src/messages/web-push.ts'
import { MAX_JITTER_SECONDS } from '../src/preferences/deferral.ts'
import { respectsPreferences } from '../src/preferences/respects.ts'
import { PreferenceStore } from '../src/preferences/store.ts'
import { generateVapidKeys } from '../src/push/keys.ts'
import { LogSmsProvider } from '../src/sms/log-provider.ts'
import { TwilioSmsProvider } from '../src/sms/twilio-provider.ts'
import { NcFetcherToken, SmsProviderToken } from '../src/tokens.ts'
import {
  actor,
  MemoryLogger,
  ncApp,
  type Receiver,
  receiver,
  TENANT_A,
  TENANT_B,
  TENANT_C,
} from './helpers/app.ts'

type Data = { readonly number: string }

class InvoicePaid extends Notification<Data> {
  static override readonly type: string = 'invoice-paid'
  static channels: readonly string[] = ['slack']
  via(): readonly string[] {
    return InvoicePaid.channels
  }
  toSlack(): SlackMessage {
    return new SlackMessage(`Invoice ${this.data.number} paid <!channel>`).header('Paid')
  }
  toTeams(): TeamsMessage {
    return new TeamsMessage('Invoice paid').text(`Invoice ${this.data.number} [x](https://evil)`)
  }
  toSms(): SmsMessage {
    return new SmsMessage(`Invoice ${this.data.number} paid. Code 123456.`)
  }
  toWebPush(): WebPushMessage {
    return new WebPushMessage('Invoice paid').body(`Invoice ${this.data.number}`).url('/invoices/1')
  }
}

const LOCAL = ['127.0.0.1']
/** A queue connection that keeps delayed jobs (the testing default, sync, doesn't). */
const MEMORY_QUEUE = { default: 'memory', connections: { memory: { driver: 'memory' } } }
/** safeFetch allowed to reach this machine's receiver: the only way past `public` requests. */
const loopbackFetch: typeof safeFetch = (target, options) =>
  safeFetch(target, { ...options, allow: ['127.0.0.1/32'] })
/** A fake Twilio auth token (never a real one). */
const FAKE_TOKEN = 'test-token' // trufflehog:ignore

/** invoice-paid is listed, so the preference centre governs it (unlisted types always go). */
const PAID_TYPES = { 'invoice-paid': { label: 'Invoice paid' } }

function local(extra: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  const preferences = (extra['preferences'] ?? {}) as Readonly<Record<string, unknown>>
  return {
    channels: ['slack', 'teams', 'sms'],
    http: { allow: ['127.0.0.1/32'], attempts: 1 },
    slack: { hosts: LOCAL },
    teams: { hosts: LOCAL },
    ...extra,
    preferences: { types: PAID_TYPES, ...preferences },
  }
}

/**
 * The first channel report of a send. The manager throws `notification_delivery_failed` when any
 * channel failed (so a queue job retries); here that becomes a `failed` report with the cause.
 */
async function settle(
  work: () => Promise<{
    reports: readonly {
      channels: readonly { channel: string; status: string; reason?: string }[]
    }[]
  }>,
): Promise<Record<string, unknown> | undefined> {
  try {
    const result = await work()
    return result.reports[0]?.channels[0]
  } catch (error) {
    const cause = (error as { cause?: { code?: string; reason?: string; retryable?: boolean } })
      .cause
    return {
      status: 'failed',
      code: cause?.code,
      reason: cause?.reason,
      retryable: cause?.retryable,
    }
  }
}

async function send(
  app: Application,
  channel: string,
  route: unknown,
  options: { readonly id?: string; readonly tenant?: string } = {},
) {
  InvoicePaid.channels = [channel]
  const manager: NotificationManager = app.make(NotificationManagerToken)
  const user = notifiable({ type: 'users', id: options.id ?? '1', routes: { [channel]: route } })
  return settle(() => app.run(() => manager.sendNow(user, new InvoicePaid({ number: '42' }))))
}

async function slackApp(extra: Readonly<Record<string, unknown>> = {}) {
  const hook = await receiver()
  const t = await ncApp({ settings: local(extra) })
  return { hook, t, url: `${hook.origin}/services/T000/B000/secret-path` }
}

describe('slack and teams', () => {
  it('posts escaped Block Kit to the webhook and logs no URL or text', async () => {
    const { hook, t, url } = await slackApp()
    expect(await send(t.app, 'slack', url)).toMatchObject({ channel: 'slack', status: 'sent' })
    expect(hook.requests).toHaveLength(1)
    const request = hook.requests[0]
    expect(request?.method).toBe('POST')
    expect(request?.headers['content-type']).toBe('application/json; charset=utf-8')
    const body = JSON.parse(request?.body.toString() ?? '{}') as { text: string; blocks: unknown[] }
    expect(body.text).toBe('Invoice 42 paid &lt;!channel&gt;')
    expect(body.blocks).toEqual([
      { type: 'header', text: { type: 'plain_text', text: 'Paid', emoji: true } },
    ])
    const logs = t.logger.dump()
    expect(logs).not.toContain('secret-path')
    expect(logs).not.toContain('Invoice 42')
  })

  it('posts an Adaptive Card to Teams with Markdown escaped', async () => {
    const { hook, t } = await slackApp()
    expect(await send(t.app, 'teams', `${hook.origin}/workflows/x`)).toMatchObject({
      status: 'sent',
    })
    const body = JSON.parse(hook.requests[0]?.body.toString() ?? '{}') as {
      type: string
      attachments: { contentType: string; content: { body: { text: string }[] } }[]
    }
    expect(body.type).toBe('message')
    expect(body.attachments[0]?.contentType).toBe('application/vnd.microsoft.card.adaptive')
    expect(body.attachments[0]?.content.body[1]?.text).toBe('Invoice 42 \\[x\\]\\(https://evil\\)')
  })

  it('reports a provider refusal with its keyword, not its text', async () => {
    const { hook, t, url } = await slackApp()
    hook.answer(() => ({ status: 404, body: 'no_service' }))
    expect(await send(t.app, 'slack', url)).toMatchObject({ status: 'failed' })
    const failed = t.logger.entries.find((e) => e.fields?.['outcome'] === 'failed')
    expect(failed?.fields).toMatchObject({
      code: 'notification_channels_provider_rejected',
      reason: 'slack_no_service',
      retryable: false,
    })
    hook.answer(() => ({ status: 400, body: 'free text with secrets' }))
    await send(t.app, 'slack', url)
    expect(t.logger.dump()).not.toContain('free text')
  })

  it('ignores proxy variables: requests go straight to the checked address', async () => {
    const { hook, t, url } = await slackApp()
    const saved = { https: process.env['HTTPS_PROXY'], http: process.env['HTTP_PROXY'] }
    process.env['HTTPS_PROXY'] = 'http://127.0.0.1:9'
    process.env['HTTP_PROXY'] = 'http://127.0.0.1:9'
    try {
      expect(await send(t.app, 'slack', url)).toMatchObject({ status: 'sent' })
      expect(hook.requests).toHaveLength(1)
    } finally {
      for (const [key, value] of [
        ['HTTPS_PROXY', saved.https],
        ['HTTP_PROXY', saved.http],
      ] as const)
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
    }
  })

  it('never follows a redirect', async () => {
    const { hook, t, url } = await slackApp()
    hook.answer(() => ({ status: 302, headers: { location: 'http://169.254.169.254/' } }))
    expect(await send(t.app, 'slack', url)).toMatchObject({ status: 'failed' })
    hook.answer(() => ({ status: 302 }))
    expect(await send(t.app, 'slack', url)).toMatchObject({ status: 'failed' })
    expect(hook.requests).toHaveLength(2)
    const codes = t.logger.entries
      .filter((e) => e.fields?.['outcome'] === 'failed')
      .map((e) => e.fields?.['code'])
    expect(codes).toEqual([
      'notification_channels_redirect_refused',
      'notification_channels_redirect_refused',
    ])
  })

  it('refuses a private address after DNS (SSRF), even for an allowed host name', async () => {
    const hook = await receiver()
    const t = await ncApp({
      settings: {
        channels: ['slack'],
        http: { attempts: 1 },
        slack: { hosts: ['hooks.slack.com'] },
      },
      before: (app) => {
        // The name resolves to a private address: safeFetch must refuse it.
        app.container.value(NcFetcherToken, (target, options) =>
          safeFetch(target, { ...options, resolver: async () => ['10.0.0.7'] }),
        )
      },
    })
    expect(await send(t.app, 'slack', 'https://hooks.slack.com/services/T0/B0/x')).toMatchObject({
      status: 'failed',
    })
    const failed = t.logger.entries.find((e) => e.fields?.['outcome'] === 'failed')
    expect(failed?.fields).toMatchObject({
      code: 'notification_channels_blocked_address',
      retryable: false,
    })
    // Loopback without http.allow is refused too.
    const plain = await ncApp({
      settings: { channels: ['slack'], http: { attempts: 1 }, slack: { hosts: LOCAL } },
    })
    expect(await send(plain.app, 'slack', `${hook.origin}/x`)).toMatchObject({ status: 'failed' })
    expect(hook.requests).toHaveLength(0)
  })

  it('refuses hosts outside the allow-list and malformed routes before any request', async () => {
    const { hook, t } = await slackApp()
    for (const route of ['https://evil.example.com/hook', 'not a url', 42, 'ftp://127.0.0.1/x'])
      expect(await send(t.app, 'slack', route)).toMatchObject({ status: 'failed' })
    expect(hook.requests).toHaveLength(0)
    expect(await send(t.app, 'slack', undefined)).toMatchObject({
      status: 'skipped',
      reason: 'no_route',
    })
  })

  it('refuses a message over the limits without sending', async () => {
    const { hook, t, url } = await slackApp()
    class TooLong extends InvoicePaid {
      static override readonly type: string = 'too-long'
      override toSlack(): SlackMessage {
        return new SlackMessage('x').header('h'.repeat(151))
      }
    }
    const manager = t.app.make(NotificationManagerToken)
    InvoicePaid.channels = ['slack']
    const result = await settle(() =>
      t.app.run(() =>
        manager.sendNow(
          notifiable({ type: 'users', id: '1', routes: { slack: url } }),
          new TooLong({ number: '1' }),
        ),
      ),
    )
    expect(result).toMatchObject({
      status: 'failed',
      code: 'notification_channels_invalid_message',
    })
    expect(hook.requests).toHaveLength(0)
  })

  it('retries a 5xx and honours a short Retry-After', async () => {
    const hook = await receiver()
    const t = await ncApp({
      settings: { ...local(), http: { allow: ['127.0.0.1/32'], attempts: 2 } },
    })
    let calls = 0
    hook.answer(() =>
      ++calls === 1 ? { status: 503, headers: { 'retry-after': '0' } } : { status: 200 },
    )
    expect(await send(t.app, 'slack', `${hook.origin}/x`)).toMatchObject({ status: 'sent' })
    expect(hook.requests).toHaveLength(2)
  })

  it('stops at the channel rate limit (retryable)', async () => {
    const { t, url } = await slackApp({
      slack: { hosts: LOCAL, rateLimit: { max: 1, perSeconds: 60 } },
    })
    expect(await send(t.app, 'slack', url)).toMatchObject({ status: 'sent' })
    expect(await send(t.app, 'slack', url)).toMatchObject({ status: 'failed' })
    const failed = t.logger.entries.find((e) => e.fields?.['outcome'] === 'failed')
    expect(failed?.fields).toMatchObject({
      code: 'notification_channels_rate_limited',
      retryable: true,
    })
  })
})

describe('rate limits on the queue and redelivery', () => {
  class QueuedPaid extends InvoicePaid {
    static override readonly type: string = 'invoice-paid-queued'
    static override readonly queue = {}
  }

  async function queuedApp(extra: Readonly<Record<string, unknown>> = {}) {
    const jobs: QueuedNotification[] = []
    const hook = await receiver()
    const t = await ncApp({
      settings: local(extra),
      config: { queue: MEMORY_QUEUE },
      before: (app) => {
        app.container.value(NotificationQueueToken, { enqueue: async (job) => void jobs.push(job) })
      },
    })
    const manager = t.app.make(NotificationManagerToken)
    const user = (route: string) =>
      notifiable({ type: 'users', id: '1', routes: { slack: route, sms: '+15551234567' } })
    manager.resolveNotifiablesUsing('users', async () => user(`${hook.origin}/x`))
    return { jobs, hook, t, manager, user }
  }

  it('puts a queued delivery over the limit back on the queue until the window opens', async () => {
    const { jobs, hook, t, manager, user } = await queuedApp({
      slack: { hosts: LOCAL, rateLimit: { max: 1, perSeconds: 60 } },
    })
    InvoicePaid.channels = ['slack']
    const route = `${hook.origin}/x`
    const first = await settle(() =>
      t.app.run(() => manager.sendNow(user(route), new QueuedPaid({ number: '1' }))),
    )
    expect(first).toMatchObject({ status: 'sent' })
    const second = await settle(() =>
      t.app.run(() => manager.sendNow(user(route), new QueuedPaid({ number: '2' }))),
    )
    expect(second).toMatchObject({ status: 'skipped', reason: 'deferred_rate_limited' })
    expect(hook.requests).toHaveLength(1)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({ channel: 'slack', type: 'invoice-paid-queued' })
    const delay = jobs[0]?.options.delaySeconds ?? 0
    expect(delay).toBeGreaterThanOrEqual(60)
    expect(delay).toBeLessThanOrEqual(60 + MAX_JITTER_SECONDS)
    // A recipient limit is an abuse backstop: a queued text over it is dropped, never re-queued.
    const texted = await queuedApp({ sms: { perRecipient: { max: 1, perSeconds: 3600 } } })
    InvoicePaid.channels = ['sms']
    for (const n of ['1', '2']) {
      const result = await settle(() =>
        texted.t.app.run(() =>
          texted.manager.sendNow(texted.user(route), new QueuedPaid({ number: n })),
        ),
      )
      expect(result).toMatchObject(
        n === '1'
          ? { status: 'sent' }
          : { status: 'failed', reason: 'recipient_limit', retryable: false },
      )
    }
    expect(texted.jobs).toHaveLength(0)
    InvoicePaid.channels = ['slack']
    // A class that isn't queued has nowhere to wait: it fails.
    expect(await send(t.app, 'slack', route)).toMatchObject({
      status: 'failed',
      code: 'notification_channels_rate_limited',
    })
  })

  it('skips a redelivery of a delivery that already succeeded (same notification id)', async () => {
    const { jobs, hook, t, manager } = await queuedApp()
    InvoicePaid.channels = ['slack']
    manager.register(QueuedPaid)
    const job: QueuedNotification = {
      id: '0193f7c2-0000-7000-8000-000000000001',
      type: 'invoice-paid-queued',
      data: { number: '7' },
      channel: 'slack',
      notifiable: { kind: 'key', type: 'users', id: '1' },
      afterCommit: false,
      options: {},
    }
    const first = await t.app.run(() => manager.deliverQueued(job))
    expect(first.channels[0]).toMatchObject({ status: 'sent' })
    const again = await t.app.run(() => manager.deliverQueued(job))
    expect(again.channels[0]).toMatchObject({ status: 'skipped', reason: 'already_sent' })
    expect(hook.requests).toHaveLength(1)
    expect(jobs).toHaveLength(0)
    expect(t.logger.dump()).not.toContain(hook.origin)
  })

  it('caps the texts of a day for the app and per tenant', async () => {
    const t = await ncApp({
      tenancy: true,
      settings: local({ sms: { dailyMax: 3, perTenantDailyMax: 2 } }),
    })
    InvoicePaid.channels = ['sms']
    const manager = t.app.make(NotificationManagerToken)
    let n = 0
    const text = (tenant: string) =>
      settle(() =>
        t.run(tenant, () =>
          manager.sendNow(
            manager.route('sms', `+1555000${String(n++).padStart(4, '0')}`),
            new InvoicePaid({ number: '1' }),
          ),
        ),
      )
    expect(await text(TENANT_A)).toMatchObject({ status: 'sent' })
    expect(await text(TENANT_A)).toMatchObject({ status: 'sent' })
    expect(await text(TENANT_A)).toMatchObject({ status: 'failed', reason: 'tenant_daily_limit' })
    expect(await text(TENANT_B)).toMatchObject({ status: 'sent' })
    // The app's cap counts every tenant's sent texts (not the one refused above).
    expect(await text(TENANT_C)).toMatchObject({ status: 'failed', reason: 'daily_limit' })
    // A new UTC day starts the count again.
    t.clock.set(t.clock.now() + 86_400_000)
    expect(await text(TENANT_C)).toMatchObject({ status: 'sent' })
  })
})

describe('preferences and quiet hours', () => {
  it('skips a channel the user turned off, before reading the route', async () => {
    const { hook, t, url } = await slackApp({
      preferences: { types: { 'invoice-paid': { label: 'Paid' } } },
    })
    await t.json('PUT', '/api/_notification-channels/preferences', {
      actor: actor('1'),
      body: { preferences: [{ type: 'invoice-paid', channel: 'slack', enabled: false }] },
    })
    expect(await send(t.app, 'slack', url)).toMatchObject({
      status: 'skipped',
      reason: 'opted_out',
    })
    expect(await send(t.app, 'slack', url, { id: '2' })).toMatchObject({ status: 'sent' })
    expect(hook.requests).toHaveLength(1)
  })

  it('always delivers a locked type', async () => {
    const { t, url } = await slackApp({
      preferences: { types: { 'invoice-paid': { label: 'Paid', locked: true } } },
    })
    await t.run(undefined, () =>
      new PreferenceStore().setPreferences({ type: 'users', id: '1' }, [
        { type: '*', channel: '*', enabled: false },
      ]),
    )
    expect(await send(t.app, 'slack', url)).toMatchObject({ status: 'sent' })
  })

  it('defers to the end of quiet hours on the queue, with the same id', async () => {
    const jobs: QueuedNotification[] = []
    const hook = await receiver()
    const t = await ncApp({
      settings: local(),
      config: { queue: MEMORY_QUEUE },
      before: (app) => {
        app.container.value(NotificationQueueToken, { enqueue: async (job) => void jobs.push(job) })
      },
    })
    t.clock.set(Date.UTC(2026, 11, 28, 23, 0, 0))
    await t.run(undefined, () =>
      new PreferenceStore().setQuietHours(
        { type: 'users', id: '1' },
        { start: '22:00', end: '07:00', timezone: 'UTC' },
      ),
    )
    expect(await send(t.app, 'slack', `${hook.origin}/x`)).toMatchObject({
      status: 'skipped',
      reason: 'deferred_quiet_hours',
    })
    expect(hook.requests).toHaveLength(0)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({
      type: 'invoice-paid',
      channel: 'slack',
      data: { number: '42' },
      notifiable: { kind: 'key', type: 'users', id: '1' },
    })
    // 8 hours to the window end, plus 0–10 minutes of jitter.
    const delay = jobs[0]?.options.delaySeconds ?? 0
    expect(delay).toBeGreaterThanOrEqual(8 * 3600)
    expect(delay).toBeLessThanOrEqual(8 * 3600 + MAX_JITTER_SECONDS)
    // Outside the window it is sent.
    t.clock.set(Date.UTC(2026, 11, 29, 7, 0, 0))
    expect(await send(t.app, 'slack', `${hook.origin}/x`)).toMatchObject({ status: 'sent' })
  })

  it('skips instead of deferring when the queue connection runs jobs at once (sync)', async () => {
    const jobs: QueuedNotification[] = []
    const hook = await receiver()
    // No queue config: the testing default connection is sync, which can't keep a delayed job.
    const t = await ncApp({
      settings: local(),
      before: (app) => {
        app.container.value(NotificationQueueToken, { enqueue: async (job) => void jobs.push(job) })
      },
    })
    t.clock.set(Date.UTC(2026, 11, 28, 23, 0, 0))
    await t.run(undefined, () =>
      new PreferenceStore().setQuietHours(
        { type: 'users', id: '1' },
        { start: '22:00', end: '07:00', timezone: 'UTC' },
      ),
    )
    expect(await send(t.app, 'slack', `${hook.origin}/x`)).toMatchObject({
      status: 'skipped',
      reason: 'quiet_hours',
    })
    expect(jobs).toHaveLength(0)
    expect(hook.requests).toHaveLength(0)
  })

  it('skips during quiet hours with quietHours: skip, and delivers urgent types', async () => {
    const hook = await receiver()
    const t = await ncApp({ settings: local({ preferences: { quietHours: 'skip' } }) })
    t.clock.set(Date.UTC(2026, 11, 28, 23, 0, 0))
    await t.run(undefined, () =>
      new PreferenceStore().setQuietHours(
        { type: 'users', id: '1' },
        { start: '22:00', end: '07:00', timezone: 'UTC' },
      ),
    )
    expect(await send(t.app, 'slack', `${hook.origin}/x`)).toMatchObject({
      status: 'skipped',
      reason: 'quiet_hours',
    })
    const urgent = await ncApp({
      settings: local({ preferences: { urgentTypes: ['invoice-paid'] } }),
    })
    urgent.clock.set(Date.UTC(2026, 11, 28, 23, 0, 0))
    await urgent.run(undefined, () =>
      new PreferenceStore().setQuietHours(
        { type: 'users', id: '1' },
        { start: '22:00', end: '07:00', timezone: 'UTC' },
      ),
    )
    expect(await send(urgent.app, 'slack', `${hook.origin}/x`)).toMatchObject({ status: 'sent' })
  })

  it('applies to anonymous routes never, and reads preferences in the delivery’s tenant', async () => {
    const hook = await receiver()
    const t = await ncApp({ tenancy: true, settings: local() })
    await t.run(TENANT_A, () =>
      new PreferenceStore().setPreferences({ type: 'users', id: '1' }, [
        { type: '*', channel: 'slack', enabled: false },
      ]),
    )
    InvoicePaid.channels = ['slack']
    const manager = t.app.make(NotificationManagerToken)
    const user = notifiable({ type: 'users', id: '1', routes: { slack: `${hook.origin}/x` } })
    const inA = await t.run(TENANT_A, () => manager.sendNow(user, new InvoicePaid({ number: '1' })))
    expect(inA.reports[0]?.channels[0]).toMatchObject({
      status: 'skipped',
      reason: 'opted_out',
    })
    // No tenant at all: the choices can't be read, so a governed type is not sent against them.
    const outside = await t.run(undefined, () =>
      manager.sendNow(user, new InvoicePaid({ number: '1' })),
    )
    expect(outside.reports[0]?.channels[0]).toMatchObject({
      status: 'skipped',
      reason: 'no_tenant',
    })
    expect(t.logger.entries.find((e) => e.fields?.['reason'] === 'no_tenant')?.level).toBe('warn')
    const anonymous = await t.run(TENANT_A, () =>
      manager.sendNow(manager.route('slack', `${hook.origin}/x`), new InvoicePaid({ number: '1' })),
    )
    expect(anonymous.reports[0]?.channels[0]).toMatchObject({ status: 'sent' })
  })

  it('fails (retryable) rather than ignore an opt-out when preferences can’t be read', async () => {
    const hook = await receiver()
    const t = await ncApp({ tables: false, settings: local() })
    expect(await send(t.app, 'slack', `${hook.origin}/x`)).toMatchObject({ status: 'failed' })
    const failed = t.logger.entries.find((e) => e.fields?.['outcome'] === 'failed')
    expect(failed?.fields).toMatchObject({
      code: 'notification_channels_unavailable',
      retryable: true,
    })
    expect(hook.requests).toHaveLength(0)
  })

  it('never governs a type the app did not list: (*, *) off and quiet hours leave it alone', async () => {
    const hook = await receiver()
    const t = await ncApp({ settings: local({ preferences: { types: {} } }) })
    t.clock.set(Date.UTC(2026, 11, 28, 23, 0, 0))
    await t.run(undefined, async () => {
      const store = new PreferenceStore()
      await store.setPreferences({ type: 'users', id: '1' }, [
        { type: '*', channel: '*', enabled: false },
      ])
      await store.setQuietHours(
        { type: 'users', id: '1' },
        { start: '22:00', end: '07:00', timezone: 'UTC' },
      )
    })
    // A sign-in code (here: any unlisted type) goes now, on every channel.
    expect(await send(t.app, 'slack', `${hook.origin}/x`)).toMatchObject({ status: 'sent' })
    expect(await send(t.app, 'sms', '+15551234567')).toMatchObject({ status: 'sent' })
    const user = notifiable({ type: 'users', id: '1' })
    expect(
      await t.run(undefined, () =>
        respectsPreferences(user, 'mail', new InvoicePaid({ number: '1' })),
      ),
    ).toBe(true)
  })

  it('skips a governed type for built-in channels too when sent outside a tenant', async () => {
    const t = await ncApp({ tenancy: true, settings: local() })
    const user = notifiable({ type: 'users', id: '1' })
    expect(
      await t.run(undefined, () =>
        respectsPreferences(user, 'mail', new InvoicePaid({ number: '1' })),
      ),
    ).toBe(false)
    expect(
      await t.run(TENANT_A, () =>
        respectsPreferences(user, 'mail', new InvoicePaid({ number: '1' })),
      ),
    ).toBe(true)
  })

  it('lets built-in channels honour preferences through respectsPreferences()', async () => {
    const t = await ncApp({
      settings: { preferences: { types: { 'invoice-paid': { label: 'Paid' } } } },
    })
    const user = notifiable({ type: 'users', id: '1' })
    const notification = new InvoicePaid({ number: '1' })
    expect(await t.run(undefined, () => respectsPreferences(user, 'mail', notification))).toBe(true)
    await t.run(undefined, () =>
      new PreferenceStore().setPreferences({ type: 'users', id: '1' }, [
        { type: 'invoice-paid', channel: 'mail', enabled: false },
      ]),
    )
    expect(await t.run(undefined, () => respectsPreferences(user, 'mail', notification))).toBe(
      false,
    )
    expect(await t.run(undefined, () => respectsPreferences(user, 'database', notification))).toBe(
      true,
    )
  })
})

describe('sms', () => {
  it('logs a masked number with the log driver and keeps the text out of the log', async () => {
    const outbox = new LogSmsProvider(new MemoryLogger())
    const t = await ncApp({
      settings: local(),
      before: (app) => app.container.value(SmsProviderToken, outbox),
    })
    expect(await send(t.app, 'sms', '+91 98123 45678')).toMatchObject({ status: 'sent' })
    expect(outbox.outbox).toEqual([
      {
        to: '+919812345678',
        content: 'Invoice 42 paid. Code 123456.',
        from: undefined,
        notificationId: expect.any(String),
      },
    ])
    expect(t.logger.dump()).not.toContain('9812345678')
    expect(t.logger.dump()).not.toContain('123456')
  })

  it('uses the built-in log driver by default and masks the number', async () => {
    const t = await ncApp({ settings: local() })
    expect(await send(t.app, 'sms', '+15551234567')).toMatchObject({ status: 'sent' })
    const logged = t.logger.entries.find((e) => e.message === 'sms logged (not sent)')
    expect(logged?.fields).toMatchObject({ to: '+15*****4567', length: 29 })
    expect(t.logger.dump()).not.toContain('15551234567')
  })

  it('refuses a number that is not E.164', async () => {
    const t = await ncApp({ settings: local() })
    for (const route of ['5551234567', '+0123456789', '+1 555', 'tel:+15551234567'])
      expect(await send(t.app, 'sms', route)).toMatchObject({ status: 'failed' })
  })

  it('limits texts per number', async () => {
    const t = await ncApp({
      settings: local({ sms: { perRecipient: { max: 2, perSeconds: 3600 } } }),
    })
    expect(await send(t.app, 'sms', '+15551234567')).toMatchObject({ status: 'sent' })
    expect(await send(t.app, 'sms', '+15551234567')).toMatchObject({ status: 'sent' })
    expect(await send(t.app, 'sms', '+15551234567')).toMatchObject({ status: 'failed' })
    expect(await send(t.app, 'sms', '+15557654321')).toMatchObject({ status: 'sent' })
    expect(t.logger.dump()).toContain('recipient_limit')
  })

  it('counts a number across tenants, under a keyed hash', async () => {
    const t = await ncApp({
      tenancy: true,
      settings: local({ sms: { perRecipient: { max: 2, perSeconds: 3600 } } }),
    })
    InvoicePaid.channels = ['sms']
    const manager = t.app.make(NotificationManagerToken)
    // An on-demand route, so no tenant preference is read: only the limits decide.
    const text = (tenant: string) =>
      settle(() =>
        t.run(tenant, () =>
          manager.sendNow(manager.route('sms', '+15551234567'), new InvoicePaid({ number: '1' })),
        ),
      )
    expect(await text(TENANT_A)).toMatchObject({ status: 'sent' })
    expect(await text(TENANT_B)).toMatchObject({ status: 'sent' })
    // A third team gets nothing more through to the same number.
    expect(await text(TENANT_C)).toMatchObject({ status: 'failed', reason: 'recipient_limit' })
  })

  it('refuses numbers outside sms.allowedCountries', async () => {
    const t = await ncApp({ settings: local({ sms: { allowedCountries: ['+1', '+44'] } }) })
    expect(await send(t.app, 'sms', '+15551234567')).toMatchObject({ status: 'sent' })
    expect(await send(t.app, 'sms', '+447700900123')).toMatchObject({ status: 'sent' })
    expect(await send(t.app, 'sms', '+8821234567')).toMatchObject({
      status: 'failed',
      reason: 'country_not_allowed',
    })
  })

  it('sends through Twilio: form body, Basic auth, numeric error codes only', async () => {
    const twilio = await receiver()
    twilio.answer(() => ({ status: 201, body: '{"sid":"SM1"}' }))
    const logger = new MemoryLogger()
    // Twilio requests ignore http.allow (always public); only a test fetcher reaches loopback.
    const transport = new Transport({
      logger,
      timeoutMs: 5000,
      attempts: 1,
      allow: [],
      fetcher: loopbackFetch,
    })
    const sid = `AC${'0'.repeat(32)}`
    const provider = new TwilioSmsProvider(
      {
        accountSid: sid,
        authToken: FAKE_TOKEN,
        apiKey: undefined,
        apiSecret: undefined,
        messagingServiceSid: undefined,
      },
      transport,
      twilio.origin,
    )
    const t = await ncApp({
      settings: local({ sms: { from: '+15550000000' } }),
      before: (app) => app.container.value(SmsProviderToken, provider),
    })
    expect(await send(t.app, 'sms', '+15551234567')).toMatchObject({ status: 'sent' })
    const request = twilio.requests[0]
    expect(request?.path).toBe(`/2010-04-01/Accounts/${sid}/Messages.json`)
    expect(request?.headers['authorization']).toBe(
      `Basic ${Buffer.from(`${sid}:${FAKE_TOKEN}`).toString('base64')}`,
    )
    expect(Object.fromEntries(new URLSearchParams(request?.body.toString()))).toEqual({
      To: '+15551234567',
      Body: 'Invoice 42 paid. Code 123456.',
      From: '+15550000000',
    })
    twilio.answer(() => ({
      status: 400,
      body: '{"code":21211,"message":"The number +15551234567 is invalid"}',
    }))
    expect(await send(t.app, 'sms', '+15551234567', { id: '2' })).toMatchObject({
      status: 'failed',
    })
    expect(t.logger.dump()).toContain('twilio_21211')
    expect(t.logger.dump()).not.toContain('is invalid')
    twilio.answer(() => ({ status: 401, body: 'nope' }))
    expect(await send(t.app, 'sms', '+15551234567', { id: '3' })).toMatchObject({
      status: 'failed',
    })
    expect(t.logger.dump()).toContain('twilio_credentials')
  })
})

/** An independent RFC 8291 receiver: decrypt what the channel sent with the browser's keys. */
function decrypt(body: Buffer, uaPrivate: Buffer, uaPublic: Buffer, auth: Buffer): string {
  const salt = body.subarray(0, 16)
  const idlen = body.readUInt8(20)
  const asPublic = body.subarray(21, 21 + idlen)
  const ecdh = createECDH('prime256v1')
  ecdh.setPrivateKey(uaPrivate)
  const shared = ecdh.computeSecret(asPublic)
  const hkdf = (key: Buffer, ikm: Buffer, info: Buffer, length: number) => {
    const prk = createHmac('sha256', key).update(ikm).digest()
    return createHmac('sha256', prk)
      .update(Buffer.concat([info, Buffer.from([1])]))
      .digest()
      .subarray(0, length)
  }
  const ikm = hkdf(
    auth,
    shared,
    Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]),
    32,
  )
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16)
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12)
  const sealed = body.subarray(21 + idlen)
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce)
  decipher.setAuthTag(sealed.subarray(sealed.length - 16))
  const plain = Buffer.concat([
    decipher.update(sealed.subarray(0, sealed.length - 16)),
    decipher.final(),
  ])
  expect(plain.at(-1)).toBe(2)
  return plain.subarray(0, plain.length - 1).toString('utf8')
}

describe('web push', () => {
  async function pushApp() {
    const service: Receiver = await receiver()
    service.answer(() => ({ status: 201 }))
    const vapid = generateVapidKeys()
    const t = await ncApp({
      settings: {
        channels: ['web-push'],
        http: { attempts: 1 },
        webPush: { ...vapid, subject: 'mailto:ops@example.com', hosts: LOCAL, ttlSeconds: 60 },
      },
      // Push requests ignore http.allow (always public); the test fetcher reaches the receiver.
      before: (app) => app.container.value(NcFetcherToken, loopbackFetch),
    })
    const browser = createECDH('prime256v1')
    browser.generateKeys()
    const auth = randomBytes(16)
    const subscribe = async (path: string, who = '1') =>
      t.json('POST', '/api/_notification-channels/push-subscriptions', {
        actor: actor(who),
        body: {
          endpoint: `${service.origin}${path}`,
          keys: {
            p256dh: browser.getPublicKey().toString('base64url'),
            auth: auth.toString('base64url'),
          },
        },
      })
    return { service, vapid, t, browser, auth, subscribe }
  }

  it('encrypts per browser, signs with VAPID and records the use', async () => {
    const { service, vapid, t, browser, auth, subscribe } = await pushApp()
    expect((await subscribe('/push/a')).status).toBe(201)
    expect(await send(t.app, 'web-push', undefined)).toMatchObject({ status: 'sent' })
    const request = service.requests[0]
    expect(request?.headers['content-encoding']).toBe('aes128gcm')
    expect(request?.headers['ttl']).toBe('60')
    expect(request?.headers['urgency']).toBe('normal')
    // A Topic from the notification id, so a redelivery replaces rather than repeats the push.
    expect(request?.headers['topic']).toMatch(/^[A-Za-z0-9_-]{32}$/)
    const payload = decrypt(
      request?.body ?? Buffer.alloc(0),
      browser.getPrivateKey(),
      browser.getPublicKey(),
      auth,
    )
    expect(JSON.parse(payload)).toEqual({
      title: 'Invoice paid',
      body: 'Invoice 42',
      url: '/invoices/1',
    })
    // The VAPID JWT: audience is the push service origin, signed by the app's key.
    const header = String(request?.headers['authorization'])
    const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header)
    expect(match?.[4]).toBe(vapid.publicKey)
    const claims = JSON.parse(Buffer.from(match?.[2] ?? '', 'base64url').toString()) as Record<
      string,
      unknown
    >
    expect(claims).toMatchObject({ aud: service.origin, sub: 'mailto:ops@example.com' })
    const point = Buffer.from(vapid.publicKey, 'base64url')
    const key = createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: point.subarray(1, 33).toString('base64url'),
        y: point.subarray(33).toString('base64url'),
      },
      format: 'jwk',
    })
    const ok = verify(
      'sha256',
      Buffer.from(`${match?.[1]}.${match?.[2]}`),
      { key, dsaEncoding: 'ieee-p1363' },
      Buffer.from(match?.[3] ?? '', 'base64url'),
    )
    expect(ok).toBe(true)
    const list = await t.json('GET', '/api/_notification-channels/push-subscriptions', {
      actor: actor('1'),
    })
    expect((list.body['data'] as { lastUsedAt: unknown }[])[0]?.lastUsedAt).toEqual(
      expect.any(String),
    )
    expect(t.logger.dump()).not.toContain('/push/a')
  })

  it('skips a browser that already got this notification when it is delivered again', async () => {
    const { service, t, subscribe } = await pushApp()
    expect((await subscribe('/push/a')).status).toBe(201)
    InvoicePaid.channels = ['web-push']
    const manager = t.app.make(NotificationManagerToken)
    manager.register(InvoicePaid)
    manager.resolveNotifiablesUsing('users', async (id) => notifiable({ type: 'users', id }))
    const job: QueuedNotification = {
      id: '0193f7c2-0000-7000-8000-0000000000aa',
      type: 'invoice-paid',
      data: { number: '9' },
      channel: 'web-push',
      notifiable: { kind: 'key', type: 'users', id: '1' },
      afterCommit: false,
      options: {},
    }
    expect((await t.app.run(() => manager.deliverQueued(job))).channels[0]).toMatchObject({
      status: 'sent',
    })
    expect((await subscribe('/push/b')).status).toBe(201)
    expect((await t.app.run(() => manager.deliverQueued(job))).channels[0]).toMatchObject({
      status: 'sent',
    })
    // The first browser got it once; only the new one got the redelivery.
    expect(service.requests.map((r) => r.path)).toEqual(['/push/a', '/push/b'])
  })

  it('deletes a subscription the push service says is gone', async () => {
    const { service, t, subscribe } = await pushApp()
    await subscribe('/push/gone')
    service.answer(() => ({ status: 410 }))
    expect(await send(t.app, 'web-push', undefined)).toMatchObject({
      status: 'skipped',
      reason: 'subscriptions_gone',
    })
    const list = await t.json('GET', '/api/_notification-channels/push-subscriptions', {
      actor: actor('1'),
    })
    expect(list.body['data']).toEqual([])
    expect(await send(t.app, 'web-push', undefined)).toMatchObject({
      status: 'skipped',
      reason: 'no_route',
    })
  })

  it('sends to the user’s own browsers only, and reports a VAPID refusal', async () => {
    const { service, t, subscribe } = await pushApp()
    await subscribe('/push/alice', '1')
    await subscribe('/push/bob', '2')
    await send(t.app, 'web-push', undefined, { id: '2' })
    expect(service.requests.map((r) => r.path)).toEqual(['/push/bob'])
    service.answer(() => ({ status: 403 }))
    expect(await send(t.app, 'web-push', undefined, { id: '1' })).toMatchObject({
      status: 'failed',
    })
    expect(t.logger.dump()).toContain('vapid_rejected')
  })

  it('accepts a subscription route on an anonymous notifiable, checked like a stored one', async () => {
    const { service, t, browser, auth } = await pushApp()
    const keys = {
      p256dh: browser.getPublicKey().toString('base64url'),
      auth: auth.toString('base64url'),
    }
    InvoicePaid.channels = ['web-push']
    const manager = t.app.make(NotificationManagerToken)
    const to = (route: unknown) =>
      settle(() =>
        t.app.run(() =>
          manager.sendNow(manager.route('web-push', route), new InvoicePaid({ number: '1' })),
        ),
      )
    expect(await to({ endpoint: `${service.origin}/push/x`, keys })).toMatchObject({
      status: 'sent',
    })
    expect(await to({ endpoint: 'https://evil.example.com/x', keys })).toMatchObject({
      status: 'failed',
      code: 'notification_channels_host_not_allowed',
    })
    expect(await to({ endpoint: `${service.origin}/push/x` })).toMatchObject({
      status: 'failed',
      code: 'notification_channels_invalid_route',
    })
    expect(service.requests).toHaveLength(1)
  })
})

// Keep the cipher import used: the independent receiver above only decrypts, and this proves the
// AES-GCM primitive round-trips here (a broken OpenSSL build would fail loudly, not quietly).
it('AES-128-GCM round-trips in this runtime', () => {
  const key = randomBytes(16)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-128-gcm', key, iv)
  const sealed = Buffer.concat([cipher.update('x'), cipher.final()])
  const decipher = createDecipheriv('aes-128-gcm', key, iv)
  decipher.setAuthTag(cipher.getAuthTag())
  expect(Buffer.concat([decipher.update(sealed), decipher.final()]).toString()).toBe('x')
})
