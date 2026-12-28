/**
 * `respectsPreferences()`: make the framework's own channels (`mail`, `database`, `broadcast`)
 * honour the preference centre too. This package's channels check preferences themselves; the
 * built-in ones can't be changed from outside, so a notification opts in from its `shouldSend()`
 * (the framework 0.5.8 has no pre-delivery hook for every channel: RFC-0038 §11 gap 1).
 *
 * @module
 */
import { type AnyNotification, app, type Notifiable, notificationKeyOf } from '@strutvane/framework'
import { currentTenant } from '@strutvane/framework/database'
import { NcError } from '../errors.ts'
import { PreferenceGateToken } from '../tokens.ts'

/**
 * `false` when the notifiable turned `channel` off for this notification's type. Quiet hours are
 * not applied to built-in channels.
 *
 * @throws NcError `notification_channels_not_installed` when the provider isn't listed
 * @example
 * class InvoicePaid extends Notification<{ id: string }> {
 *   shouldSend(user: Notifiable, channel: string) {
 *     return respectsPreferences(user, channel, this)
 *   }
 * }
 */
export async function respectsPreferences(
  notifiable: Notifiable,
  channel: string,
  notification: AnyNotification,
): Promise<boolean> {
  const container = app().container
  if (!container.has(PreferenceGateToken)) throw new NcError('notification_channels_not_installed')
  return container.make(PreferenceGateToken).allows({
    notifiable: notificationKeyOf(notifiable),
    tenantId: currentTenant(),
    type: notification.notificationType,
    channel,
  })
}
