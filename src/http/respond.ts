/**
 * JSON answers and RFC 9457 problems, with the same security headers on every answer: nothing is
 * cached (preferences are personal), nothing is sniffed or framed.
 *
 * @module
 */
import { type NcError, type NotificationChannelsErrorCode, PROBLEMS } from '../errors.ts'

/** Headers on every answer. */
export const BASE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'x-frame-options': 'DENY',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
})

/**
 * A JSON answer (`204` has no body; 4xx/5xx are `application/problem+json`).
 *
 * @example
 * json(200, { data: [] })
 */
export function json(status: number, value: unknown): Response {
  if (status === 204) return new Response(null, { status, headers: { ...BASE_HEADERS } })
  const type = status >= 400 ? 'application/problem+json' : 'application/json; charset=utf-8'
  return new Response(JSON.stringify(value), {
    status,
    headers: { ...BASE_HEADERS, 'content-type': type },
  })
}

/**
 * A problem from the catalog: fixed title and hint, never request input.
 *
 * @example
 * problem('notification_channels_not_found')
 */
export function problem(code: NotificationChannelsErrorCode): Response {
  const known = PROBLEMS[code]
  return json(known.status, {
    type: 'about:blank',
    title: known.title,
    status: known.status,
    code,
    hint: known.hint,
  })
}

/**
 * The problem for an {@link NcError}, with its issues grouped per field (`fieldErrors`) for forms.
 *
 * @example
 * problemFrom(new NcError('notification_channels_validation_failed', { issues }))
 */
export function problemFrom(error: NcError): Response {
  const fieldErrors: Record<string, string[]> = Object.create(null) as Record<string, string[]>
  for (const item of error.issues) {
    const list = fieldErrors[item.field] ?? []
    list.push(item.message)
    fieldErrors[item.field] = list
  }
  return json(error.status, {
    type: 'about:blank',
    title: PROBLEMS[error.code].title,
    status: error.status,
    code: error.code,
    detail: error.message,
    hint: error.hint,
    ...(error.issues.length === 0 ? {} : { issues: error.issues, fieldErrors }),
  })
}
