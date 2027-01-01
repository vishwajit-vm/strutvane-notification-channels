/**
 * The preference store on real engines (SQLite and PGlite), with and without tenancy, and on
 * PostgreSQL as a non-owner role so row-level security applies: per-subject isolation, upserts,
 * clearing, quiet hours, push subscriptions (re-assignment, the per-user cap, ownership on delete)
 * and tenant isolation.
 */
import { sql } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { endpointHash, PreferenceStore, type Subject } from '../src/preferences/store.ts'
import { type EngineName, ncApp, TENANT_A, TENANT_B } from './helpers/app.ts'

const ALICE: Subject = { type: 'users', id: '1' }
const BOB: Subject = { type: 'users', id: '2' }
const P256DH =
  'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'
const AUTH = 'BTBZMqHH6r4Tts7J_aSIgg'
const sub = (n: number) => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/device-${n}`,
  p256dh: P256DH,
  auth: AUTH,
})

describe.each<EngineName>(['sqlite', 'pglite'])('PreferenceStore on %s', (engine) => {
  it('stores, updates and clears choices per subject only', async () => {
    const t = await ncApp({ engine })
    const store = new PreferenceStore()
    await t.run(undefined, async () => {
      await store.setPreferences(ALICE, [
        { type: 'invoice-paid', channel: 'sms', enabled: false },
        { type: '*', channel: 'slack', enabled: true },
      ])
      await store.setPreferences(BOB, [{ type: 'invoice-paid', channel: 'sms', enabled: true }])
      // An update of an existing row, and a no-op write of the same value.
      await store.setPreferences(ALICE, [
        { type: 'invoice-paid', channel: 'sms', enabled: true },
        { type: '*', channel: 'slack', enabled: true },
      ])
      const alice = await store.preferences(ALICE)
      expect(alice.map((row) => [row.type, row.channel, row.enabled]).sort()).toEqual([
        ['*', 'slack', true],
        ['invoice-paid', 'sms', true],
      ])
      expect(alice.every((row) => typeof row.updatedAt === 'string')).toBe(true)
      expect(await store.choicesFor(ALICE, 'invoice-paid')).toHaveLength(2)
      expect(await store.choicesFor(ALICE, 'other')).toEqual([
        { type: '*', channel: 'slack', enabled: true },
      ])
      expect(await store.clearPreferences(ALICE, [{ type: '*', channel: 'slack' }])).toBe(1)
      expect(await store.clearPreferences(ALICE)).toBe(1)
      expect(await store.preferences(ALICE)).toEqual([])
      expect(await store.preferences(BOB)).toHaveLength(1)
    })
  })

  it('keeps one quiet-hours window per subject', async () => {
    const t = await ncApp({ engine })
    const store = new PreferenceStore()
    await t.run(undefined, async () => {
      expect(await store.quietHours(ALICE)).toBeUndefined()
      await store.setQuietHours(ALICE, { start: '22:00', end: '07:00', timezone: 'UTC' })
      await store.setQuietHours(ALICE, { start: '23:00', end: '06:30', timezone: 'Asia/Kolkata' })
      expect(await store.quietHours(ALICE)).toEqual({
        start: '23:00',
        end: '06:30',
        timezone: 'Asia/Kolkata',
      })
      expect(await store.quietHours(BOB)).toBeUndefined()
      expect(await store.clearQuietHours(BOB)).toBe(false)
      expect(await store.clearQuietHours(ALICE)).toBe(true)
      expect(await store.quietHours(ALICE)).toBeUndefined()
    })
  })

  it('moves a re-presented endpoint to the new subject, caps subscriptions and checks ownership', async () => {
    const t = await ncApp({ engine })
    const store = new PreferenceStore()
    await t.run(undefined, async () => {
      const first = await store.subscribe(ALICE, sub(1), 3)
      // The same browser, now signed in as Bob: one row, now Bob's.
      expect(await store.subscribe(BOB, sub(1), 3)).toBe(first)
      expect(await store.subscriptions(ALICE)).toEqual([])
      expect((await store.subscriptions(BOB)).map((s) => s.id)).toEqual([first])
      // The cap drops the oldest.
      for (const n of [2, 3, 4]) await store.subscribe(BOB, sub(n), 3)
      const bob = await store.pushTargets(BOB)
      expect(bob.map((target) => target.endpoint)).toEqual(
        [sub(2), sub(3), sub(4)].map((s) => s.endpoint),
      )
      const views = await store.subscriptions(BOB)
      expect(views[0]?.host).toBe('fcm.googleapis.com')
      expect(JSON.stringify(views)).not.toContain('device-')
      // Alice can't delete Bob's subscription; Bob can.
      const id = views[0]?.id ?? 0
      expect(await store.unsubscribe(ALICE, id)).toBe(false)
      expect(await store.unsubscribe(BOB, id)).toBe(true)
      expect(await store.unsubscribe(BOB, id)).toBe(false)
      await store.touch(views[1]?.id ?? 0, new Date(Date.UTC(2026, 11, 28)))
      expect((await store.subscriptions(BOB))[0]?.lastUsedAt).toBe('2026-12-28T00:00:00.000Z')
      await store.forget(views[1]?.id ?? 0)
      await store.forget(999_999)
      await store.touch(999_999, new Date())
      expect(await store.pushTargets(BOB)).toHaveLength(1)
    })
    const rows = await t.raw(sql`SELECT endpoint_hash FROM notification_push_subscriptions`)
    expect(rows.map((row) => row['endpoint_hash'])).toEqual([endpointHash(sub(4).endpoint)])
  })
})

describe.each<EngineName>(['sqlite', 'pglite'])('subscription eviction on %s', (engine) => {
  it('drops the subscription created first, by created_at, not by id', async () => {
    const t = await ncApp({ engine })
    const store = new PreferenceStore()
    await t.run(undefined, async () => {
      await store.subscribe(ALICE, sub(1), 2)
      await store.subscribe(ALICE, sub(2), 2)
    })
    // Make the second row the older one, so id order and creation order disagree.
    const [first] = await t.raw(
      sql`SELECT created_at FROM notification_push_subscriptions WHERE endpoint_hash = ${endpointHash(sub(1).endpoint)}`,
    )
    const older =
      first?.['created_at'] instanceof Date
        ? new Date(first['created_at'].getTime() - 3_600_000)
        : '2000-01-01 00:00:00'
    await t.raw(
      sql`UPDATE notification_push_subscriptions SET created_at = ${older} WHERE endpoint_hash = ${endpointHash(sub(2).endpoint)}`,
    )
    await t.run(undefined, async () => {
      await store.subscribe(ALICE, sub(3), 2)
      expect((await store.pushTargets(ALICE)).map((target) => target.endpoint).sort()).toEqual(
        [sub(1), sub(3)].map((s) => s.endpoint),
      )
    })
  })
})

describe.each<EngineName>(['sqlite', 'pglite'])('tenancy on %s', (engine) => {
  it('keeps every table per tenant', async () => {
    const t = await ncApp({ engine, tenancy: true, runtimeRole: engine === 'pglite' })
    const store = new PreferenceStore()
    await t.run(TENANT_A, async () => {
      await store.setPreferences(ALICE, [{ type: '*', channel: 'sms', enabled: false }])
      await store.setQuietHours(ALICE, { start: '22:00', end: '07:00', timezone: 'UTC' })
      await store.subscribe(ALICE, sub(1), 10)
    })
    await t.run(TENANT_B, async () => {
      expect(await store.preferences(ALICE)).toEqual([])
      expect(await store.quietHours(ALICE)).toBeUndefined()
      expect(await store.subscriptions(ALICE)).toEqual([])
      // The same endpoint in another tenant is that tenant's own row.
      await store.subscribe(ALICE, sub(1), 10)
      expect(await store.subscriptions(ALICE)).toHaveLength(1)
    })
    await t.run(TENANT_A, async () => {
      expect(await store.preferences(ALICE)).toHaveLength(1)
      expect(await store.subscriptions(ALICE)).toHaveLength(1)
    })
    const unscoped = t.raw(sql`SELECT tenant_id FROM notification_preferences`)
    if (engine === 'pglite') {
      // PostgreSQL as the runtime role: row-level security shows nothing outside a tenant, so
      // framework 0.8 refuses the cross-tenant statement instead of returning no rows
      // (framework#188).
      await expect(unscoped).rejects.toMatchObject({
        name: 'TenantBypassBlockedError',
        code: 'tenant_bypass_blocked_by_rls',
      })
    } else {
      expect((await unscoped).map((row) => row['tenant_id'])).toEqual([TENANT_A])
    }
  })

  it('refuses to read or write outside a tenant', async () => {
    const t = await ncApp({ engine, tenancy: true })
    const store = new PreferenceStore()
    await expect(t.run(undefined, () => store.preferences(ALICE))).rejects.toMatchObject({
      name: 'TenantRequiredError',
    })
  })
})
