/**
 * Where a notification goes for a channel: the notifiable's route.
 *
 * The lookup is the framework's own order, copied because the framework 0.5.8 doesn't export its
 * `routeFor` (RFC-0038 §11 gap 3):
 *
 * 1. `routeNotificationFor(channel, notification)`;
 * 2. `routeNotificationFor<Channel>(notification)` (`routeNotificationForWebPush` for `web-push`),
 *    except on an anonymous notifiable, whose routes are only what `.route()` set.
 *
 * @module
 */
import { AnonymousNotifiable, type AnyNotification, type Notifiable } from '@strutvane/framework'

/** `web-push` → `WebPush`. */
function pascal(channel: string): string {
  return channel
    .split('-')
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join('')
}

/**
 * The notifiable's route for `channel`, or `undefined` when it has none.
 *
 * @example
 * routeOf(user, 'sms', notification) // '+15551234567'
 */
export function routeOf(
  notifiable: Notifiable,
  channel: string,
  notification: AnyNotification,
): unknown {
  const hooks = notifiable as Readonly<Record<string, unknown>>
  const general = hooks['routeNotificationFor']
  if (typeof general === 'function') {
    const route: unknown = general.call(notifiable, channel, notification)
    if (route !== undefined && route !== null) return route
  }
  if (notifiable instanceof AnonymousNotifiable) return undefined
  const specific = hooks[`routeNotificationFor${pascal(channel)}`]
  if (typeof specific === 'function') {
    const route: unknown = specific.call(notifiable, notification)
    if (route !== undefined && route !== null) return route
  }
  return undefined
}

/** A phone number in E.164 form: `+`, a non-zero country digit, 8–15 digits in all. */
export const E164: RegExp = /^\+[1-9][0-9]{7,14}$/

/**
 * Normalise a phone number to E.164: spaces, dots, dashes and brackets are dropped; anything else
 * must already be E.164. `undefined` when it isn't one.
 *
 * @example
 * phoneRoute('+1 (555) 123-4567') // '+15551234567'
 */
export function phoneRoute(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 32) return undefined
  const compact = value.replace(/[\s().-]/g, '')
  return E164.test(compact) ? compact : undefined
}
