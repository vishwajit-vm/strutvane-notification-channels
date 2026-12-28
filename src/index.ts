/**
 * `@strutvane/notification-channels`: Slack, Microsoft Teams, SMS and web push channels for the
 * framework's notifications, and a preference centre (per type and channel, quiet hours).
 *
 * @example
 * import { SlackMessage, SmsMessage } from '@strutvane/notification-channels'
 *
 * class InvoicePaid extends Notification<{ number: string }> {
 *   static override readonly type = 'invoice-paid'
 *   via() { return ['mail', 'slack', 'sms'] }
 *   toSlack() { return new SlackMessage(`Invoice ${this.data.number} was paid`) }
 *   toSms() { return new SmsMessage(`Invoice ${this.data.number} was paid.`) }
 * }
 *
 * @module
 */
export { ChannelTestNotification } from './commands.ts'
export {
  ChannelDeliveryError,
  isDeliveryError,
  isNcError,
  NcError,
  type NotificationChannelsErrorCode,
  PROBLEMS,
} from './errors.ts'
export { checkOutboundUrl, hostAllowed, isSafeLink } from './hosts.ts'
export type { DnsResolver, Fetcher, TransportResponse } from './http/transport.ts'
export { escapeSlack, SLACK_LIMITS, SlackMessage } from './messages/slack.ts'
export { asSmsMessage, MAX_SMS_LENGTH, SmsMessage } from './messages/sms.ts'
export { escapeTeamsMarkdown, TEAMS_LIMITS, TeamsMessage } from './messages/teams.ts'
export {
  type PushData,
  type PushUrgency,
  URGENCIES,
  WebPushMessage,
} from './messages/web-push.ts'
export { MESSAGES_EN } from './messages.ts'
export {
  BUILT_IN_CHANNELS,
  DEFAULT_PATH,
  PACKAGE_CHANNELS,
  type PackageChannel,
  PREFERENCES_TABLE,
  PUSH_TABLE,
  QUIET_HOURS_TABLE,
} from './names.ts'
export type { GateDecision, GateQuestion, PreferenceGate } from './preferences/gate.ts'
export { isTimeZone, type QuietHours, quietUntil } from './preferences/quiet-hours.ts'
export { allows, type PreferenceChoice } from './preferences/resolve.ts'
export { respectsPreferences } from './preferences/respects.ts'
export type {
  PreferenceStore,
  StoredPreference,
  Subject,
  SubscriptionView,
} from './preferences/store.ts'
export { generateVapidKeys } from './push/keys.ts'
export { maskPhone } from './redact.ts'
export { phoneRoute } from './routes.ts'
export type { NcSettings, RateLimit, TypeSettings } from './settings.ts'
export { type LoggedSms, LogSmsProvider } from './sms/log-provider.ts'
export type { OutgoingSms, SmsProvider, SmsSendContext } from './sms/provider.ts'
export {
  NcFetcherToken,
  NcSettingsToken,
  PreferenceGateToken,
  PreferenceStoreToken,
  SmsProviderToken,
} from './tokens.ts'
