/**
 * Every request this package sends to Slack, Teams, Twilio or a push service goes through
 * {@link Transport}: the framework's `safeFetch` with this package's rules on top.
 *
 * - **SSRF:** `safeFetch` resolves the host once, refuses private, loopback, link-local and
 *   metadata addresses (unless the app lists a range in `http.allow`) and connects to the address
 *   it checked, so a DNS answer can't change between the check and the connection. Requests to
 *   providers that are always public (push services, Twilio) ignore `http.allow`: an
 *   attacker-supplied push endpoint must never reach an internal range the app trusts for webhooks.
 * - **No redirects:** `maxRedirects: 0`. A webhook that answers 3xx is refused
 *   (`notification_channels_redirect_refused`): following it would let a webhook owner point us anywhere.
 * - **Deadline and size:** `http.timeoutMs` (10 s) for the whole exchange; at most 64 KiB of the
 *   answer is read, since we only need a status and an error keyword.
 * - **Retries:** a 429, a 5xx, a timeout or a connection failure is tried again, up to
 *   `http.attempts` (3) in all, after 0.5 s and 2 s, or after `Retry-After` when it says 30 s or
 *   less. Anything else is answered at once.
 * - **One deadline for all attempts:** `http.timeoutMs` plus 10 s. A wait or an attempt that would
 *   end past it is not started, so a webhook owner who answers `429 Retry-After: 30` holds a
 *   worker for at most 20 s by default, not a minute and a half. The last failure throws a retryable
 *   {@link ChannelDeliveryError}, so a queue worker can try the whole job again later.
 *
 * Retrying a POST can deliver a message twice when the provider accepted it but its answer was
 * lost (a timeout). Slack and Teams webhooks have no idempotency key; we accept a rare duplicate
 * over a lost alert. Twilio and push services are the same (RFC-0038 §4.1).
 *
 * Logged per failed attempt: channel, origin, attempt, status or error code. Never the URL path,
 * the headers or the body.
 *
 * @module
 */

import { isIP } from 'node:net'
import { HttpClientError, safeFetch } from '@strutvane/framework'
import type { Logger } from '@strutvane/framework/contracts'
import { ChannelDeliveryError } from '../errors.ts'
import { LOG_MODULE } from '../names.ts'
import { originOf } from '../redact.ts'
import { dnsTimeout, isExtraRefused, resolveHost } from './resolver.ts'

/** The most of an answer read: a status and an error keyword is all a channel needs. */
export const MAX_RESPONSE_BYTES: number = 64 * 1024

/** The waits before the second and third attempts. */
export const BACKOFF_MS: readonly number[] = Object.freeze([500, 2000])

/** The longest `Retry-After` honoured in-process; a longer one fails the attempt (retryable). */
export const MAX_RETRY_AFTER_SECONDS = 30

/** Time for retries beyond `http.timeoutMs`: the deadline for all attempts together. */
export const RETRY_BUDGET_MS = 10_000

/** Below this much time left, another attempt is not worth starting. */
const MIN_ATTEMPT_MS = 100

/**
 * A DNS lookup: the addresses of a host name (tests inject one to aim a public name at a private
 * address).
 *
 * @example
 * const resolver: DnsResolver = async () => ['10.0.0.1']
 */
export type DnsResolver = (hostname: string) => Promise<readonly string[]>

/**
 * The answer a channel reads.
 *
 * @example
 * if (response.status === 410) await forgetSubscription()
 */
export interface TransportResponse {
  readonly status: number
  readonly ok: boolean
  readonly headers: Headers
  /** The body as text (at most {@link MAX_RESPONSE_BYTES}). */
  text(): string
  /** The body as JSON, or `undefined` when it isn't JSON. */
  json(): unknown
}

/**
 * The fetch function the transport uses: the framework's `safeFetch`, or a test double with the
 * same shape.
 *
 * @example
 * const fetcher: Fetcher = safeFetch
 */
export type Fetcher = typeof safeFetch

/**
 * How a {@link Transport} is built.
 *
 * @example
 * new Transport({ logger, timeoutMs: 10_000, attempts: 3, allow: [] })
 */
export interface TransportOptions {
  readonly logger: Logger
  readonly timeoutMs: number
  readonly attempts: number
  /** Ranges and hosts the SSRF guard lets through (`http.allow`). */
  readonly allow: readonly string[]
  readonly fetcher?: Fetcher
  readonly resolver?: DnsResolver
  /** Waits between attempts (tests pass an instant one). */
  readonly sleep?: (ms: number) => Promise<void>
  /** The clock for the deadline, in milliseconds (tests pass a fake one). */
  readonly now?: () => number
}

