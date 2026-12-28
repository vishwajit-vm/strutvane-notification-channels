/**
 * {@link SlackMessage}: what `toSlack()` returns, rendered to an incoming-webhook body
 * (`{ text, blocks }`, Block Kit).
 *
 * **Escaping.** Every text you pass is plain text. `&`, `<` and `>` are escaped as Slack asks
 * ("Escaping text", docs.slack.dev, read 2026-12-28), so a value such as a customer's name can't
 * become a link (`<https://evil|Click>`) or a mention that pings a whole channel (`<!channel>`).
 * Every mrkdwn object also sets `verbatim: true`, so Slack doesn't turn bare URLs, channel names or
 * `@here` in the text into links or mentions on its own (Slack's text-object docs: with
 * `verbatim: false` "certain mentions will be automatically parsed"; exactly which ones is
 * *(unverified)*). Slack's `*bold*` and `_italic_` marks still work: they can't link or mention.
 *
 * **Limits** (Slack's, unverified where noted; we refuse rather than let Slack drop the message):
 * header 150 characters, section text 3,000, at most 10 fields of 2,000 each, a button label 75,
 * a button URL 3,000 (https), context 2,000, at most 50 blocks *(unverified)*, the fallback text
 * 3,000. Lengths count code points of the escaped text (what Slack receives), so `&` counts as 5.
 *
 * @module
 */
import { isSafeLink } from '../hosts.ts'
import { codePoints, hasControl } from '../text.ts'

/** Slack's limits as this package enforces them. */
export const SLACK_LIMITS: Readonly<
  Record<
    | 'text'
    | 'header'
    | 'section'
    | 'fields'
    | 'field'
    | 'buttonLabel'
    | 'buttonUrl'
    | 'context'
    | 'blocks',
    number
  >
> = Object.freeze({
  text: 3000,
  header: 150,
  section: 3000,
  fields: 10,
  field: 2000,
  buttonLabel: 75,
  buttonUrl: 3000,
  context: 2000,
  blocks: 50,
})

/**
 * Escape text for Slack: `&`, `<`, `>` (Slack's three control characters).
 *
 * @example
 * escapeSlack('<!channel> & you') // '&lt;!channel&gt; &amp; you'
 */
