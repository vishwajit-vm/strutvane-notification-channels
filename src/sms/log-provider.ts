/**
 * The `log` SMS driver, for development: nothing is sent. Each text is logged as a masked number
 * and a length (never the text: codes and links in texts are secrets), and kept in a small
 * in-memory {@link LogSmsProvider.outbox} that tests and the `notification-channels:test` command
 * read.
 *
 * Refused in production unless `sms.allowLogInProduction` is true: an app that forgot to set
 * `SMS_DRIVER=twilio` must fail at boot, not silently drop every sign-in code.
 *
 * @module
 */
import type { Logger } from '@strutvane/framework/contracts'
import { LOG_MODULE } from '../names.ts'
import { maskPhone } from '../redact.ts'
import type { OutgoingSms, SmsProvider, SmsSendContext } from './provider.ts'

/** How many texts the outbox keeps (the newest). */
export const OUTBOX_SIZE = 50

/**
 * A text the log driver kept.
 *
 * @example
 * const kept: LoggedSms = { to: '+15551234567', content: 'Hi', from: undefined, notificationId: 'n1' }
 */
export interface LoggedSms extends OutgoingSms {
  readonly notificationId: string
}

/**
 * Logs instead of sending.
 *
 * @example
 * const provider = new LogSmsProvider(logger)
 * await provider.send({ to: '+15551234567', content: 'Hi', from: undefined }, { notificationId: 'n1', tenantId: undefined })
 * provider.outbox.at(-1)?.content // 'Hi'
 */
export class LogSmsProvider implements SmsProvider {
  readonly name = 'log'
  readonly #logger: Logger
  readonly #outbox: LoggedSms[] = []

  constructor(logger: Logger) {
    this.#logger = logger
  }

  /** The newest texts, oldest first (at most {@link OUTBOX_SIZE}). */
  get outbox(): readonly LoggedSms[] {
    return [...this.#outbox]
  }

  async send(sms: OutgoingSms, context: SmsSendContext): Promise<void> {
    this.#outbox.push({ ...sms, notificationId: context.notificationId })
    if (this.#outbox.length > OUTBOX_SIZE) this.#outbox.splice(0, this.#outbox.length - OUTBOX_SIZE)
    this.#logger.info('sms logged (not sent)', {
      module: LOG_MODULE,
      channel: 'sms',
      driver: 'log',
      to: maskPhone(sms.to),
      length: sms.content.length,
      id: context.notificationId,
    })
  }
}