/**
 * One request.
 *
 * @example
 * const request: TransportRequest = { channel: 'slack', url, headers: { 'content-type': 'application/json' }, body: '{"text":"Hi"}' }
 */
export interface TransportRequest {
  readonly channel: string
  readonly url: URL
  readonly headers: Readonly<Record<string, string>>
  readonly body: string | Uint8Array
  /**
   * The destination is a provider that is always on the public internet (a push service,
   * Twilio): `http.allow` is not applied, so no internal range is ever reachable through it.
   */
  readonly public?: boolean
  /**
   * Retry a failure after which the provider may already have the request (a timeout, a dropped
   * connection, a 5xx)? Default `true`. SMS passes `false` (`sms.retryAfterWrite`): such a failure then
   * ends the send with a permanent `ambiguous` error instead of risking a second text.
   */
  readonly retryAmbiguous?: boolean
}

/** Failures after which the request may have been delivered. */
const AMBIGUOUS: ReadonlySet<string> = new Set(['timeout', 'connection_failed'])

const RETRYABLE_ERRORS: ReadonlySet<string> = new Set([
  'timeout',
  'connection_failed',
  'dns_failed',
])

/**
 * Sends a channel's request with the SSRF guard, the deadline and the retries described above.
 *
 * @example
 * const response = await transport.post({ channel: 'slack', url, headers, body })
 */
export class Transport {
  readonly #options: TransportOptions
  readonly #fetch: Fetcher
  readonly #sleep: (ms: number) => Promise<void>
  readonly #now: () => number

  constructor(options: TransportOptions) {
    this.#options = options
    this.#fetch = options.fetcher ?? safeFetch
    this.#sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    this.#now = options.now ?? (() => performance.now())
  }

  /**
   * POST the request. Returns the answer for any status that retrying can't change (2xx and 4xx
   * other than 429); the channel decides what it means. Throws otherwise.
   *
   * @throws ChannelDeliveryError `notification_channels_blocked_address`, `notification_channels_redirect_refused`, `notification_channels_invalid_route`
   * (permanent) or `notification_channels_rate_limited`, `notification_channels_provider_unavailable`, `notification_channels_timeout`, `notification_channels_network`
   * (retryable) after the last attempt
   * @example
   * await transport.post({ channel: 'teams', url, headers, body })
   */
  async post(request: TransportRequest): Promise<TransportResponse> {
    const attempts = Math.max(1, this.#options.attempts)
    const deadline = this.#now() + this.#options.timeoutMs + RETRY_BUDGET_MS
    for (let attempt = 1; ; attempt++) {
      const last = attempt >= attempts
      let failure: ChannelDeliveryError
      let waitMs = BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)] ?? 500
      const looked = await this.#addresses(
        request,
        Math.min(Math.floor(deadline - this.#now()), this.#options.timeoutMs),
      )
      if (looked.failure !== undefined) {
        failure = looked.failure
        this.#warn(request, attempt, { code: 'dns_failed' })
      } else
        try {
          const addresses = looked.addresses
          const response = await this.#fetch(request.url, {
            method: 'POST',
            headers: request.headers,
            body: request.body,
            timeoutMs: Math.max(
              MIN_ATTEMPT_MS,
              Math.min(this.#options.timeoutMs, Math.floor(deadline - this.#now())),
            ),
            maxBytes: MAX_RESPONSE_BYTES,
            maxRedirects: 0,
            allow: request.public === true ? [] : this.#options.allow,
            // One resolution per attempt: safeFetch checks these addresses and connects to the first.
            ...(addresses === undefined ? {} : { resolver: async () => [...addresses] }),
          })
          const status = response.status
          if (status !== 429 && status < 500) {
            if (status >= 300 && status < 400)
              throw new ChannelDeliveryError(
                'notification_channels_redirect_refused',
                request.channel,
                {
                  retryable: false,
                  status,
                },
              )
            return {
              status,
              ok: response.ok,
              headers: response.headers,
              text: () => response.text(),
              json: () => {
                try {
                  return response.json()
                } catch {
                  return undefined
                }
              },
            }
          }
          failure = new ChannelDeliveryError(
            status === 429
              ? 'notification_channels_rate_limited'
              : 'notification_channels_provider_unavailable',
            request.channel,
            { retryable: true, status },
          )
          // A 5xx may come after the provider accepted the request (a gateway timing out): without
          // retryAmbiguous it ends the send rather than risk a second message. A 429 was refused,
          // so it is always safe to try again.
          if (request.retryAmbiguous === false && status !== 429) {
            this.#warn(request, attempt, { status })
            throw new ChannelDeliveryError(failure.code, request.channel, {
              retryable: false,
              status,
              reason: 'ambiguous',
            })
          }
          const after = retryAfterSeconds(response.headers.get('retry-after'))
          if (after !== undefined) {
            // A provider asking for a long pause gets it from the queue, not from a held worker.
            if (after > MAX_RETRY_AFTER_SECONDS) {
              this.#warn(request, attempt, { status, retryAfter: after })
              throw failure
            }
            waitMs = after * 1000
          }
          this.#warn(request, attempt, { status })
        } catch (error) {
          if (error instanceof ChannelDeliveryError) throw error
          failure = fromClientError(error, request.channel)
          this.#warn(request, attempt, { code: failure.reason ?? failure.code })
          if (!failure.retryable) throw failure
          if (request.retryAmbiguous === false && AMBIGUOUS.has(failure.reason ?? ''))
            throw new ChannelDeliveryError(failure.code, request.channel, {
              retryable: false,
              reason: 'ambiguous',
              cause: error,
            })
        }
      // The wait and at least a short attempt must fit before the deadline; otherwise stop now and
      // let the queue try the whole job later.
      if (last || this.#now() + waitMs + MIN_ATTEMPT_MS > deadline) throw failure
      await this.#sleep(waitMs)
    }
  }

