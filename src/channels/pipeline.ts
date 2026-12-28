/**
 * The steps every channel of this package takes, in this order (RFC-0038 §4.1):
 *
 * 1. **Preferences:** the user turned this channel off for this type → `skipped`
 *    (`opted_out`). Checked first, so an opted-out user's route is never even read.
 * 2. **Quiet hours:** deferred to the end of the window on the queue (`deferred_quiet_hours`) when
 *    the connection keeps delayed jobs, else skipped (`quiet_hours`), as with `quietHours: 'skip'`.
 * 3. **Route:** the notifiable's address for the channel; none → `skipped` (`no_route`).
 * 4. **Message:** `to<Channel>()`, checked against the channel's limits (`notification_channels_invalid_message`).
 * 5. **Already sent?** A redelivery of a delivery that already succeeded is skipped
 *    (`already_sent`, src/sent.ts).
 * 6. **Rate limit:** per channel and tenant (and the channel's own limits in `deliver`). Over the
 *    channel limit, a queued delivery of a keyed notifiable is put back on the queue until the
 *    window opens (`deferred_rate_limited`, a few times at most); anything else fails with
 *    `notification_channels_rate_limited` (final on framework 0.5.8, whose job has one try).
 *    Recipient and daily limits fail permanently.
 * 7. **Send:** through the transport (SSRF guard, no redirects, deadline, retries).
 *
 * A failure throws a {@link ChannelDeliveryError}: the framework records it, and a queue worker
 * retries the job when `retryable` is true. Logged: channel, type, notification id, outcome and a
 * reason code. Never the route, the message or the provider's answer.
 *
 * @module
 */
import {
  type AnyNotification,
  type ChannelDelivery,
  type ChannelResult,
  channelMessage,
  type Notifiable,
  type NotificationChannel,
} from '@strutvane/framework'
import type { Logger } from '@strutvane/framework/contracts'
import { ChannelDeliveryError, errorCode } from '../errors.ts'
import type { Transport } from '../http/transport.ts'
import { LOG_MODULE, type PackageChannel } from '../names.ts'
import { type Deferral, isQueuedClass } from '../preferences/deferral.ts'
import type { PreferenceGate } from '../preferences/gate.ts'
import type { PreferenceStore } from '../preferences/store.ts'
import type { ChannelRateLimiter } from '../rate-limit.ts'
import { routeOf } from '../routes.ts'
import type { SentLedger } from '../sent.ts'
import type { NcSettings, RateLimit } from '../settings.ts'
import type { SmsProvider } from '../sms/provider.ts'

/**
 * What every channel shares.
 *
 * @example
 * const deps: ChannelDeps = { settings, transport, limiter, gate, deferral, store, sms, logger, now, environment }
 */
export interface ChannelDeps {
  readonly settings: NcSettings
  readonly transport: Transport
  readonly limiter: ChannelRateLimiter
  readonly gate: PreferenceGate
  readonly deferral: Deferral
  readonly store: PreferenceStore
  /** The SMS provider, resolved on first use (`SMS_DRIVER` or a binding of `SmsProviderToken`). */
  readonly sms: () => SmsProvider
  readonly ledger: SentLedger
  readonly logger: Logger
  readonly now: () => number
  readonly environment: string
  /** `APP_URL` (push click URLs must stay on its origin unless allowed). */
  readonly appUrl: string | undefined
}

/**
 * One channel's own steps.
 *
 * @example
 * const spec: ChannelSpec<URL, Readonly<Record<string, unknown>>> = { name: 'slack', rateLimit, route, message, deliver }
 */
export interface ChannelSpec<TRoute, TMessage> {
  readonly name: PackageChannel
  readonly rateLimit: RateLimit
  /** Check the raw route (throw `notification_channels_invalid_route`); `undefined` raw means "none". */
  route(
    raw: unknown,
    notifiable: Notifiable,
    delivery: ChannelDelivery,
  ): Promise<TRoute | undefined>
  /** Check the raw message (throw `notification_channels_invalid_message`). */
  message(raw: unknown): TMessage
  /**
   * The route as text for the sent-pair record; omitted when the channel records per target
   * itself (web push, one record per browser).
   */
  routeKey?(route: TRoute): string
  deliver(route: TRoute, message: TMessage, delivery: ChannelDelivery): Promise<ChannelResult>
}

/**
 * A `notification_channels_invalid_message` error listing the problems (they name parts and limits, never content).
 *
 * @example
 * throw invalidMessage('slack', ['A header may have at most 150 characters.'])
 */
export function invalidMessage(channel: string, problems: readonly string[]): ChannelDeliveryError {
  return new ChannelDeliveryError('notification_channels_invalid_message', channel, {
    retryable: false,
    reason: 'invalid_message',
    message: `The ${channel} message can't be sent: ${problems.slice(0, 5).join(' ')}`,
  })
}

