/**
 * The sent-pair record (RFC-0038 §4.1 "ambiguous outcomes"): which `(notification id, channel,
 * route)` deliveries already succeeded, so a redelivery of the same notification (a retried job,
 * a second worker picking up a job whose first run timed out after sending) skips them instead of
 * messaging the person twice.
 *
 * Kept in the framework's rate-limit store (the app's cache: shared by every worker when the cache
 * is) for {@link SENT_TTL_SECONDS}. The route is stored as a keyed hash (the limiter's HMAC), never
 * the webhook URL, number or endpoint itself. The record is written after a success, so a crash
 * between the provider's answer and the write can still send twice; the other two protections
 * cover what this can't: SMS doesn't retry after the request was written (`sms.retryAfterWrite`),
 * and web push sends a `Topic`, so the push service replaces a duplicate.
 *
 * After `key:rotate` the record is still read under the earlier keys (`keyring.deriveAll`), so a
 * redelivery during a rotation is still recognised; new records use the current key.
 *
 * @module
 */
import type { CacheStore } from '@strutvane/framework'
import { keyedHash } from './rate-limit.ts'

/** How long a success is remembered: longer than any queue retry window. */
export const SENT_TTL_SECONDS: number = 7 * 86_400

/** The prefix of every key the record writes. */
export const SENT_KEY_PREFIX = 'notification-channels:sent:'

/**
 * Remembers successful deliveries.
 *
 * @example
 * if (await ledger.seen(delivery.id, 'slack', url.href)) return { status: 'skipped', reason: 'already_sent' }
 */
export class SentLedger {
  readonly #store: () => CacheStore
  readonly #secrets: readonly Uint8Array[]

  /**
   * `secrets` are the hash keys, current first (the keyring's subkeys for every app key), so no
   * route or id reaches the cache in the clear.
   */
  constructor(store: () => CacheStore, secrets: readonly Uint8Array[]) {
    if (secrets.length === 0) throw new TypeError('SentLedger needs at least one key.')
    this.#store = store
    this.#secrets = secrets
  }

  #key(secret: Uint8Array, id: string, channel: string, route: string): string {
    return `${SENT_KEY_PREFIX}${keyedHash(secret, id)}:${channel}:${keyedHash(secret, route)}`
  }

  /**
   * Did this delivery already succeed?
   *
   * @example
   * await ledger.seen(id, 'sms', '+15551234567')
   */
  async seen(id: string, channel: string, route: string): Promise<boolean> {
    const store = this.#store()
    for (const secret of this.#secrets)
      if (await store.has(this.#key(secret, id, channel, route))) return true
    return false
  }

  /**
   * Record a success. Best effort: a cache failure must not turn a sent message into a failed (and
   * retried, so duplicated) one.
   *
   * @example
   * await ledger.record(id, 'sms', '+15551234567')
   */
  async record(id: string, channel: string, route: string): Promise<void> {
    try {
      const [current] = this.#secrets
      if (current !== undefined)
        await this.#store().put(this.#key(current, id, channel, route), 1, SENT_TTL_SECONDS)
    } catch {
      // The next redelivery may send again; the other protections still apply.
    }
  }
}
