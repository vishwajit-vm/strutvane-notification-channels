/**
 * Names this package owns: its channels, tables, the config key and the name patterns the
 * framework uses for channels and notification types.
 *
 * @module
 */

/** The channels this package can register, in display order. */
export const PACKAGE_CHANNELS = ['slack', 'teams', 'sms', 'web-push'] as const

/**
 * A channel this package provides.
 *
 * @example
 * const channel: PackageChannel = 'web-push'
 */
export type PackageChannel = (typeof PACKAGE_CHANNELS)[number]

/** The framework's built-in channels (they exist without this package). */
export const BUILT_IN_CHANNELS: readonly string[] = Object.freeze(['mail', 'database', 'broadcast'])

/** A framework channel name (`mail`, `web-push`): the framework's own rule. */
export const CHANNEL_NAME: RegExp = /^[a-z][a-z0-9-]{0,31}$/

/** A framework notification type (`invoice-paid`): the framework's own rule. */
export const NOTIFICATION_TYPE: RegExp = /^[a-z0-9][a-z0-9._:-]{0,127}$/

/** A notifiable type (`users`): the framework's own rule. */
export const NOTIFIABLE_TYPE: RegExp = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/

/** A notifiable id: visible ASCII, at most 64 characters (the framework's own rule). */
export const NOTIFIABLE_ID: RegExp = /^[\x21-\x7e]{1,64}$/

/** The wildcard a preference row uses for "every type" or "every channel". */
export const ANY = '*'

/**
 * The config key: `config/notification-channels.ts`, listed as `notificationChannels` in
 * `config/index.ts` (the framework's installer patcher needs an identifier; the add-ons use camelCase).
 */
export const CONFIG_KEY = 'notificationChannels'

/** The default API path; its last segment starts with `_` so it never meets a resource route. */
export const DEFAULT_PATH = '/api/_notification-channels'

/** The package name the admin screen is registered under. */
export const PACKAGE_NAME = '@strutvane/notification-channels'

/** The preference rows. */
export const PREFERENCES_TABLE = 'notification_preferences'

/** One quiet-hours window per notifiable. */
export const QUIET_HOURS_TABLE = 'notification_quiet_hours'

/** Browser push subscriptions. */
export const PUSH_TABLE = 'notification_push_subscriptions'

/** Every table this package creates. */
export const TABLES: readonly string[] = Object.freeze([
  PREFERENCES_TABLE,
  QUIET_HOURS_TABLE,
  PUSH_TABLE,
])

/** The module name in log lines. */
export const LOG_MODULE = 'notification-channels'

/**
 * Is `channel` one this package provides?
 *
 * @example
 * isPackageChannel('slack') // true
 */
export function isPackageChannel(channel: string): channel is PackageChannel {
  return (PACKAGE_CHANNELS as readonly string[]).includes(channel)
}
