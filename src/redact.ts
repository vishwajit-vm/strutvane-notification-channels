/**
 * What may appear in a log line about a route: a masked phone number, the origin of a URL. Never
 * a webhook path (it *is* the secret), a query string, a push endpoint path (a capability to push
 * to someone's browser) or a full phone number (personal data).
 *
 * @module
 */

/**
 * A phone number with all but its country prefix and last four digits hidden.
 *
 * @example
 * maskPhone('+919812345678') // '+91******5678'
 */
export function maskPhone(phone: string): string {
  const digits = phone.replace(/[^0-9]/g, '')
  if (digits.length <= 6) return '+***'
  const head = digits.slice(0, 2)
  const tail = digits.slice(-4)
  return `+${head}${'*'.repeat(digits.length - 6)}${tail}`
}

/**
 * The origin of a URL (`https://hooks.slack.com`), or `invalid` when it can't be parsed.
 *
 * @example
 * originOf('https://hooks.slack.com/services/T0/B0/secret') // 'https://hooks.slack.com'
 */
export function originOf(url: string | URL): string {
  const text = typeof url === 'string' ? url : url.href
  return URL.canParse(text) ? new URL(text).origin : 'invalid'
}
