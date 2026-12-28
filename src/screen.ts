/**
 * The admin UI screen (RFC-0016 `table-timeline`): "Notification preferences", the signed-in
 * user's own choices, newest change first. Read-only: the framework 0.5.8 has no editable screen
 * type yet, so changing preferences is done through the API (or an app page that calls it)
 * (RFC-0038 §11 gap 5).
 *
 * Shown only to actors the app's `PermissionProvider` grants `permissions.view`
 * (`notification_channels.view` by default; `null` registers no screen). The default `can` denies,
 * so an app grants it to the roles that should see the page. The list it reads is the caller's
 * own, so the permission decides visibility, not data access. In a tenancy app the screen is a
 * tenant screen (`audience: 'tenant'`), which must name a permission (RFC-0016 §8 answer 5).
 *
 * @module
 */
import type { ScreenRegistration } from '@strutvane/framework/contracts'
import { messageKey } from './messages.ts'
import type { NcSettings } from './settings.ts'

/** The screen's id (the package prefix plus `.preferences`). */
export const SCREEN_ID = 'notification-channels.preferences'

function text(key: string, fallback: string): { readonly key: string; readonly fallback: string } {
  return { key: messageKey(key), fallback }
}

/**
 * The screen registration, or `undefined` when the app turned the screen off.
 *
 * @example
 * const registration = preferencesScreen(settings, tenancyOn)
 * if (registration !== undefined) screens.add(registration)
 */
export function preferencesScreen(
  settings: NcSettings,
  tenancy: boolean,
): ScreenRegistration | undefined {
  const permission = settings.permissions.view
  if (permission === null || !settings.routes) return undefined
  return {
    audience: tenancy ? 'tenant' : 'any',
    permission,
    screen: {
      id: SCREEN_ID,
      type: 'table-timeline',
      typeVersion: 1,
      path: settings.uiPath,
      title: text('screen.title', 'Notification preferences'),
      description: text('screen.description', 'Which notifications you get, and where'),
      nav: { group: text('screen.group', 'Account'), icon: 'bell', order: 50 },
      list: {
        endpoint: `${settings.path}/preferences/changes`,
        cursorParam: 'cursor',
        limitParam: 'limit',
        pageSize: { default: 50, max: 100 },
        order: 'newest-first',
      },
      rowKey: 'id',
      timeField: 'updated_at',
      columns: [
        { key: 'label', label: text('screen.type', 'Notification'), format: 'text' },
        { key: 'channel', label: text('screen.channel', 'Channel'), format: 'badge' },
        { key: 'enabled', label: text('screen.enabled', 'On'), format: 'badge' },
        { key: 'updated_at', label: text('screen.updated', 'Changed'), format: 'datetime' },
      ],
      filters: [],
    },
  }
}
