/**
 * The strict parsers for the API's query strings and bodies. Every parameter and field has one
 * documented shape; anything else is a `400 notification_channels_invalid_query` or a `422 notification_channels_validation_failed`
 * listing every issue at once. Unknown fields are refused (a typo must not silently do nothing),
 * and an unknown key is reported without its text, so nothing a caller sent is echoed back.
 *
 * @module
 */
import type { ValidationIssue } from '@strutvane/framework/contracts'
import { invalid, issue, NcError } from '../errors.ts'
import { checkOutboundUrl, MAX_URL_LENGTH } from '../hosts.ts'
import { ANY, CHANNEL_NAME, NOTIFICATION_TYPE } from '../names.ts'
import { isTimeZone, type QuietHours, TIME } from '../preferences/quiet-hours.ts'
import type { PreferenceChoice } from '../preferences/resolve.ts'
import type { NewSubscription } from '../preferences/store.ts'
import { subscriptionKeys } from '../push/crypto.ts'
import type { NcSettings } from '../settings.ts'

/** The most choices one `PUT` may carry. */
export const MAX_CHOICES = 100

/** A body key that may be named back in an issue. */
const SAFE_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

type Plain = Readonly<Record<string, unknown>>

function isPlain(value: unknown): value is Plain {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function unknownKeys(
  value: Plain,
  allowed: readonly string[],
  path: readonly (string | number)[],
  issues: ValidationIssue[],
): void {
  for (const key of Object.keys(value))
    if (!allowed.includes(key))
      issues.push(issue(SAFE_KEY.test(key) ? [...path, key] : [...path], 'unknown_key'))
}

function bad(message: string): never {
  throw new NcError('notification_channels_invalid_query', { message })
}

/**
 * Read the parameters of a query, each at most once, refusing any other.
 *
 * @throws NcError `notification_channels_invalid_query`
 * @example
 * single(new URLSearchParams('limit=10'), ['limit']).get('limit') // '10'
 */
export function single(params: URLSearchParams, allowed: readonly string[]): Map<string, string> {
  const values = new Map<string, string>()
  for (const [name, value] of params) {
    if (!allowed.includes(name))
      bad(
        allowed.length === 0
          ? 'This route takes no query parameters.'
          : `Unknown parameter (allowed: ${allowed.join(', ')}).`,
      )
    if (values.has(name)) bad(`${name} may be given once.`)
    values.set(name, value)
  }
  return values
}

/**
 * Refuse any query string.
 *
 * @throws NcError `notification_channels_invalid_query`
 * @example
 * parseNoQuery(new URLSearchParams(''))
 */
export function parseNoQuery(params: URLSearchParams): void {
  single(params, [])
}

/** The most rows the change list pages through (a user has far fewer choices). */
export const MAX_CHANGE_OFFSET = 10_000

/**
 * `?limit=` (1–100, default 50) and `?cursor=` (the `nextCursor` of the previous page) for the
 * change list.
 *
 * @throws NcError `notification_channels_invalid_query`
 * @example
 * parsePage(new URLSearchParams('limit=20')) // { limit: 20, offset: 0 }
 */
export function parsePage(params: URLSearchParams): {
  readonly limit: number
  readonly offset: number
} {
  const values = single(params, ['limit', 'cursor'])
  const limit = values.get('limit')
  const cursor = values.get('cursor')
  if (
    limit !== undefined &&
    (!/^[0-9]{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 100)
  )
    bad('limit must be a whole number from 1 to 100.')
  if (cursor !== undefined && (!/^[0-9]{1,5}$/.test(cursor) || Number(cursor) > MAX_CHANGE_OFFSET))
    bad('cursor must be the nextCursor of a previous page.')
  return {
    limit: limit === undefined ? 50 : Number(limit),
    offset: cursor === undefined ? 0 : Number(cursor),
  }
}

/**
 * `DELETE <path>/preferences?type=&channel=`: both (one choice), or neither (every choice).
 *
 * @throws NcError `notification_channels_invalid_query`
 * @example
 * parseClearQuery(new URLSearchParams('type=invoice-paid&channel=sms')) // [{ type: 'invoice-paid', channel: 'sms' }]
 */
export function parseClearQuery(
  params: URLSearchParams,
): readonly { readonly type: string; readonly channel: string }[] | undefined {
  const values = single(params, ['type', 'channel'])
  const type = values.get('type')
  const channel = values.get('channel')
  if (type === undefined && channel === undefined) return undefined
  if (type === undefined || channel === undefined) bad('Give both type and channel, or neither.')
  if (type !== ANY && !NOTIFICATION_TYPE.test(type)) bad('type must be a notification type or *.')
  if (channel !== ANY && !CHANNEL_NAME.test(channel)) bad('channel must be a channel name or *.')
  return [{ type, channel }]
}

/**
 * The channels a user may choose from: the framework's built-ins plus this package's enabled ones.
 *
 * @example
 * offeredChannels(settings) // ['mail', 'database', 'broadcast', 'slack', 'teams', 'sms']
 */
export function offeredChannels(settings: NcSettings): readonly string[] {
  return ['mail', 'database', 'broadcast', ...settings.channels]
}

/**
 * Check `PUT <path>/preferences`: `{ preferences: [{ type, channel, enabled }] }`. `type` is a
 * configured type or `*`; `channel` is one the type offers or `*`; a locked type can't be turned
 * off.
 *
 * @throws NcError `notification_channels_validation_failed`
 * @example
 * checkPreferencesBody({ preferences: [{ type: '*', channel: 'sms', enabled: false }] }, settings)
 */
export function checkPreferencesBody(body: unknown, settings: NcSettings): PreferenceChoice[] {
  const issues: ValidationIssue[] = []
  if (!isPlain(body)) throw invalid([issue([], 'invalid_type', {}, 'body')])
  unknownKeys(body, ['preferences'], [], issues)
  const list = body['preferences']
  if (!Array.isArray(list)) {
    issues.push(
      issue(['preferences'], list === undefined ? 'required' : 'invalid_type', {}, 'preferences'),
    )
    throw invalid(issues)
  }
  if (list.length === 0) issues.push(issue(['preferences'], 'required', {}, 'preferences'))
  if (list.length > MAX_CHOICES) {
    issues.push(issue(['preferences'], 'too_many_items', { max: MAX_CHOICES }))
    throw invalid(issues)
  }
  const types = settings.preferences.types
  const channels = offeredChannels(settings)
  const seen = new Set<string>()
  const out: PreferenceChoice[] = []
  list.forEach((entry: unknown, index: number) => {
    const path = ['preferences', index] as const
    if (!isPlain(entry)) {
      issues.push(issue(path, 'invalid_type', {}, 'preference'))
      return
    }
    unknownKeys(entry, ['type', 'channel', 'enabled'], path, issues)
    const { type, channel, enabled } = entry
    let ok = true
    if (typeof type !== 'string') {
      issues.push(
        issue([...path, 'type'], type === undefined ? 'required' : 'invalid_type', {}, 'type'),
      )
      ok = false
    } else if (type !== ANY && !Object.hasOwn(types, type)) {
      issues.push(issue([...path, 'type'], 'not_listed'))
      ok = false
    }
    if (typeof channel !== 'string') {
      issues.push(
        issue(
          [...path, 'channel'],
          channel === undefined ? 'required' : 'invalid_type',
          {},
          'channel',
        ),
      )
      ok = false
    }
    if (typeof enabled !== 'boolean') {
      issues.push(
        issue(
          [...path, 'enabled'],
          enabled === undefined ? 'required' : 'invalid_type',
          {},
          'enabled',
        ),
      )
      ok = false
    }
    if (
      !ok ||
      typeof type !== 'string' ||
      typeof channel !== 'string' ||
      typeof enabled !== 'boolean'
    )
      return
    const typeSettings = type === ANY ? undefined : types[type]
    const allowed = typeSettings?.channels ?? channels
    if (channel !== ANY && !(allowed.includes(channel) && channels.includes(channel))) {
      issues.push(issue([...path, 'channel'], 'channel_not_allowed'))
      return
    }
    if (typeSettings?.locked === true) {
      issues.push(issue([...path, 'type'], 'locked'))
      return
    }
    const key = `${type}\u0000${channel}`
    if (seen.has(key)) {
      issues.push(issue(path, 'duplicate'))
      return
    }
    seen.add(key)
    out.push({ type, channel, enabled })
  })
  if (issues.length > 0) throw invalid(issues)
  return out
}

/**
 * Check `PUT <path>/quiet-hours`: `{ start: 'HH:MM', end: 'HH:MM', timezone: 'Area/City' }`.
 *
 * @throws NcError `notification_channels_validation_failed`
 * @example
 * checkQuietHoursBody({ start: '22:00', end: '07:00', timezone: 'Europe/Berlin' })
 */
export function checkQuietHoursBody(body: unknown): QuietHours {
  const issues: ValidationIssue[] = []
  if (!isPlain(body)) throw invalid([issue([], 'invalid_type', {}, 'body')])
  unknownKeys(body, ['start', 'end', 'timezone'], [], issues)
  const { start, end, timezone } = body
  for (const [name, value] of [
    ['start', start],
    ['end', end],
  ] as const)
    if (typeof value !== 'string' || !TIME.test(value))
      issues.push(issue([name], value === undefined ? 'required' : 'invalid_time', {}, name))
  if (!isTimeZone(timezone))
    issues.push(
      issue(['timezone'], timezone === undefined ? 'required' : 'invalid_timezone', {}, 'timezone'),
    )
  if (issues.length === 0 && start === end) issues.push(issue(['end'], 'same_time'))
  if (issues.length > 0) throw invalid(issues)
  return { start: String(start), end: String(end), timezone: String(timezone) }
}

/**
 * Check `POST <path>/push-subscriptions`: `PushSubscription.toJSON()` (`{ endpoint,
 * expirationTime?, keys: { p256dh, auth } }`). The endpoint must be an https URL of an allowed
 * push service; the keys a P-256 point on the curve and a 16-byte secret.
 *
 * @throws NcError `notification_channels_validation_failed`
 * @example
 * checkSubscriptionBody(subscription.toJSON(), settings, 'production')
 */
export function checkSubscriptionBody(
  body: unknown,
  settings: NcSettings,
  environment: string,
): NewSubscription {
  const issues: ValidationIssue[] = []
  if (!isPlain(body)) throw invalid([issue([], 'invalid_type', {}, 'body')])
  unknownKeys(body, ['endpoint', 'expirationTime', 'keys'], [], issues)
  const { endpoint, keys, expirationTime } = body
  if (expirationTime !== undefined && expirationTime !== null && typeof expirationTime !== 'number')
    issues.push(issue(['expirationTime'], 'invalid_type', {}, 'expirationTime'))
  let checkedEndpoint: string | undefined
  if (typeof endpoint !== 'string')
    issues.push(
      issue(['endpoint'], endpoint === undefined ? 'required' : 'invalid_type', {}, 'endpoint'),
    )
  else
    try {
      checkedEndpoint = checkOutboundUrl(endpoint, {
        channel: 'web-push',
        hosts: settings.webPush.hosts,
        environment,
      }).href
    } catch {
      issues.push(issue(['endpoint'], 'invalid_endpoint', {}, 'endpoint'))
    }
  let p256dh: string | undefined
  let auth: string | undefined
  if (!isPlain(keys))
    issues.push(issue(['keys'], keys === undefined ? 'required' : 'invalid_type', {}, 'keys'))
  else {
    unknownKeys(keys, ['p256dh', 'auth'], ['keys'], issues)
    const raw = { p256dh: keys['p256dh'], auth: keys['auth'] }
    if (
      typeof raw.p256dh !== 'string' ||
      typeof raw.auth !== 'string' ||
      raw.p256dh.length > 128 ||
      raw.auth.length > 64 ||
      subscriptionKeys({ p256dh: raw.p256dh, auth: raw.auth }) === undefined
    )
      issues.push(issue(['keys'], 'invalid_key', {}, 'keys'))
    else {
      p256dh = raw.p256dh
      auth = raw.auth
    }
  }
  if (
    issues.length > 0 ||
    checkedEndpoint === undefined ||
    p256dh === undefined ||
    auth === undefined
  )
    throw invalid(issues)
  return { endpoint: checkedEndpoint, p256dh, auth }
}

/**
 * The body of `POST /push-subscriptions/forget`: `{ endpoint }`, the browser's own endpoint,
 * normalised the way a saved one is (so its hash matches). The host list is not checked: a
 * browser must be able to drop a subscription to a push service the app no longer allows.
 *
 * @throws NcError `notification_channels_validation_failed`
 * @example
 * checkForgetBody({ endpoint: subscription.endpoint }) // 'https://fcm.googleapis.com/…'
 */
export function checkForgetBody(body: unknown): string {
  const issues: ValidationIssue[] = []
  if (!isPlain(body)) throw invalid([issue([], 'invalid_type', {}, 'body')])
  unknownKeys(body, ['endpoint'], [], issues)
  const endpoint = body['endpoint']
  if (typeof endpoint !== 'string')
    issues.push(
      issue(['endpoint'], endpoint === undefined ? 'required' : 'invalid_type', {}, 'endpoint'),
    )
  else if (endpoint.length > MAX_URL_LENGTH || !URL.canParse(endpoint))
    issues.push(issue(['endpoint'], 'invalid_endpoint', {}, 'endpoint'))
  if (issues.length > 0 || typeof endpoint !== 'string') throw invalid(issues)
  return new URL(endpoint).href
}

/**
 * A subscription id from the URL: a positive whole number, else `undefined` (the caller answers
 * 404, the same as for someone else's id).
 *
 * @example
 * subscriptionId('3') // 3
 */
export function subscriptionId(raw: string): number | undefined {
  if (!/^[1-9][0-9]{0,15}$/.test(raw)) return undefined
  const id = Number(raw)
  return Number.isSafeInteger(id) ? id : undefined
}