export function escapeSlack(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

type Block =
  | { readonly kind: 'header'; readonly text: string }
  | { readonly kind: 'section'; readonly text: string }
  | { readonly kind: 'mrkdwn'; readonly text: string }
  | { readonly kind: 'fields'; readonly fields: readonly string[] }
  | { readonly kind: 'divider' }
  | { readonly kind: 'context'; readonly text: string }
  | { readonly kind: 'button'; readonly label: string; readonly url: string }

/**
 * A Slack message. `text` is required (Slack shows it in notifications and to screen readers);
 * the blocks are optional.
 *
 * @example
 * toSlack() {
 *   return new SlackMessage('Invoice 42 was paid')
 *     .header('Invoice paid')
 *     .section('*Acme Ltd* paid invoice 42.')
 *     .fields(['Amount: €120', 'Method: card'])
 *     .button('Open invoice', 'https://app.example.com/invoices/42')
 * }
 */
export class SlackMessage {
  readonly #text: string
  readonly #blocks: Block[] = []

  constructor(text: string) {
    this.#text = text
  }

  /** A large plain-text heading. */
  header(text: string): this {
    this.#blocks.push({ kind: 'header', text })
    return this
  }

  /** A paragraph (`*bold*`, `_italic_` allowed; links and mentions are escaped). */
  section(text: string): this {
    this.#blocks.push({ kind: 'section', text })
    return this
  }

  /**
   * A paragraph of **trusted** mrkdwn, sent as written: links (`<https://…|label>`) and mentions
   * work. Never pass text a user or customer wrote: it could ping `<!channel>` or add a link.
   * Length and control characters are still checked.
   */
  mrkdwn(trusted: string): this {
    this.#blocks.push({ kind: 'mrkdwn', text: trusted })
    return this
  }

  /** Up to 10 short label/value lines shown in two columns. */
  fields(fields: readonly string[]): this {
    this.#blocks.push({ kind: 'fields', fields: [...fields] })
    return this
  }

  /** A horizontal rule. */
  divider(): this {
    this.#blocks.push({ kind: 'divider' })
    return this
  }

  /** Small grey text. */
  context(text: string): this {
    this.#blocks.push({ kind: 'context', text })
    return this
  }

  /** A link button (`https:` only). */
  button(label: string, url: string): this {
    this.#blocks.push({ kind: 'button', label, url })
    return this
  }

  /**
   * The webhook body, or the reasons it can't be sent (each names the part and its limit).
   *
   * @example
   * const result = message.render('production')
   * if (!result.ok) throw new Error(result.problems.join(' '))
   */
  render(
    environment: string,
  ):
    | { readonly ok: true; readonly body: Readonly<Record<string, unknown>> }
    | { readonly ok: false; readonly problems: readonly string[] } {
    const problems: string[] = []
    const check = (value: unknown, what: string, max: number, multiline = true): string => {
      if (typeof value !== 'string' || value.length === 0) {
        problems.push(`${what} must be non-empty text.`)
        return ''
      }
      const escaped = escapeSlack(value)
      if (codePoints(escaped) > max)
        problems.push(
          `${what} may have at most ${max} characters (& < > count as 4 to 5 once escaped).`,
        )
      if (hasControl(value, multiline)) problems.push(`${what} contains control characters.`)
      return escaped
    }
    const raw = (value: string, what: string, max: number): string => {
      if (value.length === 0) problems.push(`${what} must be non-empty text.`)
      if (codePoints(value) > max) problems.push(`${what} may have at most ${max} characters.`)
      if (hasControl(value, true)) problems.push(`${what} contains control characters.`)
      return value
    }
    const text = check(this.#text, 'The text', SLACK_LIMITS.text)
    const blocks: Readonly<Record<string, unknown>>[] = []
    const buttons: Readonly<Record<string, unknown>>[] = []
    for (const block of this.#blocks) {
      switch (block.kind) {
        case 'header':
          blocks.push({
            type: 'header',
            text: {
              type: 'plain_text',
              text: check(block.text, 'A header', SLACK_LIMITS.header, false),
              emoji: true,
            },
          })
          break
        case 'section':
          blocks.push({
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: check(block.text, 'A section', SLACK_LIMITS.section),
              verbatim: true,
            },
          })
          break
        case 'mrkdwn':
          blocks.push({
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: raw(block.text, 'A trusted mrkdwn section', SLACK_LIMITS.section),
              verbatim: true,
            },
          })
          break
        case 'fields':
          if (block.fields.length === 0 || block.fields.length > SLACK_LIMITS.fields)
            problems.push(`Fields must list 1 to ${SLACK_LIMITS.fields} items.`)
          blocks.push({
            type: 'section',
            fields: block.fields.slice(0, SLACK_LIMITS.fields).map((field) => ({
              type: 'mrkdwn',
              text: check(field, 'A field', SLACK_LIMITS.field),
              verbatim: true,
            })),
          })
          break
        case 'divider':
          blocks.push({ type: 'divider' })
          break
        case 'context':
          blocks.push({
            type: 'context',
            elements: [
              {
                type: 'mrkdwn',
                text: check(block.text, 'A context line', SLACK_LIMITS.context),
                verbatim: true,
              },
            ],
          })
          break
        case 'button':
          if (!isSafeLink(block.url, environment) || block.url.length > SLACK_LIMITS.buttonUrl)
            problems.push('A button URL must be an https address of at most 3000 characters.')
          buttons.push({
            type: 'button',
            text: {
              type: 'plain_text',
              text: check(block.label, 'A button label', SLACK_LIMITS.buttonLabel, false),
            },
            url: block.url,
          })
          break
      }
    }
    // Buttons are collected into one actions block at the end (Slack allows 25 per block).
    if (buttons.length > 25) problems.push('A Slack message may have at most 25 buttons.')
    if (buttons.length > 0) blocks.push({ type: 'actions', elements: buttons.slice(0, 25) })
    if (blocks.length > SLACK_LIMITS.blocks)
      problems.push(
        `A Slack message may have at most ${SLACK_LIMITS.blocks} blocks (the buttons count as one).`,
      )
    if (problems.length > 0) return { ok: false, problems }
    return { ok: true, body: blocks.length === 0 ? { text } : { text, blocks } }
  }
}
