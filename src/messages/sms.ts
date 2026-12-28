/**
 * {@link SmsMessage}: what `toSms()` returns (a plain string works too).
 *
 * At most 1,600 characters, Twilio's limit for one message body (Twilio Messages API reference,
 * read 2026-12-28); a longer text is refused, never cut, because a cut text can change meaning
 * ("Your code is 12" of "123456"). Control characters other than line feeds are refused.
 *
 * @module
 */
import { codePoints, hasControl } from '../text.ts'

/** The longest SMS body, in characters. */
export const MAX_SMS_LENGTH = 1600

/**
 * A text message.
 *
 * @example
 * toSms() {
 *   return new SmsMessage('Your sign-in code is 123456. It expires in 10 minutes.')
 * }
 */
export class SmsMessage {
  readonly #content: string
  #from: string | undefined

  constructor(content: string) {
    this.#content = content
  }

  /** Send from this number or sender id instead of `SMS_FROM` (it must be one of your senders). */
  from(sender: string): this {
    this.#from = sender
    return this
  }

  /** The text. */
  get content(): string {
    return this.#content
  }

  /** The sender override, if any. */
  get sender(): string | undefined {
    return this.#from
  }

  /**
   * The text checked, or the reasons it can't be sent.
   *
   * @example
   * new SmsMessage('Hi').check() // { ok: true, content: 'Hi', from: undefined }
   */
  check():
    | { readonly ok: true; readonly content: string; readonly from: string | undefined }
    | { readonly ok: false; readonly problems: readonly string[] } {
    const problems: string[] = []
    const text = this.#content
    if (typeof text !== 'string' || text.trim() === '') problems.push('The text must not be empty.')
    else {
      if (codePoints(text) > MAX_SMS_LENGTH)
        problems.push(`An SMS may have at most ${MAX_SMS_LENGTH} characters.`)
      if (hasControl(text.replaceAll('\t', ' ')))
        problems.push('The text contains control characters.')
    }
    const from = this.#from
    if (
      from !== undefined &&
      !/^(?:\+[1-9][0-9]{7,14}|(?=.*[A-Za-z])[A-Za-z0-9 ]{1,11})$/.test(from)
    )
      problems.push(
        'from must be an E.164 number or an alphanumeric sender id of up to 11 characters.',
      )
    return problems.length > 0 ? { ok: false, problems } : { ok: true, content: text, from }
  }
}

/**
 * An `SmsMessage` from what `toSms()` returned: the message itself, or a string.
 *
 * @example
 * asSmsMessage('Hi') // SmsMessage
 */
export function asSmsMessage(value: unknown): SmsMessage | undefined {
  if (value instanceof SmsMessage) return value
  if (typeof value === 'string') return new SmsMessage(value)
  return undefined
}