/**
 * Build a framework channel from a spec and the shared steps.
 *
 * @example
 * registry.extend('slack', () => packageChannel(slackSpec(deps), deps))
 */
export function packageChannel<TRoute, TMessage>(
  spec: ChannelSpec<TRoute, TMessage>,
  deps: ChannelDeps,
): NotificationChannel {
  const log = (
    delivery: ChannelDelivery,
    level: 'info' | 'warn',
    outcome: string,
    extra: Readonly<Record<string, string | number | boolean>> = {},
  ): void => {
    deps.logger[level]('notification channel delivery', {
      module: LOG_MODULE,
      channel: spec.name,
      type: delivery.type,
      id: delivery.id,
      outcome,
      ...extra,
    })
  }
  /**
   * Over one of this package's rate limits: put a queued delivery of a keyed notifiable back on
   * the queue until the window opens (plus jitter). `false` when that isn't possible or the error
   * is something else (including a provider's own 429, which the transport already handled).
   */
  const laterOnLimit = async (
    error: unknown,
    notification: AnyNotification,
    delivery: ChannelDelivery,
  ): Promise<boolean> => {
    if (
      !(error instanceof ChannelDeliveryError) ||
      error.code !== 'notification_channels_rate_limited' ||
      // Only the channel's own window: recipient and daily limits stop abuse, so their refusals
      // are dropped, never queued to go out later.
      error.reason !== 'channel_limit' ||
      error.retryAfterSeconds === undefined ||
      !isQueuedClass(notification)
    )
      return false
    return deps.deferral.defer(
      notification,
      delivery,
      spec.name,
      deps.now() + error.retryAfterSeconds * 1000,
    )
  }
  return {
    name: spec.name,
    async send(
      notifiable: Notifiable,
      notification: AnyNotification,
      delivery: ChannelDelivery,
    ): Promise<ChannelResult> {
      try {
        const decision = await deps.gate.decide({
          notifiable: delivery.notifiable,
          tenantId: delivery.tenantId,
          type: delivery.type,
          channel: spec.name,
        })
        if (!decision.send) {
          if (decision.reason === 'opted_out') {
            log(delivery, 'info', 'skipped', { reason: 'opted_out' })
            return { status: 'skipped', reason: 'opted_out' }
          }
          if (decision.reason === 'no_tenant') {
            // A warning: an app sending outside its tenants needs to know why nothing arrived.
            log(delivery, 'warn', 'skipped', { reason: 'no_tenant' })
            return { status: 'skipped', reason: 'no_tenant' }
          }
          const deferred =
            deps.settings.preferences.quietHours === 'defer' &&
            (await deps.deferral.defer(notification, delivery, spec.name, decision.until))
          const reason = deferred ? 'deferred_quiet_hours' : 'quiet_hours'
          log(delivery, 'info', 'skipped', { reason })
          return { status: 'skipped', reason }
        }
        const route = await spec.route(
          routeOf(notifiable, spec.name, notification),
          notifiable,
          delivery,
        )
        if (route === undefined) {
          log(delivery, 'info', 'skipped', { reason: 'no_route' })
          return { status: 'skipped', reason: 'no_route' }
        }
        const message = spec.message(
          await channelMessage(notification, spec.name, notifiable, delivery.context),
        )
        const routeKey = spec.routeKey?.(route)
        if (routeKey !== undefined && (await deps.ledger.seen(delivery.id, spec.name, routeKey))) {
          log(delivery, 'info', 'skipped', { reason: 'already_sent' })
          return { status: 'skipped', reason: 'already_sent' }
        }
        let result: ChannelResult
        try {
          await deps.limiter.hit(spec.name, delivery.tenantId, spec.rateLimit)
          result = await spec.deliver(route, message, delivery)
        } catch (error) {
          if (!(await laterOnLimit(error, notification, delivery))) throw error
          log(delivery, 'info', 'skipped', { reason: 'deferred_rate_limited' })
          return { status: 'skipped', reason: 'deferred_rate_limited' }
        }
        if (result.status === 'sent' && routeKey !== undefined)
          await deps.ledger.record(delivery.id, spec.name, routeKey)
        log(
          delivery,
          'info',
          result.status,
          result.status === 'skipped' ? { reason: result.reason } : {},
        )
        return result
      } catch (error) {
        log(delivery, 'warn', 'failed', {
          code: errorCode(error),
          ...(error instanceof ChannelDeliveryError
            ? {
                retryable: error.retryable,
                ...(error.reason === undefined ? {} : { reason: error.reason }),
              }
            : {}),
        })
        throw error
      }
    },
  }
}
