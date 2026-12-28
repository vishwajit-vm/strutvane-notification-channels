/**
 * Putting one channel's delivery back on the queue for later (RFC-0038 §5.3, §4.1): used for
 * quiet hours (until the window ends) and for this package's own rate limits (until the window
 * opens again).
 *
 * The same delivery is enqueued again through the framework's `NotificationQueueToken`: same
 * notification id, type, data, tenant and locale, and the notification class's own `connection`
 * and `queue`, so the worker's redelivery is indistinguishable from a queued notification.
 *
 * It only defers when that can work, and says so (`false`) otherwise, so the caller skips or fails
 * the delivery instead:
 *
 * - **a keyed notifiable** (the worker reloads it with the type's loader; an on-demand route can't
 *   be reloaded);
 * - **a connection that keeps delayed jobs**: the class's `static queue.connection`, else the
 *   queue's default, must have a driver (`QueueManagerToken.connection(name).driver`; `sync` has
 *   none and would run the job at once, a loop);
 * - **not re-entering:** a deferral that starts while the same delivery is already being deferred
 *   in the same async context (a driver that runs jobs inline) is refused, never enqueued twice.
 *
 * - **a budget:** one delivery is deferred at most {@link MAX_DEFERRALS} times within
 *   {@link DEFERRAL_WINDOW_SECONDS} ({@link DeferralBudget}, counted in the rate-limit store), so a
 *   quiet-hours window of almost a day, or a queue driver that ignores the delay, can't loop a job
 *   forever. Without a working store the budget says no (fail closed).
 *
 * Each delay gets 0–10 minutes of random jitter, so a tenant's deferred deliveries don't all
 * arrive (and meet the rate limits) the second a window ends.
 *
 * Built by hand because framework 0.5.8 has no "deliver this channel later" call (RFC-0038 §11
 * gap 4) and no "does this connection delay" question (gap 15).
 *
 * @module
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomInt } from 'node:crypto'
import type {
  AnyNotification,
  CacheStore,
  ChannelDelivery,
  NotificationClass,
  NotificationManager,
  NotificationQueue,
  NotificationQueueOptions,
  QueuedNotification,
} from '@strutvane/framework'

/** The shortest deferral, so a clock skew can't loop a job every second. */
export const MIN_DEFER_SECONDS = 60

/** The most jitter added to a deferral. */
export const MAX_JITTER_SECONDS = 600

/** The most times one delivery (notification id and channel) is deferred. */
export const MAX_DEFERRALS = 5

/** How long the deferral count of a delivery is kept. */
export const DEFERRAL_WINDOW_SECONDS: number = 3 * 86_400

/** The prefix of every key the budget counts under. */
export const DEFERRAL_KEY_PREFIX = 'notification-channels:deferred:'

/**
 * Counts deferrals per delivery under a keyed hash of the notification id.
 *
 * @example
 * if (!(await budget.take(delivery.id, 'sms'))) return false
 */
export class DeferralBudget {
  readonly #store: () => CacheStore
  readonly #subject: (value: string) => string
  readonly #max: number

  constructor(
    store: () => CacheStore,
    subject: (value: string) => string,
    max: number = MAX_DEFERRALS,
  ) {
    this.#store = store
    this.#subject = subject
    this.#max = max
  }

