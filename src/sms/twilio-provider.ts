/**
 * The `twilio` SMS driver: Twilio's Messages REST API with plain `fetch` through the transport,
 * no SDK (Twilio Messages API reference, read 2026-12-28):
 *
 * - `POST https://api.twilio.com/2010-04-01/Accounts/{AccountSid}/Messages.json`
 * - HTTP Basic auth: the account SID and auth token, or an API key SID and secret
 * - form-encoded `To`, `Body`, and `From` or `MessagingServiceSid`
 *
 * Any 2xx is accepted (Twilio answers 201 Created *(unverified)*). A 4xx is permanent: the reason
 * logged is Twilio's numeric error code (`21211`, invalid number), never its message, which can
 * quote the number. 401/403 mean bad credentials. A 429 or 5xx is retried by the transport.
 *
 * @module
 */
import { ChannelDeliveryError } from '../errors.ts'
import type { Transport } from '../http/transport.ts'
import type { TwilioSettings } from '../settings.ts'
import type { OutgoingSms, SmsProvider, SmsSendContext } from './provider.ts'

/** Twilio's API origin. */
export const TWILIO_ORIGIN = 'https://api.twilio.com'

/**
 * Sends through Twilio.
 *
 * @example
 * new TwilioSmsProvider(settings.sms.twilio, transport)
 */
export class TwilioSmsProvider implements SmsProvider {
  readonly name = 'twilio'
  readonly #settings: TwilioSettings
  readonly #transport: Transport
  readonly #origin: string
  readonly #retryAfterWrite: boolean

  /**
   * `origin` is for tests (a local receiver); production always uses {@link TWILIO_ORIGIN}.
   * `retryAfterWrite` is `sms.retryAfterWrite`: `false` (the default) never retries a timeout or a
   * dropped connection, after which Twilio may already have the text.
   */
  constructor(
    settings: TwilioSettings,
    transport: Transport,
    origin: string = TWILIO_ORIGIN,
    retryAfterWrite = false,
  ) {
    this.#settings = settings
    this.#transport = transport
    this.#origin = origin
    this.#retryAfterWrite = retryAfterWrite
  }

  async send(sms: OutgoingSms, _context: SmsSendContext): Promise<void> {
    const { accountSid, authToken, apiKey, apiSecret, messagingServiceSid } = this.#settings
    if (accountSid === undefined)
      throw new ChannelDeliveryError('notification_channels_invalid_config', 'sms', {
        retryable: false,
        reason: 'twilio_not_configured',
      })
    const user = apiKey ?? accountSid
    const password = apiKey === undefined ? authToken : apiSecret
    const form = new URLSearchParams({ To: sms.to, Body: sms.content })
    if (sms.from !== undefined) form.set('From', sms.from)
    else if (messagingServiceSid !== undefined) form.set('MessagingServiceSid', messagingServiceSid)
    const url = new URL(
      `/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`,
      this.#origin,
    )
    const response = await this.#transport.post({
      channel: 'sms',
      public: true,
      retryAmbiguous: this.#retryAfterWrite,
      url,
      headers: {
        authorization: `Basic ${Buffer.from(`${user}:${password ?? ''}`).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: form.toString(),
    })
    if (response.ok) return
    const answer = response.json()
    const code =
      typeof answer === 'object' && answer !== null && 'code' in answer
        ? (answer as { readonly code?: unknown }).code
        : undefined
    throw new ChannelDeliveryError('notification_channels_provider_rejected', 'sms', {
      retryable: false,
      status: response.status,
      reason:
        response.status === 401 || response.status === 403
          ? 'twilio_credentials'
          : typeof code === 'number' && Number.isSafeInteger(code)
            ? `twilio_${code}`
            : 'twilio_rejected',
    })
  }
}
