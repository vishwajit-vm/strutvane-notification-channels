/**
 * {@link TeamsMessage}: what `toTeams()` returns, rendered to the body a Microsoft Teams
 * **Workflows** webhook accepts: an Adaptive Card (version 1.4) in a message envelope
 * (`{ type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive',
 * content }] }`). Office 365 connectors were retired in 2026; Workflows webhooks replace them
 * (Microsoft Learn, "Create incoming webhooks with Workflows", updated 2026-10-28).
 *
 * **Escaping.** Adaptive Card text blocks render a Markdown subset, so a value such as a
 * customer's name could become a link (`[Click](https://evil)`). Every text you pass is plain
 * text: the Markdown characters are backslash-escaped (CommonMark escapes; that Teams honours
 * every one of them is *(unverified)*, so links are also broken by escaping `[`, `]`, `(` and `)`).
 * Whether Teams turns a bare URL in a text block into a link on its own is *(unverified)*; treat
 * text from your users as something a reader may click.
 *
 * **Limits:** the whole body at most 28,000 bytes (Microsoft's 28 KB message limit), a title 200
 * characters, text 4,000, at most 20 facts (title 100, value 1,000), at most 5 actions (label 60,
 * an https URL).
 *
 * @module
 */
import { isSafeLink } from '../hosts.ts'
import { codePoints, hasControl, utf8Bytes } from '../text.ts'

/** The limits this package enforces for Teams. */
export const TEAMS_LIMITS: Readonly<
  Record<
    'bytes' | 'title' | 'text' | 'facts' | 'factTitle' | 'factValue' | 'actions' | 'actionLabel',
    number
  >
> = Object.freeze({
  bytes: 28_000,
  title: 200,
  text: 4000,
  facts: 20,
  factTitle: 100,
  factValue: 1000,
  actions: 5,
  actionLabel: 60,
})

/**
 * Escape Markdown so text shows as typed.
 *
 * @example
 * escapeTeamsMarkdown('[Click](https://evil)') // '\\[Click\\]\\(https://evil\\)'
 */
export function escapeTeamsMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|<>~]/g, (char) => `\\${char}`)
}

/**
 * A Teams message as an Adaptive Card.
 *
 * @example
 * toTeams() {
 *   return new TeamsMessage('Invoice paid')
 *     .text('Acme Ltd paid invoice 42.')
 *     .fact('Amount', '€120')
 *     .action('Open invoice', 'https://app.example.com/invoices/42')
 * }
 */
export class TeamsMessage {
  readonly #title: string
  readonly #texts: (readonly [text: string, trusted: boolean])[] = []
  readonly #facts: (readonly [string, string])[] = []
  readonly #actions: (readonly [string, string])[] = []

  constructor(title: string) {
    this.#title = title
  }

  /** A paragraph of plain text. */
  text(text: string): this {
    this.#texts.push([text, false])
    return this
  }

  /**
   * A paragraph of **trusted** Markdown, sent as written (links and emphasis work). Never pass
   * text a user or customer wrote: it could add a link. Length and control characters are still
   * checked.
   */
  markdown(trusted: string): this {
    this.#texts.push([trusted, true])
    return this
  }

  /** A label/value line in a fact set. */
  fact(title: string, value: string): this {
    this.#facts.push([title, value])
    return this
  }

  /** A button that opens an https URL. */
  action(label: string, url: string): this {
    this.#actions.push([label, url])
    return this
  }

  /**
   * The webhook body, or the reasons it can't be sent.
   *
   * @example
   * const result = message.render('production')
   */
  render(
    environment: string,
  ):
    | { readonly ok: true; readonly body: Readonly<Record<string, unknown>> }
    | { readonly ok: false; readonly problems: readonly string[] } {
    const problems: string[] = []
    const plain = (value: unknown, what: string, max: number, multiline = true): string => {
      if (typeof value !== 'string' || value.length === 0) {
        problems.push(`${what} must be non-empty text.`)
        return ''
      }
      if (codePoints(value) > max) problems.push(`${what} may have at most ${max} characters.`)
      if (hasControl(value, multiline)) problems.push(`${what} contains control characters.`)
      return value
    }
    const check = (value: unknown, what: string, max: number, multiline = true): string =>
      escapeTeamsMarkdown(plain(value, what, max, multiline))
    const body: Readonly<Record<string, unknown>>[] = [
      {
        type: 'TextBlock',
        text: check(this.#title, 'The title', TEAMS_LIMITS.title, false),
        weight: 'Bolder',
        size: 'Medium',
        wrap: true,
      },
    ]
    for (const [text, trusted] of this.#texts)
      body.push({
        type: 'TextBlock',
        text: trusted
          ? plain(text, 'A trusted Markdown text', TEAMS_LIMITS.text)
          : check(text, 'A text', TEAMS_LIMITS.text),
        wrap: true,
      })
    if (this.#facts.length > TEAMS_LIMITS.facts)
      problems.push(`A Teams message may have at most ${TEAMS_LIMITS.facts} facts.`)
    if (this.#facts.length > 0)
      body.push({
        type: 'FactSet',
        facts: this.#facts.map(([title, value]) => ({
          title: check(title, 'A fact title', TEAMS_LIMITS.factTitle, false),
          value: check(value, 'A fact value', TEAMS_LIMITS.factValue),
        })),
      })
    if (this.#actions.length > TEAMS_LIMITS.actions)
      problems.push(`A Teams message may have at most ${TEAMS_LIMITS.actions} actions.`)
    const actions = this.#actions.map(([label, url]) => {
      if (!isSafeLink(url, environment)) problems.push('An action URL must be an https address.')
      return {
        type: 'Action.OpenUrl',
        // Button titles are not Markdown: kept as typed, only checked.
        title: plain(label, 'An action label', TEAMS_LIMITS.actionLabel, false),
        url,
      }
    })
    const card = {
      type: 'AdaptiveCard',
      $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
      version: '1.4',
      body,
      ...(actions.length === 0 ? {} : { actions }),
    }
    const envelope = {
      type: 'message',
      attachments: [
        { contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null, content: card },
      ],
    }
    if (problems.length === 0 && utf8Bytes(JSON.stringify(envelope)) > TEAMS_LIMITS.bytes)
      problems.push(`A Teams message may be at most ${TEAMS_LIMITS.bytes} bytes as JSON.`)
    if (problems.length > 0) return { ok: false, problems }
    return { ok: true, body: envelope }
  }
}
