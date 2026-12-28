/**
 * The preference centre's API through a real booted Application: who may call it, whose data it
 * touches (always the caller's own), strict input with every issue listed, nothing echoed back,
 * tenancy, the optional permission, the write rate limit and the push-subscription ownership rules.
 */
import { PermissionProviderToken } from '@strutvane/framework/core'
import { describe, expect, it } from 'vitest'
import { generateVapidKeys } from '../src/push/keys.ts'
import { actor, ncApp, TENANT_A, TENANT_B } from './helpers/app.ts'

const BASE = '/api/_notification-channels'
const P256DH =
  'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'
const AUTH = 'BTBZMqHH6r4Tts7J_aSIgg'
const subscription = (n: number) => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/device-${n}`,
  expirationTime: null,
  keys: { p256dh: P256DH, auth: AUTH },
})

const TYPES = {
  'invoice-paid': { label: 'Invoice paid', channels: ['mail', 'slack', 'sms'] },
  'security-alert': { label: 'Security alerts', locked: true },
  digest: { label: 'Weekly digest', default: false },
}

function pushSettings() {
  const keys = generateVapidKeys()
  return {
    channels: ['slack', 'teams', 'sms', 'web-push'],
    webPush: { ...keys, subject: 'mailto:ops@example.com' },
    preferences: { types: TYPES },
  }
}

describe('preferences API', () => {
  it('needs a signed-in user on every route', async () => {
    const t = await ncApp({ settings: pushSettings() })
    for (const [method, path] of [
      ['GET', '/preferences'],
      ['PUT', '/preferences'],
      ['DELETE', '/preferences'],
      ['GET', '/preferences/changes'],
      ['GET', '/quiet-hours'],
      ['PUT', '/quiet-hours'],
      ['DELETE', '/quiet-hours'],
      ['GET', '/push-subscriptions'],
      ['POST', '/push-subscriptions'],
      ['DELETE', '/push-subscriptions/1'],
      ['POST', '/push-subscriptions/forget'],
      ['GET', '/web-push/key'],
    ] as const) {
      const { status, body } = await t.json(method, `${BASE}${path}`)
      expect(status, `${method} ${path}`).toBe(401)
      expect(body['code']).toBe('notification_channels_unauthenticated')
    }
  })

  it('lists what is on offer and stores the caller’s own choices', async () => {
    const t = await ncApp({ settings: { preferences: { types: TYPES } } })
    const alice = actor('1')
    const initial = await t.json('GET', `${BASE}/preferences`, { actor: alice })
    expect(initial.status).toBe(200)
    const data = initial.body['data'] as Record<string, unknown>
    expect(data['channels']).toEqual(['mail', 'database', 'broadcast', 'slack', 'teams', 'sms'])
    expect(data['types']).toEqual([
      {
        type: 'invoice-paid',
        label: 'Invoice paid',
        labelKey: 'notification-channels.types.invoice-paid',
        channels: ['mail', 'slack', 'sms'],
        default: true,
        locked: false,
      },
      {
        type: 'security-alert',
        label: 'Security alerts',
        labelKey: 'notification-channels.types.security-alert',
        channels: ['mail', 'database', 'broadcast', 'slack', 'teams', 'sms'],
        default: true,
        locked: true,
      },
      {
        type: 'digest',
        label: 'Weekly digest',
        labelKey: 'notification-channels.types.digest',
        channels: ['mail', 'database', 'broadcast', 'slack', 'teams', 'sms'],
        default: false,
        locked: false,
      },
    ])
    expect(data['preferences']).toEqual([])
    const put = await t.json('PUT', `${BASE}/preferences`, {
      actor: alice,
      body: {
        preferences: [
          { type: 'invoice-paid', channel: 'sms', enabled: false },
          { type: '*', channel: 'teams', enabled: false },
        ],
      },
    })
    expect(put.status).toBe(200)
    const mine = await t.json('GET', `${BASE}/preferences`, { actor: alice })
    expect((mine.body['data'] as Record<string, unknown>)['preferences']).toHaveLength(2)
    // Bob sees none of Alice's.
    const bob = await t.json('GET', `${BASE}/preferences`, { actor: actor('2') })
    expect((bob.body['data'] as Record<string, unknown>)['preferences']).toEqual([])
    const changes = await t.json('GET', `${BASE}/preferences/changes?limit=1`, { actor: alice })
    expect(changes.status).toBe(200)
    expect(changes.body['data']).toHaveLength(1)
    expect(changes.body['meta']).toEqual({ page: { size: 1, hasMore: true, nextCursor: '1' } })
    const next = await t.json('GET', `${BASE}/preferences/changes?limit=1&cursor=1`, {
      actor: alice,
    })
    expect(next.body['meta']).toEqual({ page: { size: 1, hasMore: false, nextCursor: null } })
    const row = (next.body['data'] as Record<string, unknown>[])[0] ?? {}
    expect(Object.keys(row).sort()).toEqual([
      'channel',
      'enabled',
      'id',
      'label',
      'type',
      'updated_at',
    ])
    // Clear one, then all.
    expect(
      (await t.call('DELETE', `${BASE}/preferences?type=*&channel=teams`, { actor: alice })).status,
    ).toBe(204)
    expect((await t.call('DELETE', `${BASE}/preferences`, { actor: alice })).status).toBe(204)
    const cleared = await t.json('GET', `${BASE}/preferences`, { actor: alice })
    expect((cleared.body['data'] as Record<string, unknown>)['preferences']).toEqual([])
  })

  it('lists every issue at once and never echoes input', async () => {
    const t = await ncApp({ settings: { preferences: { types: TYPES } } })
    const evil = '<script>alert(1)</script>'
    const { status, body } = await t.json('PUT', `${BASE}/preferences`, {
      actor: actor('1'),
      body: {
        [evil]: 1,
        preferences: [
          { type: evil, channel: 'sms', enabled: false },
          { type: 'invoice-paid', channel: 'teams', enabled: false },
          { type: 'security-alert', channel: 'mail', enabled: false },
          { type: 'invoice-paid', channel: 'sms', enabled: 'no' },
          { type: '*', channel: 'pager', enabled: false },
          { type: '*', channel: 'sms', enabled: false },
          { type: '*', channel: 'sms', enabled: true },
          'x',
          { type: '*', channel: 'sms', enabled: true, extra: 1 },
        ],
      },
    })
    expect(status).toBe(422)
    expect(body['code']).toBe('notification_channels_validation_failed')
    const codes = (body['issues'] as { code: string; field: string }[]).map(
      (i) => `${i.field}:${i.code}`,
    )
    expect(codes).toEqual([
      ':unknown_key',
      'preferences.0.type:not_listed',
      'preferences.1.channel:channel_not_allowed',
      'preferences.2.type:locked',
      'preferences.3.enabled:invalid_type',
      'preferences.4.channel:channel_not_allowed',
      'preferences.6:duplicate',
      'preferences.7:invalid_type',
      'preferences.8.extra:unknown_key',
      'preferences.8:duplicate',
    ])
    expect(JSON.stringify(body)).not.toContain('script')
    expect(body['fieldErrors']).toBeDefined()
  })

  it('refuses bodies of the wrong shape and size', async () => {
    const t = await ncApp({ settings: { preferences: { types: TYPES } } })
    const alice = actor('1')
    for (const body of [[], 'x', {}, { preferences: [] }, { preferences: 'x' }]) {
      const res = await t.json('PUT', `${BASE}/preferences`, { actor: alice, body })
      expect(res.status, JSON.stringify(body)).toBe(422)
    }
    const many = Array.from({ length: 101 }, () => ({ type: '*', channel: 'sms', enabled: true }))
    const res = await t.json('PUT', `${BASE}/preferences`, {
      actor: alice,
      body: { preferences: many },
    })
    expect((res.body['issues'] as { code: string }[])[0]?.code).toBe('too_many_items')
    const malformed = await t.call('PUT', `${BASE}/preferences`, { actor: alice, raw: '{"x":' })
    expect(malformed.status).toBe(400)
  })

  it('refuses unknown, repeated and malformed query parameters', async () => {
    const t = await ncApp()
    const alice = actor('1')
    for (const query of [
      '/preferences?x=1',
      '/preferences/changes?limit=0',
      '/preferences/changes?limit=101',
      '/preferences/changes?limit=1&limit=2',
      '/preferences/changes?cursor=-1',
      '/preferences/changes?cursor=99999',
      '/quiet-hours?debug=1',
    ]) {
      const { status, body } = await t.json('GET', `${BASE}${query}`, { actor: alice })
      expect(status, query).toBe(400)
      expect(body['code']).toBe('notification_channels_invalid_query')
    }
    for (const query of [
      '?type=x',
      '?channel=sms',
      '?type=Bad Type&channel=sms',
      '?type=*&channel=SMS!',
    ]) {
      const res = await t.json('DELETE', `${BASE}/preferences${query}`, { actor: alice })
      expect(res.status, query).toBe(400)
    }
  })

  it('stores quiet hours and checks times and time zones', async () => {
    const t = await ncApp()
    const alice = actor('1')
    expect((await t.json('GET', `${BASE}/quiet-hours`, { actor: alice })).body).toEqual({
      data: null,
    })
    const bad = await t.json('PUT', `${BASE}/quiet-hours`, {
      actor: alice,
      body: { start: '25:00', end: '7', timezone: 'Mars/Olympus', x: 1 },
    })
    expect(bad.status).toBe(422)
    expect(
      (bad.body['issues'] as { field: string; code: string }[]).map((i) => `${i.field}:${i.code}`),
    ).toEqual([
      'x:unknown_key',
      'start:invalid_time',
      'end:invalid_time',
      'timezone:invalid_timezone',
    ])
    const same = await t.json('PUT', `${BASE}/quiet-hours`, {
      actor: alice,
      body: { start: '22:00', end: '22:00', timezone: 'UTC' },
    })
    expect((same.body['issues'] as { code: string }[])[0]?.code).toBe('same_time')
    const missing = await t.json('PUT', `${BASE}/quiet-hours`, { actor: alice, body: {} })
    expect((missing.body['issues'] as { code: string }[]).map((i) => i.code)).toEqual([
      'required',
      'required',
      'required',
    ])
    const window = { start: '22:00', end: '07:00', timezone: 'Europe/Berlin' }
    expect(
      (await t.json('PUT', `${BASE}/quiet-hours`, { actor: alice, body: window })).status,
    ).toBe(200)
    expect((await t.json('GET', `${BASE}/quiet-hours`, { actor: alice })).body).toEqual({
      data: window,
    })
    expect((await t.json('GET', `${BASE}/quiet-hours`, { actor: actor('2') })).body).toEqual({
      data: null,
    })
    expect((await t.call('DELETE', `${BASE}/quiet-hours`, { actor: alice })).status).toBe(204)
    expect((await t.json('GET', `${BASE}/quiet-hours`, { actor: alice })).body).toEqual({
      data: null,
    })
  })
})

describe('push subscriptions API', () => {
  it('is not there unless web push is configured', async () => {
    const t = await ncApp()
    for (const [method, path] of [
      ['GET', '/push-subscriptions'],
      ['POST', '/push-subscriptions'],
      ['DELETE', '/push-subscriptions/1'],
      ['POST', '/push-subscriptions/forget'],
      ['GET', '/web-push/key'],
    ] as const) {
      const { status } = await t.json(method, `${BASE}${path}`, {
        actor: actor('1'),
        ...(method === 'GET' ? {} : { body: {} }),
      })
      expect(status, path).toBe(404)
    }
  })

  it('saves the caller’s browsers and lets only the owner remove them', async () => {
    const settings = pushSettings()
    const t = await ncApp({ settings })
    const alice = actor('1')
    const bob = actor('2')
    const key = await t.json('GET', `${BASE}/web-push/key`, { actor: alice })
    expect(key.body).toEqual({ data: { publicKey: settings.webPush.publicKey } })
    const saved = await t.json('POST', `${BASE}/push-subscriptions`, {
      actor: alice,
      body: subscription(1),
    })
    expect(saved.status).toBe(201)
    const id = (saved.body['data'] as { id: number }).id
    const list = await t.json('GET', `${BASE}/push-subscriptions`, { actor: alice })
    expect(list.body['data']).toEqual([
      { id, host: 'fcm.googleapis.com', createdAt: expect.any(String), lastUsedAt: undefined },
    ])
    expect(JSON.stringify(list.body)).not.toContain('device-1')
    // Bob can't see or delete Alice's browser; a missing id answers the same.
    expect(
      (await t.json('GET', `${BASE}/push-subscriptions`, { actor: bob })).body['data'],
    ).toEqual([])
    for (const path of [
      `/push-subscriptions/${id}`,
      '/push-subscriptions/999',
      '/push-subscriptions/abc',
      '/push-subscriptions/0',
    ]) {
      const res = await t.json('DELETE', `${BASE}${path}`, { actor: bob })
      expect(res.status, path).toBe(404)
      expect(res.body['code']).toBe('notification_channels_not_found')
    }
    expect(
      (await t.call('DELETE', `${BASE}/push-subscriptions/${id}`, { actor: alice })).status,
    ).toBe(204)
  })

  it('forgets this browser on sign-out, whoever saved it, and says nothing about others', async () => {
    const t = await ncApp({ settings: pushSettings() })
    const alice = actor('1')
    const bob = actor('2')
    await t.json('POST', `${BASE}/push-subscriptions`, { actor: alice, body: subscription(1) })
    await t.json('POST', `${BASE}/push-subscriptions`, { actor: alice, body: subscription(2) })
    const endpoint = subscription(1).endpoint
    // Bob signs in on Alice's old browser, then signs out: the browser is dropped for Alice too.
    const forgot = await t.call('POST', `${BASE}/push-subscriptions/forget`, {
      actor: bob,
      body: { endpoint },
    })
    expect(forgot.status).toBe(204)
    const left = (await t.json('GET', `${BASE}/push-subscriptions`, { actor: alice })).body['data']
    expect(left).toHaveLength(1)
    // An endpoint nobody saved answers the same, so it can't be used to probe.
    const unknown = await t.call('POST', `${BASE}/push-subscriptions/forget`, {
      actor: bob,
      body: { endpoint: 'https://fcm.googleapis.com/fcm/send/nobody' },
    })
    expect(unknown.status).toBe(204)
    for (const body of [{}, { endpoint: 1 }, { endpoint: 'not a url' }, { endpoint, extra: 1 }]) {
      const res = await t.json('POST', `${BASE}/push-subscriptions/forget`, { actor: bob, body })
      expect(res.status, JSON.stringify(body)).toBe(422)
    }
  })

  it('refuses endpoints outside the push-service allow-list and keys off the curve', async () => {
    const t = await ncApp({ settings: pushSettings() })
    const alice = actor('1')
    // (http: and explicit ports are allowed only in local/testing, for a local receiver: the
    // production refusal is in units.test.ts.)
    for (const endpoint of [
      'https://evil.example.com/push',
      'https://169.254.169.254/latest/meta-data',
      'https://user:pass@fcm.googleapis.com/x', // trufflehog:ignore
      'https://fcm.googleapis.com/x#frag',
      'javascript:alert(1)',
      `https://fcm.googleapis.com/${'a'.repeat(2100)}`,
    ]) {
      const res = await t.json('POST', `${BASE}/push-subscriptions`, {
        actor: alice,
        body: { ...subscription(1), endpoint },
      })
      expect(res.status, endpoint.slice(0, 60)).toBe(422)
      expect((res.body['issues'] as { code: string }[])[0]?.code).toBe('invalid_endpoint')
    }
    for (const keys of [
      { p256dh: 'AAAA', auth: AUTH },
      { p256dh: P256DH, auth: 'AAAA' },
      { p256dh: `B${'A'.repeat(86)}`, auth: AUTH },
      { p256dh: P256DH },
      { p256dh: P256DH, auth: AUTH, extra: 'x' },
    ]) {
      const res = await t.json('POST', `${BASE}/push-subscriptions`, {
        actor: alice,
        body: { ...subscription(1), keys },
      })
      expect(res.status, JSON.stringify(keys)).toBe(422)
    }
    const shapes = await t.json('POST', `${BASE}/push-subscriptions`, {
      actor: alice,
      body: { endpoint: 1, keys: 'x', expirationTime: 'soon' },
    })
    expect((shapes.body['issues'] as { field: string }[]).map((i) => i.field)).toEqual([
      'expirationTime',
      'endpoint',
      'keys',
    ])
    expect(
      (await t.json('POST', `${BASE}/push-subscriptions`, { actor: alice, body: 'x' })).status,
    ).toBe(422)
  })
})

