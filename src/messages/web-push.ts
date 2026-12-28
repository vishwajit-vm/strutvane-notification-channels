/**
 * {@link WebPushMessage}: what `toWebPush()` returns, sent to every browser the user subscribed.
 *
 * The payload is JSON your service worker reads (`event.data.json()`): `{ title, body, icon,
 * badge, url, tag, data }`. It is encrypted for each browser (RFC 8291), so the push service can't
 * read it. At most 3,993 bytes as UTF-8 JSON, the most one encrypted record carries (RFC 8291 §4).
 *
 * `url` (where a click goes) must be an https URL or an app path (`/invoices/42`): your service
 * worker should still check it before `clients.openWindow`.
 *
 * Push options: `ttl` (how long the push service keeps it for an offline browser, default
 * `webPush.ttlSeconds`), `urgency` (`very-low`…`high`, RFC 8030 §5.3) and `topic` (a newer
 * message with the same topic replaces an undelivered one, RFC 8030 §5.4).
 *
 * @module
 */
import { isSafeLink } from '../hosts.ts'
import { MAX_PLAINTEXT } from '../push/crypto.ts'
import { codePoints, hasControl, utf8Bytes } from '../text.ts'

/** RFC 8030 urgencies. */
export const URGENCIES = ['very-low', 'low', 'normal', 'high'] as const

/**
 * A push urgency.
 *
 * @example
 * const urgency: PushUrgency = 'high'
 */
export type PushUrgency = (typeof URGENCIES)[number]

/** A JSON value the payload's `data` may carry. */
export type PushData =
  | string
  | number
  | boolean
  | null
  | readonly PushData[]
  | { readonly [key: string]: PushData }

/**
 * Where a push's click URL may point: app paths always; absolute URLs only on `appUrl`'s origin
 * unless `allowExternalUrls`.
 *
 * @example
 * const rules: PushLinkRules = { appUrl: 'https://app.example.com', allowExternalUrls: false }
 */
export interface PushLinkRules {
  readonly appUrl?: string | undefined
  readonly allowExternalUrls?: boolean
}

/**
 * A rendered push: the plaintext payload and its push options.
 *
 * @example
 * const rendered: RenderedPush = { payload: '{"title":"Hi"}', ttl: 60, urgency: 'normal', topic: undefined }
 */
export interface RenderedPush {
  readonly payload: string
  readonly ttl: number | undefined
  readonly urgency: PushUrgency
  readonly topic: string | undefined
}

/**
 * A browser push notification.
 *
 * @example
 * toWebPush() {
 *   return new WebPushMessage('Invoice paid')
 *     .body('Acme Ltd paid invoice 42.')
 *     .url('/invoices/42')
 *     .tag('invoice-42')
 * }
 */
export class WebPushMessage {
  readonly #title: string
  #body: string | undefined
  #icon: string | undefined
  #badge: string | undefined
  #url: string | undefined
  #tag: string | undefined
  #data: PushData | undefined
  #ttl: number | undefined
  #urgency: PushUrgency = 'normal'
  #topic: string | undefined

  constructor(title: string) {
    this.#title = title
  }

  /** The text under the title. */
  body(text: string): this {
    this.#body = text
    return this
  }

  /** An icon URL (https or an app path). */
  icon(url: string): this {
    this.#icon = url
    return this
  }

  /** A small monochrome badge URL (https or an app path). */
  badge(url: string): this {
    this.#badge = url
    return this
  }

  /** Where a click goes (https or an app path). */
  url(url: string): this {
    this.#url = url
    return this
  }

  /** A newer notification with the same tag replaces this one on screen. */
  tag(tag: string): this {
    this.#tag = tag
    return this
  }

  /** Extra JSON for your service worker. */
  data(data: PushData): this {
    this.#data = data
    return this
  }

  /** Seconds the push service keeps it for an offline browser (0–2,419,200). */
  ttl(seconds: number): this {
    this.#ttl = seconds
    return this
  }

  /** How urgently the push service delivers it (RFC 8030). */
  urgency(urgency: PushUrgency): this {
    this.#urgency = urgency
    return this
  }

  /** Replaces an undelivered push with the same topic (1–32 base64url characters). */
  topic(topic: string): this {
    this.#topic = topic
    return this
  }

  /**
   * The payload and options, or the reasons it can't be sent.
   *
   * @example
   * const result = message.render('production', { appUrl: 'https://app.example.com' })
   */
  render(
    environment: string,
    links: PushLinkRules = {},
  ):
    | ({ readonly ok: true } & RenderedPush)
    | { readonly ok: false; readonly problems: readonly string[] } {
    const problems: string[] = []
    const text = (value: unknown, what: string, max: number, multiline: boolean): void => {
      if (typeof value !== 'string' || value.length === 0)
        problems.push(`${what} must be non-empty text.`)
      else {
        if (codePoints(value) > max) problems.push(`${what} may have at most ${max} characters.`)
        if (hasControl(value, multiline)) problems.push(`${what} contains control characters.`)
      }
    }
    const link = (value: string | undefined, what: string): void => {
      if (value !== undefined && !isSafeLink(value, environment, true))
        problems.push(`${what} must be an https URL or an app path such as /invoices/42.`)
    }
    text(this.#title, 'The title', 200, false)
    if (this.#body !== undefined) text(this.#body, 'The body', 1000, true)
    if (this.#tag !== undefined) text(this.#tag, 'The tag', 100, false)
    link(this.#icon, 'The icon')
    link(this.#badge, 'The badge')
    link(this.#url, 'The url')
    // The click target: an app path or the app's own origin, so a notification can't send users
    // to a look-alike site, unless the app allows external links on purpose.
    if (
      this.#url !== undefined &&
      links.allowExternalUrls !== true &&
      !this.#url.startsWith('/') &&
      URL.canParse(this.#url) &&
      (links.appUrl === undefined ||
        !URL.canParse(links.appUrl) ||
        new URL(this.#url).origin !== new URL(links.appUrl).origin)
    )
      problems.push(
        'The url must be an app path or a URL on APP_URL (set webPush.allowExternalUrls to link elsewhere).',
      )
    if (
      this.#ttl !== undefined &&
      (!Number.isSafeInteger(this.#ttl) || this.#ttl < 0 || this.#ttl > 2_419_200)
    )
      problems.push('ttl must be a whole number of seconds from 0 to 2419200.')
    if (!(URGENCIES as readonly string[]).includes(this.#urgency))
      problems.push(`urgency must be one of ${URGENCIES.join(', ')}.`)
    if (this.#topic !== undefined && !/^[A-Za-z0-9_-]{1,32}$/.test(this.#topic))
      problems.push('topic must be 1 to 32 letters, digits, - or _.')
    let payload = ''
    try {
      payload = JSON.stringify({
        title: this.#title,
        ...(this.#body === undefined ? {} : { body: this.#body }),
        ...(this.#icon === undefined ? {} : { icon: this.#icon }),
        ...(this.#badge === undefined ? {} : { badge: this.#badge }),
        ...(this.#url === undefined ? {} : { url: this.#url }),
        ...(this.#tag === undefined ? {} : { tag: this.#tag }),
        ...(this.#data === undefined ? {} : { data: this.#data }),
      })
    } catch {
      problems.push('data must be plain JSON.')
    }
    if (utf8Bytes(payload) > MAX_PLAINTEXT)
      problems.push(`A push payload may be at most ${MAX_PLAINTEXT} bytes as JSON.`)
    if (problems.length > 0) return { ok: false, problems }
    return { ok: true, payload, ttl: this.#ttl, urgency: this.#urgency, topic: this.#topic }
  }
}
