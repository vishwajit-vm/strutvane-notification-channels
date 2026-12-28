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
 * - SMS also has daily caps (`sms.dailyMax` for the app, `sms.perTenantDailyMax` per tenant), per
 *   UTC day: a backstop against SMS pumping that a per-number limit can't catch.
 *
 * A fixed window: the first send starts a counter that expires after `perSeconds`. Over the limit,
 * the send throws `notification_channels_rate_limited`:
 *
 * - over the **channel** limit (`channel_limit`) it is retryable and says how long the window still
 *   lasts; the channel puts a queued delivery back on the queue for that long when it can (RFC-0038
 *   §4.1, at most a few times), else the delivery fails;
 * - over the **recipient** or a **daily** limit it is permanent: those limits stop abuse (texting
 *   one number in a loop, SMS pumping), so the refused messages are dropped and logged, never
 *   queued up to go out later.
 *
 * On framework 0.5.8 a queued job has one try, so a failure is final and recorded by the framework
 * (`notification.failed`).
 *
 * @module
 */
import { createHmac } from 'node:crypto'
import type { CacheStore } from '@strutvane/framework'
import { ChannelDeliveryError } from './errors.ts'
import type { RateLimit } from './settings.ts'

/**
 * A keyed hash of `value` (HMAC-SHA256, 128 bits as hex): how numbers, routes and notification ids
 * appear in cache keys.
 *
 * @example
 * keyedHash(secret, '+15551234567') // '3f2a…' (32 hex characters)
 */
export function keyedHash(secret: Uint8Array, value: string): string {
  return createHmac('sha256', secret).update(value).digest('hex').slice(0, 32)
}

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
    return keyedHash(this.#secret, value)
  }

  /**
   * Count one send for `channel` in `tenant`; throw when it is over `limit`.
   *
   * @throws ChannelDeliveryError `notification_channels_rate_limited` (retryable)
   * @example
   * await limiter.hit('sms', tenantId, settings.sms.rateLimit)
   */
  async hit(channel: string, tenant: string | undefined, limit: RateLimit): Promise<void> {
    // Tenant ids are UUIDs, so `_` (no tenant) never collides with one.
    await this.#count(`${channel}:${tenant ?? '_'}`, limit, channel, 'channel_limit', true)
  }

  /**
   * Count one send to `recipient` on `channel`, whatever the tenant; throw when it is over `limit`.
   *
   * @throws ChannelDeliveryError `notification_channels_rate_limited` (permanent: an abuse backstop)
   * @example
   * await limiter.hitRecipient('sms', '+15551234567', settings.sms.perRecipient)
   */
  async hitRecipient(channel: string, recipient: string, limit: RateLimit): Promise<void> {
    await this.#count(
      `${channel}:to:${this.subject(recipient)}`,
      limit,
      channel,
      'recipient_limit',
      false,
    )
  }

  /**
   * Count one text against the day's caps (UTC days): the app's `dailyMax` and the tenant's
   * `perTenantDailyMax` (`null`: no cap).
   *
   * The tenant's cap is counted first, so a tenant over its own cap never uses up the app's; a text
   * the app's cap refuses gives the tenant's unit back.
   *
   * @throws ChannelDeliveryError `notification_channels_rate_limited` (permanent)
   * @example
   * await limiter.hitDaily('sms', tenantId, { app: 1000, tenant: 200 }, Date.now())
   */
  async hitDaily(
    channel: string,
    tenant: string | undefined,
    caps: { readonly app: number | null; readonly tenant: number | null },
    nowMs: number,
  ): Promise<void> {
    const day = new Date(nowMs).toISOString().slice(0, 10)
    const left = Math.max(
      1,
      Math.ceil((Date.parse(`${day}T00:00:00Z`) + 86_400_000 - nowMs) / 1000),
    )
    const window = { perSeconds: left }
    const tenantKey =
      caps.tenant !== null && tenant !== undefined ? `${channel}:day:${day}:${tenant}` : undefined
    if (tenantKey !== undefined && caps.tenant !== null)
      await this.#count(
        tenantKey,
        { ...window, max: caps.tenant },
        channel,
        'tenant_daily_limit',
        false,
      )
    if (caps.app === null) return
    try {
      await this.#count(
        `${channel}:day:${day}`,
        { ...window, max: caps.app },
        channel,
        'daily_limit',
        false,
      )
    } catch (error) {
      if (tenantKey !== undefined)
        await this.#store()
          .increment(`${RATE_KEY_PREFIX}${tenantKey}`, -1, window.perSeconds)
          .catch(() => undefined)
      throw error
    }
  }

  async #count(
    key: string,
    limit: RateLimit,
    channel: string,
    reason: string,
    retryable: boolean,
  ): Promise<void> {
    const full = `${RATE_KEY_PREFIX}${key}`
    const store = this.#store()
    const count = await store.increment(full, 1, limit.perSeconds)
    if (count > limit.max) {
      const ttl = await store.ttl(full)
      throw new ChannelDeliveryError('notification_channels_rate_limited', channel, {
        retryable,
        reason,
        retryAfterSeconds: Math.max(1, Math.ceil(ttl ?? limit.perSeconds)),
      })
    }
  }
}