  /**
   * The host's addresses for this attempt (`undefined` for an IP literal, which `safeFetch`
   * checks itself), with the extra refused set applied.
   */
  async #addresses(
    request: TransportRequest,
    budgetMs: number,
  ): Promise<{
    readonly addresses?: readonly string[]
    readonly failure?: ChannelDeliveryError
  }> {
    const host = request.url.hostname.replace(/^\[|\]$/g, '')
    const blocked = () =>
      new ChannelDeliveryError('notification_channels_blocked_address', request.channel, {
        retryable: false,
        reason: 'ssrf_blocked',
      })
    if (isIP(host) !== 0) {
      if (isExtraRefused(host)) throw blocked()
      return {}
    }
    let addresses: readonly string[]
    try {
      addresses = await (
        this.#options.resolver ?? ((name: string) => resolveHost(name, dnsTimeout(budgetMs)))
      )(host)
    } catch (error) {
      // Retryable, but returned rather than thrown so the attempt loop can wait and try again.
      return {
        failure: new ChannelDeliveryError('notification_channels_network', request.channel, {
          retryable: true,
          reason: 'dns_failed',
          cause: error,
        }),
      }
    }
    if (addresses.some(isExtraRefused)) throw blocked()
    return { addresses }
  }

  #warn(
    request: TransportRequest,
    attempt: number,
    detail: Readonly<Record<string, string | number>>,
  ): void {
    this.#options.logger.warn('notification channel request failed', {
      module: LOG_MODULE,
      channel: request.channel,
      origin: originOf(request.url),
      attempt,
      ...detail,
    })
  }
}

/**
 * Seconds from a `Retry-After` header (delta-seconds only; an HTTP date is ignored), or
 * `undefined`.
 *
 * @example
 * retryAfterSeconds('5') // 5
 */
export function retryAfterSeconds(header: string | null): number | undefined {
  if (header === null || !/^[0-9]{1,6}$/.test(header.trim())) return undefined
  return Number(header.trim())
}

/**
 * Map a `safeFetch` failure to a delivery error: SSRF refusals and bad URLs are permanent;
 * timeouts and network failures are retryable. The original error is kept as `cause` (its message
 * can name the host, so it is never logged by this package).
 *
 * @example
 * fromClientError(new HttpClientError('timeout', '…'), 'slack').retryable // true
 */
export function fromClientError(error: unknown, channel: string): ChannelDeliveryError {
  if (error instanceof HttpClientError) {
    const reason = error.code
    if (reason === 'ssrf_blocked')
      return new ChannelDeliveryError('notification_channels_blocked_address', channel, {
        retryable: false,
        reason,
        cause: error,
      })
    if (reason === 'too_many_redirects')
      return new ChannelDeliveryError('notification_channels_redirect_refused', channel, {
        retryable: false,
        reason,
        cause: error,
      })
    if (reason === 'timeout')
      return new ChannelDeliveryError('notification_channels_timeout', channel, {
        retryable: true,
        reason,
        cause: error,
      })
    if (RETRYABLE_ERRORS.has(reason))
      return new ChannelDeliveryError('notification_channels_network', channel, {
        retryable: true,
        reason,
        cause: error,
      })
    if (reason === 'response_too_large')
      return new ChannelDeliveryError('notification_channels_provider_rejected', channel, {
        retryable: false,
        reason,
        cause: error,
      })
    return new ChannelDeliveryError('notification_channels_invalid_route', channel, {
      retryable: false,
      reason,
      cause: error,
    })
  }
  return new ChannelDeliveryError('notification_channels_network', channel, {
    retryable: true,
    reason: 'unexpected',
    cause: error,
  })
}
