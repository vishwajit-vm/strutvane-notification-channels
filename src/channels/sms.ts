/**
 * The SMS channel: the notifiable's number (`routeNotificationForSms()`, E.164), the text from
 * `toSms()`, sent by the configured {@link SmsProvider}. Besides the channel limit, each number has
 * its own (`sms.perRecipient`, 5 an hour) across every tenant, counted under a keyed hash of the
 * number; `sms.allowedCountries` limits the calling codes texts may go to, and `sms.dailyMax` /
 * `sms.perTenantDailyMax` cap a day's texts (toll-fraud backstops).
 *
 * @module
 */
import { ChannelDeliveryError } from '../errors.ts'
import { asSmsMessage, type SmsMessage } from '../messages/sms.ts'
import { phoneRoute } from '../routes.ts'
import { type ChannelDeps, type ChannelSpec, invalidMessage } from './pipeline.ts'

interface CheckedSms {
  readonly content: string
  readonly from: string | undefined
}

/**
 * The SMS channel's steps.
 *
 * @example
 * packageChannel(smsSpec(deps), deps)
 */
export function smsSpec(deps: ChannelDeps): ChannelSpec<string, CheckedSms> {
  return {
    name: 'sms',
    rateLimit: deps.settings.sms.rateLimit,
    async route(raw) {
      if (raw === undefined) return undefined
      const phone = phoneRoute(raw)
      if (phone === undefined)
        throw new ChannelDeliveryError('notification_channels_invalid_route', 'sms', {
          retryable: false,
          reason: 'not_e164',
        })
      const countries = deps.settings.sms.allowedCountries
      if (countries.length > 0 && !countries.some((prefix) => phone.startsWith(prefix)))
        throw new ChannelDeliveryError('notification_channels_invalid_route', 'sms', {
          retryable: false,
          reason: 'country_not_allowed',
        })
      return phone
    },
    message(raw) {
      const message: SmsMessage | undefined = asSmsMessage(raw)
      if (message === undefined)
        throw invalidMessage('sms', ['toSms() must return an SmsMessage or a string.'])
      const checked = message.check()
      if (!checked.ok) throw invalidMessage('sms', checked.problems)
      return { content: checked.content, from: checked.from }
    },
    routeKey: (to) => to,
    async deliver(to, message, delivery) {
      await deps.limiter.hitRecipient('sms', to, deps.settings.sms.perRecipient)
      await deps.limiter.hitDaily(
        'sms',
        delivery.tenantId,
        { app: deps.settings.sms.dailyMax, tenant: deps.settings.sms.perTenantDailyMax },
        deps.now(),
      )
      await deps
        .sms()
        .send(
          { to, content: message.content, from: message.from ?? deps.settings.sms.from },
          { notificationId: delivery.id, tenantId: delivery.tenantId },
        )
      return { status: 'sent' }
    },
  }
}
