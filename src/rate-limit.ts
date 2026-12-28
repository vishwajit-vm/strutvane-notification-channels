/**
 * Per-channel send limits, counted in the framework's rate-limit store (`RateLimitStoreToken`:
 * the app's cache, so the count is shared by every worker that uses the same cache).
 *
 * - Per channel **and tenant**, so one team that sends a flood can't use up another team's budget.
 * - Per recipient (SMS) **across tenants**, so a bug or an abuse that texts one person in a loop
 *   stops after `sms.perRecipient` (5 an hour), even when the sends come from many teams (one
 *   attacker can create many teams in a self-serve app: the usual SMS-pumping pattern).
 * - The recipient is counted under a keyed hash (HMAC with a key derived from the app key), never
 *   the number: the E.164 space is small enough to reverse a plain hash, and the cache is not the
 *   place to keep phone numbers.
 *
 * A fixed window: the first send starts a counter that expires after `perSeconds`. Over the limit,
 * the send throws a retryable `nc_rate_limited`, so a queued job is tried again later and nothing
 * is lost.
 *
 * @module
 */
import { createHmac } from 'node:crypto'
import type { CacheStore } from '@strutvane/framework'
import { ChannelDeliveryError } from './errors.ts'
import type { RateLimit } from './settings.ts'

/** The prefix of every key this package counts under. */
export const RATE_KEY_PREFIX = 'notification-channels:rate:'

/**
 * Counts sends and refuses those over a limit.
 *
 * @example
 * const limiter = new ChannelRateLimiter(() => app.make(RateLimitStoreToken), secret)
 * await limiter.hit('slack', delivery.tenantId, settings.slack.rateLimit)
 */
export class ChannelRateLimiter {
  readonly #store: () => CacheStore
  readonly #secret: Uint8Array

  /**
   * `store` is resolved per call, so a store bound after boot (tests, Redis) is used. `secret`
   * keys the recipient hash: the same secret in every worker (derived from the app key), so the
   * counts agree.
   */
  constructor(store: () => CacheStore, secret: Uint8Array) {
    this.#store = store
    this.#secret = secret
  }

  /**
   * The key a recipient is counted under: an HMAC of the value, 32 hex characters.
   *
   * @example
   * limiter.subject('+15551234567') // 'b0c1…'
   */
  subject(value: string): string {
    return createHmac('sha256', this.#secret).update(value).digest('hex').slice(0, 32)
  }

  /**
   * Count one send for `channel` in `tenant`; throw when it is over `limit`.
   *
   * @throws ChannelDeliveryError `nc_rate_limited` (retryable)
   * @example
   * await limiter.hit('sms', tenantId, settings.sms.rateLimit)
   */
  async hit(channel: string, tenant: string | undefined, limit: RateLimit): Promise<void> {
    // Tenant ids are UUIDs, so `_` (no tenant) never collides with one.
    await this.#count(`${channel}:${tenant ?? '_'}`, limit, channel, 'channel_limit')
  }

  /**
   * Count one send to `recipient` on `channel`, whatever the tenant; throw when it is over `limit`.
   *
   * @throws ChannelDeliveryError `nc_rate_limited` (retryable)
   * @example
   * await limiter.hitRecipient('sms', '+15551234567', settings.sms.perRecipient)
   */
  async hitRecipient(channel: string, recipient: string, limit: RateLimit): Promise<void> {
    await this.#count(`${channel}:to:${this.subject(recipient)}`, limit, channel, 'recipient_limit')
  }

  async #count(key: string, limit: RateLimit, channel: string, reason: string): Promise<void> {
    const count = await this.#store().increment(`${RATE_KEY_PREFIX}${key}`, 1, limit.perSeconds)
    if (count > limit.max)
      throw new ChannelDeliveryError('nc_rate_limited', channel, { retryable: true, reason })
  }
}
