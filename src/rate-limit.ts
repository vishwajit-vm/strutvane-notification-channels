/**
 * Per-channel send limits, counted in the framework's rate-limit store (`RateLimitStoreToken`:
 * the app's cache, so the count is shared by every worker that uses the same cache).
 *
 * Counted per channel **and tenant**, so one team that sends a flood can't use up another team's
 * budget, and SMS also per recipient (a hash of the number, never the number), so a bug or an
 * abuse that texts one person in a loop stops after `sms.perRecipient` (5 an hour).
 *
 * A fixed window: the first send starts a counter that expires after `perSeconds`. Over the limit,
 * the send throws a retryable `nc_rate_limited`, so a queued job is tried again later and nothing
 * is lost.
 *
 * @module
 */
import { createHash } from 'node:crypto'
import type { CacheStore } from '@strutvane/framework'
import { ChannelDeliveryError } from './errors.ts'
import type { RateLimit } from './settings.ts'

/** The prefix of every key this package counts under. */
export const RATE_KEY_PREFIX = 'notification-channels:rate:'

/**
 * A short, stable hash for a key part that must not be stored as is (a phone number).
 *
 * @example
 * keyHash('+15551234567') // 'b0c1…' (32 hex characters)
 */
export function keyHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32)
}

/**
 * Counts sends against limits.
 *
 * @example
 * await limiter.hit('slack', tenantId, settings.slack.rateLimit)
 */
export class ChannelRateLimiter {
  readonly #store: () => CacheStore

  /** `store` is resolved per call, so a store bound after boot (tests, Redis) is used. */
  constructor(store: () => CacheStore) {
    this.#store = store
  }

  /**
   * Count one send for `channel` in `tenant` (and `subject`, when given); throw when it is over
   * `limit`.
   *
   * @throws ChannelDeliveryError `nc_rate_limited` (retryable)
   * @example
   * await limiter.hit('sms', tenantId, limits.perRecipient, keyHash(phone))
   */
  async hit(
    channel: string,
    tenant: string | undefined,
    limit: RateLimit,
    subject?: string,
  ): Promise<void> {
    const key = `${RATE_KEY_PREFIX}${channel}:${tenant ?? '_'}${subject === undefined ? '' : `:${subject}`}`
    const count = await this.#store().increment(key, 1, limit.perSeconds)
    if (count > limit.max)
      throw new ChannelDeliveryError('nc_rate_limited', channel, {
        retryable: true,
        reason: subject === undefined ? 'channel_limit' : 'recipient_limit',
      })
  }
}
