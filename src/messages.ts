/**
 * The package's message catalog (English), registered with `app.addMessages()`. Holds the screen
 * labels and the problem titles and hints, so an app can translate or reword them with its own
 * catalog layer (RFC-0003).
 *
 * @module
 */
import { defineMessages, type MessageCatalog } from '@strutvane/framework/core'
import { ISSUE_MESSAGES, PROBLEMS } from './errors.ts'
import type { NcSettings } from './settings.ts'

/** Every key of this package starts with this. */
export const MESSAGE_PREFIX = 'notification-channels.'

/**
 * The full key for a short one.
 *
 * @example
 * messageKey('screen.title') // 'notification-channels.screen.title'
 */
export function messageKey(key: string): string {
  return `${MESSAGE_PREFIX}${key}`
}

const SCREEN: Readonly<Record<string, string>> = {
  'screen.title': 'Notification preferences',
  'screen.description': 'Which notifications you get, and where',
  'screen.group': 'Account',
  'screen.type': 'Notification',
  'screen.channel': 'Channel',
  'screen.enabled': 'On',
  'screen.updated': 'Changed',
}

/**
 * The English catalog.
 *
 * @example
 * app.addMessages(MESSAGES_EN)
 */
export const MESSAGES_EN: MessageCatalog = defineMessages(
  'en',
  Object.fromEntries([
    ...Object.entries(SCREEN).map(([key, value]) => [messageKey(key), value]),
    ...Object.entries(PROBLEMS).flatMap(([code, problem]) => [
      [messageKey(`problem.${code}.title`), problem.title],
      [messageKey(`problem.${code}.hint`), problem.hint],
    ]),
    ...Object.entries(ISSUE_MESSAGES).map(([code, text]) => [messageKey(`issue.${code}`), text]),
  ]),
)

/**
 * The labels of the configured notification types as an English catalog
 * (`notification-channels.types.<type>`), so an app's catalog can translate them. Types configured
 * with a catalog key are left out: their text is the app's.
 *
 * @example
 * app.addMessages(typeLabels(settings))
 */
export function typeLabels(settings: NcSettings): MessageCatalog {
  return defineMessages(
    'en',
    Object.fromEntries(
      Object.values(settings.preferences.types)
        .filter((type) => type.labelKey === messageKey(`types.${type.type}`))
        .map((type) => [type.labelKey, type.label]),
    ),
  )
}
