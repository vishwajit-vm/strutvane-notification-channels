/**
 * Quiet-hours deferral: a notification that arrives during a user's quiet hours is put back on
 * the framework's notification queue for this one channel, delayed until the window ends, with
 * the same notification id (so the retry is the same delivery, not a new one).
 *
 * Needs the app's queue (`NotificationQueueToken`) and a loader for the notifiable type
 * (`resolveNotifiablesUsing`; `@strutvane/auth` registers one for `users`). Without a queue the
 * delivery is skipped (`quiet_hours`), as with `preferences.quietHours: 'skip'`. Built by hand
 * because the framework 0.5.8 has no "deliver later" call for a channel (RFC-0038 §11 gap 4).
 *
 * @module
 */
import type {
  AnyNotification,
  ChannelDelivery,
  NotificationClass,
  NotificationManager,
  NotificationQueue,
  QueuedNotification,
} from '@strutvane/framework'

/** The shortest deferral, so a clock skew can't loop a job every second. */
export const MIN_DEFER_SECONDS = 60

/**
 * Puts deliveries back on the queue.
 *
 * @example
 * await deferral.defer(notification, delivery, 'sms', until)
 */
export class Deferral {
  readonly #queue: () => NotificationQueue | undefined
  readonly #manager: () => NotificationManager
  readonly #now: () => number

  constructor(
    queue: () => NotificationQueue | undefined,
    manager: () => NotificationManager,
    now: () => number,
  ) {
    this.#queue = queue
    this.#manager = manager
    this.#now = now
  }

  /**
   * Enqueue the delivery for `channel` at `until`. `false` when there is no queue (or the
   * notifiable has no key) and nothing was enqueued.
   *
   * @example
   * if (!(await deferral.defer(notification, delivery, 'slack', until))) return skipped('quiet_hours')
   */
  async defer(
    notification: AnyNotification,
    delivery: ChannelDelivery,
    channel: string,
    until: number,
  ): Promise<boolean> {
    const queue = this.#queue()
    const key = delivery.notifiable
    if (queue === undefined || key === undefined) return false
    // The worker rebuilds the notification by its type, so the class must be registered.
    this.#manager().register(notification.constructor as NotificationClass)
    const delaySeconds = Math.max(MIN_DEFER_SECONDS, Math.ceil((until - this.#now()) / 1000))
    const job: QueuedNotification = {
      id: delivery.id,
      type: delivery.type,
      data: notification.data,
      channel,
      notifiable: { kind: 'key', type: key.type, id: key.id },
      ...(delivery.context.locale === undefined ? {} : { locale: delivery.context.locale }),
      ...(delivery.tenantId === undefined ? {} : { tenantId: delivery.tenantId }),
      afterCommit: false,
      options: { delaySeconds },
    }
    await queue.enqueue(job)
    return true
  }
}