describe('access rules', () => {
  it('needs a team when tenancy is on, and keeps each team’s data apart', async () => {
    const t = await ncApp({
      tenancy: true,
      engine: 'pglite',
      runtimeRole: true,
      settings: { preferences: { types: TYPES } },
    })
    const outside = await t.json('GET', `${BASE}/preferences`, { actor: actor('1') })
    expect(outside.status).toBe(403)
    expect(outside.body['code']).toBe('notification_channels_tenant_required')
    const inA = actor('1', TENANT_A)
    await t.json('PUT', `${BASE}/preferences`, {
      actor: inA,
      body: { preferences: [{ type: '*', channel: 'sms', enabled: false }] },
    })
    const a = await t.json('GET', `${BASE}/preferences`, { actor: inA })
    expect((a.body['data'] as Record<string, unknown>)['preferences']).toHaveLength(1)
    const b = await t.json('GET', `${BASE}/preferences`, { actor: actor('1', TENANT_B) })
    expect((b.body['data'] as Record<string, unknown>)['preferences']).toEqual([])
  })

  it('checks preferences.permission with the app’s permission provider, deny by default', async () => {
    const granted = new Set<string>(['1'])
    const t = await ncApp({
      settings: { preferences: { permission: 'notifications.manage' } },
      before: (app) => {
        app.container.value(PermissionProviderToken, {
          can: async (who: { id: string } | null, permission: string) => ({
            allowed: who !== null && granted.has(who.id) && permission === 'notifications.manage',
          }),
          filterFor: async () => ({ kind: 'none' }),
        } as never)
      },
    })
    expect((await t.json('GET', `${BASE}/preferences`, { actor: actor('1') })).status).toBe(200)
    const denied = await t.json('GET', `${BASE}/preferences`, { actor: actor('2') })
    expect(denied.status).toBe(403)
    expect(denied.body['code']).toBe('notification_channels_forbidden')
  })

  it('denies everyone when a permission is required but no provider is bound', async () => {
    const t = await ncApp({ settings: { preferences: { permission: 'notifications.manage' } } })
    expect((await t.json('GET', `${BASE}/preferences`, { actor: actor('1') })).status).toBe(403)
  })

  it('limits writes per user', async () => {
    const t = await ncApp()
    const alice = actor('1')
    const window = { start: '22:00', end: '07:00', timezone: 'UTC' }
    let last = 0
    for (let i = 0; i < 31; i++)
      last = (await t.call('PUT', `${BASE}/quiet-hours`, { actor: alice, body: window })).status
    expect(last).toBe(429)
    const limited = await t.json('PUT', `${BASE}/quiet-hours`, { actor: alice, body: window })
    expect(limited.body['code']).toBe('notification_channels_rate_limited')
    // Reads and other users are not affected.
    expect((await t.call('GET', `${BASE}/quiet-hours`, { actor: alice })).status).toBe(200)
    expect(
      (await t.call('PUT', `${BASE}/quiet-hours`, { actor: actor('2'), body: window })).status,
    ).toBe(200)
  })

  it('answers 503 without details when the tables are missing', async () => {
    const t = await ncApp({ tables: false })
    const res = await t.json('GET', `${BASE}/preferences`, { actor: actor('1') })
    expect(res.status).toBe(503)
    expect(res.body['code']).toBe('notification_channels_unavailable')
    expect(JSON.stringify(res.body)).not.toMatch(/notification_preferences|SQL|no such/i)
    expect(t.logger.dump()).toContain('notification-channels: a request failed')
  })

  it('sets no-store and nosniff on every answer', async () => {
    const t = await ncApp()
    const res = await t.call('GET', `${BASE}/preferences`, { actor: actor('1') })
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('serves nothing with routes: false', async () => {
    const t = await ncApp({ settings: { routes: false } })
    expect((await t.call('GET', `${BASE}/preferences`, { actor: actor('1') })).status).toBe(404)
  })
})
