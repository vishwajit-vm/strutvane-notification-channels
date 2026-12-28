/**
 * The SMS provider seam: the `sms` channel hands a checked message to an {@link SmsProvider}.
 * This package ships two: `log` (development: nothing leaves the machine) and `twilio`. Another
 * provider is one class: bind it to `SmsProviderToken` in a provider's `register()` and set
 * `SMS_DRIVER` to its name.
 *
 * @module
 */

/**
 * One text to send, already checked: `to` is E.164, `content` within limits.
 *
 * @example
 * const sms: OutgoingSms = { to: '+15551234567', content: 'Hi', from: undefined }
 */
export interface OutgoingSms {
  readonly to: string
  readonly content: string
  /** The sender: the message's own, else `SMS_FROM`; `undefined` lets the provider choose. */
  readonly from: string | undefined
}

/**
 * What a provider knows about the send besides the text.
 *
 * @example
 * const context: SmsSendContext = { notificationId: '0193…', tenantId: undefined }
 */
export interface SmsSendContext {
  /** The notification id (stable across retries): an idempotency key if the provider has one. */
  readonly notificationId: string
  readonly tenantId: string | undefined
}

/**
 * Sends a text. Resolve when the provider accepted it; throw a `ChannelDeliveryError` when it
 * didn't (`retryable: true` only when trying again later can help). Never log the number in full
 * or the text.
 *
 * @example
 * class MyProvider implements SmsProvider {
 *   readonly name = 'my-provider'
 *   async send(sms: OutgoingSms): Promise<void> { … }
 * }
 */
export interface SmsProvider {
  readonly name: string
  send(sms: OutgoingSms, context: SmsSendContext): Promise<void>
}
