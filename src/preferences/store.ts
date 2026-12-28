/**
 * Reads and writes the three tables: preferences, quiet hours and push subscriptions. Every call
 * names its subject (`{ type: 'users', id: '7' }`), and every query filters by it, so one user's
 * call can never touch another user's rows. Tenancy is the ORM's: with a tenant column, every
 * query is also scoped to the current tenant (and PostgreSQL row-level security applies).
 *
 * Push endpoints are stored with a SHA-256 hash, which is the unique key: an endpoint presented
 * again (by the same browser, possibly signed in as someone else now) moves to the new subject
 * instead of creating a second row, so a shared computer never keeps pushing the previous user's
 * notifications (RFC-0038 §6).
 *
 * @module
 */
import { createHash } from 'node:crypto'
import { isUniqueViolation } from '../errors.ts'
import { ANY, PREFERENCES_TABLE, PUSH_TABLE, QUIET_HOURS_TABLE } from '../names.ts'
import { isoOf, type Row, type RowModel, rowModel, truthy } from './orm.ts'
import type { QuietHours } from './quiet-hours.ts'
import type { PreferenceChoice } from './resolve.ts'

/**
 * Whose preferences: a notifiable key.
 *
 * @example
 * const subject: Subject = { type: 'users', id: '7' }
 */
export interface Subject {
  readonly type: string
  readonly id: string
}

/**
 * A stored preference with when it last changed.
 *
 * @example
 * const row: StoredPreference = { type: 'invoice-paid', channel: 'sms', enabled: false, updatedAt: '2026-12-28T10:00:00.000Z' }
 */
export interface StoredPreference extends PreferenceChoice {
  readonly updatedAt: string | undefined
}

/**
 * A push subscription as the API shows it: never the endpoint or keys.
 *
 * @example
 * const view: SubscriptionView = { id: 3, host: 'fcm.googleapis.com', createdAt: '…', lastUsedAt: undefined }
 */
export interface SubscriptionView {
  readonly id: number
  /** The push service host (so a user can tell browsers apart). */
  readonly host: string
  readonly createdAt: string | undefined
  readonly lastUsedAt: string | undefined
}

/**
 * A push subscription with what sending needs.
 *
 * @example
 * const target: PushTarget = { id: 3, endpoint: 'https://fcm.googleapis.com/…', p256dh: '…', auth: '…' }
 */
export interface PushTarget {
  readonly id: number
  readonly endpoint: string
  readonly p256dh: string
  readonly auth: string
}

/**
 * A new subscription, checked by the caller.
 *
 * @example
 * const input: NewSubscription = { endpoint, p256dh, auth }
 */
export interface NewSubscription {
  readonly endpoint: string
  readonly p256dh: string
  readonly auth: string
}

/**
 * The SHA-256 of an endpoint, hex (the subscription's unique key).
 *
 * @example
 * endpointHash('https://fcm.googleapis.com/fcm/send/abc').length // 64
 */
export function endpointHash(endpoint: string): string {
  return createHash('sha256').update(endpoint).digest('hex')
}

function idOf(row: Row): number {
  const id = row['id']
  return typeof id === 'number' ? id : Number(id)
}

/**
 * The preference tables, per subject.
 *
 * @example
 * const store = new PreferenceStore()
 * await store.preferences({ type: 'users', id: '7' })
 */
