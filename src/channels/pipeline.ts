/**
 * The steps every channel of this package takes, in this order (RFC-0038 §4.1):
 *
 * 1. **Preferences:** the user turned this channel off for this type → `skipped`
 *    (`preference_off`). Checked first, so an opted-out user's route is never even read.
 * 2. **Quiet hours:** deferred to the end of the window on the queue (`quiet_hours_deferred`), or
 *    skipped (`quiet_hours`) when there is no queue or the config says `skip`.
 * 3. **Route:** the notifiable's address for the channel; none → `skipped` (`no_route`).
 * 4. **Message:** `to<Channel>()`, checked against the channel's limits (`nc_invalid_message`).
 * 5. **Rate limit:** per channel and tenant (`nc_rate_limited`, retryable).
 * 6. **Send:** through the transport (SSRF guard, no redirects, deadline, retries).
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
import type { Deferral } from '../preferences/deferral.ts'
import type { PreferenceGate } from '../preferences/gate.ts'
import type { PreferenceStore } from '../preferences/store.ts'
import type { ChannelRateLimiter } from '../rate-limit.ts'
import { routeOf } from '../routes.ts'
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
  readonly logger: Logger
  readonly now: () => number
  readonly environment: string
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
  /** Check the raw route (throw `nc_invalid_route`); `undefined` raw means "none". */
  route(
    raw: unknown,
    notifiable: Notifiable,
    delivery: ChannelDelivery,
  ): Promise<TRoute | undefined>
  /** Check the raw message (throw `nc_invalid_message`). */
  message(raw: unknown): TMessage
  deliver(route: TRoute, message: TMessage, delivery: ChannelDelivery): Promise<ChannelResult>
}

/**
 * A `nc_invalid_message` error listing the problems (they name parts and limits, never content).
 *
 * @example
 * throw invalidMessage('slack', ['A header may have at most 150 characters.'])
 */
export function invalidMessage(channel: string, problems: readonly string[]): ChannelDeliveryError {
  return new ChannelDeliveryError('nc_invalid_message', channel, {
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
          if (decision.reason === 'preference_off') {
            log(delivery, 'info', 'skipped', { reason: 'preference_off' })
            return { status: 'skipped', reason: 'preference_off' }
          }
          if (decision.reason === 'no_tenant') {
            // A warning: an app sending outside its tenants needs to know why nothing arrived.
            log(delivery, 'warn', 'skipped', { reason: 'no_tenant' })
            return { status: 'skipped', reason: 'no_tenant' }
          }
          const deferred =
            deps.settings.preferences.quietHours === 'defer' &&
            (await deps.deferral.defer(notification, delivery, spec.name, decision.until))
          const reason = deferred ? 'quiet_hours_deferred' : 'quiet_hours'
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
        await deps.limiter.hit(spec.name, delivery.tenantId, spec.rateLimit)
        const result = await spec.deliver(route, message, delivery)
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
