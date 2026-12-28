/**
 * The first SSRF line: which URLs a channel may send to at all. Checked before any DNS lookup:
 *
 * - `https:` only (`http:` and non-default ports only when `APP_ENV` is `local` or `testing`,
 *   for a local test receiver);
 * - no credentials, no fragment, at most 2,048 characters;
 * - the host matches the channel's allow-list (`hooks.slack.com`, `*.logic.azure.com`); `*` alone
 *   allows any public host, and is accepted only in local/testing (checked at boot).
 *
 * The second line is the framework's `safeFetch`, which resolves the name once, refuses private,
 * loopback, link-local and metadata addresses, and pins the checked address (src/http/transport.ts).
 * Both always run: an allow-listed name can still resolve to a private address.
 *
 * @module
 */
import { ChannelDeliveryError } from './errors.ts'
import { hasControl } from './text.ts'

/** The longest URL a route may be. */
export const MAX_URL_LENGTH = 2048

/** A host name: lowercase labels separated by dots. */
export const HOST_PATTERN: RegExp =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/**
 * Is `pattern` a valid host-list entry: `*`, an exact host, or `*.` plus at least two labels?
 * `*.com` would allow a whole top-level domain, so a wildcard needs a registrable name under it.
 *
 * @example
 * isHostPattern('*.logic.azure.com') // true
 * isHostPattern('*.com') // false
 */
export function isHostPattern(pattern: string): boolean {
  if (pattern === '*') return true
  if (pattern.startsWith('*.')) {
    const rest = pattern.slice(2)
    return HOST_PATTERN.test(rest) && rest.split('.').length >= 2
  }
  return HOST_PATTERN.test(pattern)
}

/** Environments where a plain-http test receiver is acceptable. */
const LOCAL_ENVIRONMENTS: ReadonlySet<string> = new Set(['local', 'testing'])

/**
 * Does `host` match one of `patterns`? `*.example.com` matches subdomains only, not
 * `example.com` itself and not `evilexample.com`.
 *
 * @example
 * hostAllowed('hooks.slack.com', ['hooks.slack.com']) // true
 * hostAllowed('prod-1.westus.logic.azure.com', ['*.logic.azure.com']) // true
 */
export function hostAllowed(host: string, patterns: readonly string[]): boolean {
  const name = host.toLowerCase()
  return patterns.some((pattern) => {
    if (pattern === '*') return true
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1)
      return name.endsWith(suffix) && name.length > suffix.length
    }
    return name === pattern
  })
}

/**
 * Is the app running where plain-http test receivers are allowed?
 *
 * @example
 * isLocalEnvironment('testing') // true
 */
export function isLocalEnvironment(environment: string): boolean {
  return LOCAL_ENVIRONMENTS.has(environment)
}

/**
 * What {@link checkOutboundUrl} needs.
 *
 * @example
 * const rules: OutboundRules = { channel: 'slack', hosts: ['hooks.slack.com'], environment: 'production' }
 */
export interface OutboundRules {
  readonly channel: string
  readonly hosts: readonly string[]
  readonly environment: string
}

/**
 * Check a route URL against the rules above. Throws a permanent {@link ChannelDeliveryError}
 * (`notification_channels_invalid_route` or `notification_channels_host_not_allowed`): a bad route never gets better by retrying.
 *
 * @example
 * checkOutboundUrl('https://hooks.slack.com/services/T0/B0/x', { channel: 'slack', hosts: ['hooks.slack.com'], environment: 'production' })
 */
export function checkOutboundUrl(raw: unknown, rules: OutboundRules): URL {
  const bad = (reason: string) =>
    new ChannelDeliveryError('notification_channels_invalid_route', rules.channel, {
      retryable: false,
      reason,
    })
  if (typeof raw !== 'string' && !(raw instanceof URL)) throw bad('not_a_url')
  const text = typeof raw === 'string' ? raw : raw.href
  if (text.length > MAX_URL_LENGTH || !URL.canParse(text)) throw bad('not_a_url')
  const url = new URL(text)
  const local = isLocalEnvironment(rules.environment)
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw bad('not_https')
  if (url.username !== '' || url.password !== '') throw bad('credentials')
  if (url.hash !== '') throw bad('fragment')
  if (url.port !== '' && !local) throw bad('port')
  if (!hostAllowed(url.hostname, rules.hosts))
    throw new ChannelDeliveryError('notification_channels_host_not_allowed', rules.channel, {
      retryable: false,
      reason: 'host_not_allowed',
    })
  return url
}

/**
 * Check a link a message shows (a Slack button, a Teams action, a push click URL): `https:` only
 * (`http:` in local/testing), no credentials. App paths (`/invoices/1`) are allowed where
 * `allowPath` says so (web push opens them on the app's own origin).
 *
 * @example
 * isSafeLink('https://app.example.com/invoices/1', 'production') // true
 * isSafeLink('javascript:alert(1)', 'production') // false
 */
export function isSafeLink(value: unknown, environment: string, allowPath = false): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_URL_LENGTH) return false
  if (allowPath && value.startsWith('/') && !value.startsWith('//') && !value.includes('\\'))
    return !hasControl(value, false)
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  const local = isLocalEnvironment(environment)
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return false
  return url.username === '' && url.password === ''
}