export class PreferenceStore {
  /** Models are built per call: the ORM must be bound (at boot) before the first one. */
  #preferences(): RowModel {
    return rowModel(PREFERENCES_TABLE)
  }

  #quiet(): RowModel {
    return rowModel(QUIET_HOURS_TABLE)
  }

  #push(): RowModel {
    return rowModel(PUSH_TABLE)
  }

  /**
   * Every stored preference of the subject, newest change first (at most `limit`).
   *
   * @example
   * await store.preferences(subject)
   */
  async preferences(subject: Subject, limit = 1000): Promise<StoredPreference[]> {
    const rows = await this.#preferences()
      .query()
      .where('notifiable_type', subject.type)
      .where('notifiable_id', subject.id)
      .orderBy('updated_at', 'desc')
      .orderBy('id', 'desc')
      .limit(limit)
      .get()
    return rows.map((row) => ({
      type: String(row['notification_type']),
      channel: String(row['channel']),
      enabled: truthy(row['enabled']),
      updatedAt: isoOf(row['updated_at']),
    }))
  }

  /**
   * Store choices (an existing `(type, channel)` row is updated), all or nothing.
   *
   * @example
   * await store.setPreferences(subject, [{ type: 'invoice-paid', channel: 'sms', enabled: false }])
   */
  async setPreferences(subject: Subject, choices: readonly PreferenceChoice[]): Promise<void> {
    const model = this.#preferences()
    await onceMore(() =>
      model.transaction(async () => {
        for (const choice of choices) {
          const existing = await model
            .query()
            .where('notifiable_type', subject.type)
            .where('notifiable_id', subject.id)
            .where('notification_type', choice.type)
            .where('channel', choice.channel)
            .first()
          if (existing === undefined) {
            await model.forceCreate({
              notifiable_type: subject.type,
              notifiable_id: subject.id,
              notification_type: choice.type,
              channel: choice.channel,
              enabled: choice.enabled,
            })
          } else if (truthy(existing['enabled']) !== choice.enabled) {
            Object.assign(existing, { enabled: choice.enabled })
            await existing.save()
          }
        }
      }),
    )
  }

  /**
   * Forget choices (`undefined`: every choice of the subject). Returns how many were removed.
   *
   * @example
   * await store.clearPreferences(subject, [{ type: 'invoice-paid', channel: ANY }])
   */
  async clearPreferences(
    subject: Subject,
    which?: readonly { readonly type: string; readonly channel: string }[],
  ): Promise<number> {
    const model = this.#preferences()
    return model.transaction(async () => {
      const rows = await model
        .query()
        .where('notifiable_type', subject.type)
        .where('notifiable_id', subject.id)
        .get()
      let removed = 0
      for (const row of rows) {
        const match =
          which === undefined ||
          which.some(
            (entry) => entry.type === row['notification_type'] && entry.channel === row['channel'],
          )
        if (match) {
          await row.delete()
          removed++
        }
      }
      return removed
    })
  }

  /**
   * The choices needed to decide one delivery: rows for the type and for `*`.
   *
   * @example
   * await store.choicesFor(subject, 'invoice-paid')
   */
  async choicesFor(subject: Subject, type: string): Promise<PreferenceChoice[]> {
    const rows = await this.#preferences()
      .query()
      .where('notifiable_type', subject.type)
      .where('notifiable_id', subject.id)
      .whereIn('notification_type', [type, ANY])
      .get()
    return rows.map((row) => ({
      type: String(row['notification_type']),
      channel: String(row['channel']),
      enabled: truthy(row['enabled']),
    }))
  }

  /**
   * The subject's quiet hours, if set.
   *
   * @example
   * await store.quietHours(subject) // { start: '22:00', end: '07:00', timezone: 'UTC' }
   */
  async quietHours(subject: Subject): Promise<QuietHours | undefined> {
    const row = await this.#quietRow(subject)
    if (row === undefined) return undefined
    return {
      start: String(row['starts_at']),
      end: String(row['ends_at']),
      timezone: String(row['timezone']),
    }
  }

  /**
   * Set (or replace) the subject's quiet hours.
   *
   * @example
   * await store.setQuietHours(subject, { start: '22:00', end: '07:00', timezone: 'UTC' })
   */
  async setQuietHours(subject: Subject, window: QuietHours): Promise<void> {
    const model = this.#quiet()
    const values = { starts_at: window.start, ends_at: window.end, timezone: window.timezone }
    await onceMore(() =>
      model.transaction(async () => {
        const existing = await this.#quietRow(subject)
        if (existing === undefined)
          await model.forceCreate({
            notifiable_type: subject.type,
            notifiable_id: subject.id,
            ...values,
          })
        else {
          Object.assign(existing, values)
          await existing.save()
        }
      }),
    )
  }

  /**
   * Remove the subject's quiet hours. `true` when there were some.
   *
   * @example
   * await store.clearQuietHours(subject)
   */
  async clearQuietHours(subject: Subject): Promise<boolean> {
    const existing = await this.#quietRow(subject)
    if (existing === undefined) return false
    await existing.delete()
    return true
  }

  #quietRow(subject: Subject): Promise<Row | undefined> {
    return this.#quiet()
      .query()
      .where('notifiable_type', subject.type)
      .where('notifiable_id', subject.id)
      .first()
  }

  /**
   * The subject's push subscriptions, oldest first.
   *
   * @example
   * await store.subscriptions(subject)
   */
  async subscriptions(subject: Subject): Promise<SubscriptionView[]> {
    const rows = await this.#subscriptionRows(subject)
    return rows.map((row) => ({
      id: idOf(row),
      host: URL.canParse(String(row['endpoint'])) ? new URL(String(row['endpoint'])).host : '',
      createdAt: isoOf(row['created_at']),
      lastUsedAt: isoOf(row['last_used_at']),
    }))
  }

  /**
   * What sending to the subject needs.
   *
   * @example
   * for (const target of await store.pushTargets(subject)) await send(target)
   */
  async pushTargets(subject: Subject): Promise<PushTarget[]> {
    const rows = await this.#subscriptionRows(subject)
    return rows.map((row) => ({
      id: idOf(row),
      endpoint: String(row['endpoint']),
      p256dh: String(row['p256dh']),
      auth: String(row['auth']),
    }))
  }

  #subscriptionRows(subject: Subject): Promise<Row[]> {
    return (
      this.#push()
        .query()
        .where('notifiable_type', subject.type)
        .where('notifiable_id', subject.id)
        // Oldest first, so the subscription evicted beyond the limit is the oldest one (an id may
        // not follow creation order on every engine).
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .limit(100)
        .get()
    )
  }

  /**
   * Save a subscription for the subject. The same endpoint again (from this or another subject in
   * the tenant) is moved to the subject with the new keys. When the subject already has `max`
   * subscriptions, the least recently created one is dropped first. Returns the subscription id.
   *
   * @example
   * await store.subscribe(subject, { endpoint, p256dh, auth }, 10)
   */
  async subscribe(subject: Subject, input: NewSubscription, max: number): Promise<number> {
    const model = this.#push()
    const hash = endpointHash(input.endpoint)
    const values = {
      notifiable_type: subject.type,
      notifiable_id: subject.id,
      endpoint: input.endpoint,
      p256dh: input.p256dh,
      auth: input.auth,
    }
    const attempt = (): Promise<number> =>
      model.transaction(async () => {
        const existing = await model.query().where('endpoint_hash', hash).first()
        if (existing !== undefined) {
          Object.assign(existing, values)
          await existing.save()
          return idOf(existing)
        }
        const mine = await this.#subscriptionRows(subject)
        for (const old of mine.slice(0, Math.max(0, mine.length - max + 1))) await old.delete()
        const created = await model.forceCreate({ ...values, endpoint_hash: hash })
        return idOf(created)
      })
    // Two requests saved the same endpoint at once: the loser updates the winner's row.
    return onceMore(attempt)
  }

  /**
   * Remove one of the subject's subscriptions. `false` when it isn't the subject's (or doesn't
   * exist): the caller answers 404 either way, so ids of others can't be probed.
   *
   * @example
   * await store.unsubscribe(subject, 3)
   */
  async unsubscribe(subject: Subject, id: number): Promise<boolean> {
    const row = await this.#push()
      .query()
      .where('id', id)
      .where('notifiable_type', subject.type)
      .where('notifiable_id', subject.id)
      .first()
    if (row === undefined) return false
    await row.delete()
    return true
  }

  /**
   * Drop this browser's subscription, whoever saved it (in the current tenant). For sign-out:
   * presenting the endpoint proves holding the browser, the same rule that lets {@link subscribe}
   * move it to a new user. `false` when there was none.
   *
   * @example
   * await store.forgetEndpoint(subscription.endpoint)
   */
  async forgetEndpoint(endpoint: string): Promise<boolean> {
    const row = await this.#push().query().where('endpoint_hash', endpointHash(endpoint)).first()
    if (row === undefined) return false
    await row.delete()
    return true
  }

  /**
   * Drop a subscription the push service says is gone (404/410).
   *
   * @example
   * await store.forget(3)
   */
  async forget(id: number): Promise<void> {
    const row = await this.#push().query().where('id', id).first()
    if (row !== undefined) await row.delete()
  }

  /**
   * Record a successful push.
   *
   * @example
   * await store.touch(3, new Date())
   */
  async touch(id: number, at: Date): Promise<void> {
    const row = await this.#push().query().where('id', id).first()
    if (row === undefined) return
    Object.assign(row, { last_used_at: at.toISOString() })
    await row.save()
  }
}

/**
 * Run a read-then-write transaction, and once more when it lost a race on a unique index (two
 * requests created the same row at once): the second run reads the winner's row and updates it.
 * The failed transaction is rolled back first (on PostgreSQL a violation aborts the transaction,
 * so the retry is a new one, or a new savepoint inside the caller's).
 */
async function onceMore<T>(attempt: () => Promise<T>): Promise<T> {
  try {
    return await attempt()
  } catch (error) {
    if (!isUniqueViolation(error)) throw error
    return attempt()
  }
}