  /** Count one more deferral; `false` when the delivery used its budget or the store failed. */
  async take(id: string, channel: string): Promise<boolean> {
    try {
      const key = `${DEFERRAL_KEY_PREFIX}${this.#subject(id)}:${channel}`
      return (await this.#store().increment(key, 1, DEFERRAL_WINDOW_SECONDS)) <= this.#max
    } catch {
      return false
    }
  }
}

/** What a deferral needs to know about the queue connections. */
export interface DelayingQueues {
  /** The default connection's name. */
  readonly defaultConnection: string
  /** Whether the named connection keeps delayed jobs (`false` for `sync` or an unknown name). */
  keepsDelayedJobs(name: string): boolean
}

/**
 * How a {@link Deferral} is built.
 *
 * @example
 * new Deferral({ queue: () => notificationQueue, manager: () => manager, queues: () => queues, now: () => Date.now() })
 */
export interface DeferralOptions {
  readonly queue: () => NotificationQueue | undefined
  readonly manager: () => NotificationManager
  readonly queues: () => DelayingQueues | undefined
  readonly now: () => number
  /** How often one delivery may be deferred. Default: no limit (tests only; the provider sets one). */
  readonly budget?: Pick<DeferralBudget, 'take'>
  /** Seconds of jitter to add (tests pass a fixed one). Default: 0–600 at random. */
  readonly jitter?: () => number
}

/** Deliveries being deferred in the current async context (`<id>:<channel>`). */
const deferring = new AsyncLocalStorage<ReadonlySet<string>>()

/**
 * Puts deliveries back on the queue.
 *
 * @example
 * if (!(await deferral.defer(notification, delivery, 'sms', until))) return skipped('quiet_hours')
 */
export class Deferral {
  readonly #options: DeferralOptions
  readonly #jitter: () => number

  constructor(options: DeferralOptions) {
    this.#options = options
    this.#jitter = options.jitter ?? (() => randomInt(0, MAX_JITTER_SECONDS + 1))
  }

  /**
   * Enqueue the delivery for `channel` to run at `until` (plus jitter). `false` when deferring
   * isn't possible (see the module notes) and nothing was enqueued.
   *
   * @example
   * await deferral.defer(notification, delivery, 'slack', until)
   */
  async defer(
    notification: AnyNotification,
    delivery: ChannelDelivery,
    channel: string,
    until: number,
  ): Promise<boolean> {
    const queue = this.#options.queue()
    const key = delivery.notifiable
    if (queue === undefined || key === undefined) return false
    const guard = `${delivery.id}:${channel}`
    const active = deferring.getStore() ?? new Set<string>()
    if (active.has(guard)) return false
    const options = queueOptionsOf(notification)
    const queues = this.#options.queues()
    const connection = options.connection ?? queues?.defaultConnection
    if (queues === undefined || connection === undefined || !queues.keepsDelayedJobs(connection))
      return false
    if (
      this.#options.budget !== undefined &&
      !(await this.#options.budget.take(delivery.id, channel))
    )
      return false
    // The worker rebuilds the notification by its type, so the class must be registered.
    this.#options.manager().register(notification.constructor as NotificationClass)
    const delaySeconds =
      Math.max(MIN_DEFER_SECONDS, Math.ceil((until - this.#options.now()) / 1000)) +
      Math.max(0, Math.min(MAX_JITTER_SECONDS, Math.floor(this.#jitter())))
    const job: QueuedNotification = {
      id: delivery.id,
      type: delivery.type,
      data: notification.data,
      channel,
      notifiable: { kind: 'key', type: key.type, id: key.id },
      ...(delivery.context.locale === undefined ? {} : { locale: delivery.context.locale }),
      ...(delivery.tenantId === undefined ? {} : { tenantId: delivery.tenantId }),
      afterCommit: false,
      options: {
        ...(options.connection === undefined ? {} : { connection: options.connection }),
        ...(options.queue === undefined ? {} : { queue: options.queue }),
        delaySeconds,
      },
    }
    await deferring.run(new Set([...active, guard]), () => queue.enqueue(job))
    return true
  }
}

/** The notification class's `static queue` options (`{}` when it isn't a queued class). */
function queueOptionsOf(notification: AnyNotification): NotificationQueueOptions {
  const statics = notification.constructor as { readonly queue?: NotificationQueueOptions | false }
  const options = statics.queue
  return options === undefined || options === false ? {} : options
}

/**
 * Is the notification's class a queued one (`static queue` set)? A direct send of a non-queued
 * class has no queue to return to, so its rate-limited deliveries fail instead of waiting.
 *
 * @example
 * isQueuedClass(new InvoicePaid({ number: '1' })) // true when InvoicePaid has static queue
 */
export function isQueuedClass(notification: AnyNotification): boolean {
  const statics = notification.constructor as { readonly queue?: NotificationQueueOptions | false }
  return statics.queue !== undefined && statics.queue !== false
}
