/**
 * The check every delivery passes before it is sent: does the user want it on this channel, and
 * is it quiet hours for them?
 *
 * - Only keyed notifiables have preferences; a notification routed by hand (`Notification.route`)
 *   goes where it was told.
 * - Only types listed in `preferences.types` are governed: an unlisted or locked type is always
 *   sent and never deferred (a sign-in code must not wait for the morning).
 * - The lookup runs in the delivery's tenant, so a queued job reads the preferences of the team it
 *   was sent in. With tenancy on and no tenant at all (a platform-wide send), the user's choices
 *   can't be read, so a governed type is skipped (`no_tenant`) rather than sent against an opt-out.
 *   Send inside the tenant (`runWithTenant`) to deliver it.
 * - A missing table (not migrated) or a database failure is not "allowed": it throws a retryable
 *   `notification_channels_unavailable`, so a queued delivery waits for the database instead of ignoring an opt-out.
 *
 * @module
 */
import type { NotifiableKey } from '@strutvane/framework'
import type { Clock } from '@strutvane/framework/core'
import { runWithTenant } from '@strutvane/framework/database'
import { ChannelDeliveryError, isTenantRequired } from '../errors.ts'
import type { NcSettings } from '../settings.ts'
import { quietUntil } from './quiet-hours.ts'
import { allows } from './resolve.ts'
import type { PreferenceStore } from './store.ts'

/**
 * What the gate decided.
 *
 * @example
 * const decision: GateDecision = { send: false, reason: 'opted_out' }
 */
export type GateDecision =
  | { readonly send: true }
  | { readonly send: false; readonly reason: 'opted_out' }
  | { readonly send: false; readonly reason: 'no_tenant' }
  | { readonly send: false; readonly reason: 'quiet_hours'; readonly until: number }

/**
 * One delivery as the gate sees it.
 *
 * @example
 * const ask: GateQuestion = { notifiable: { type: 'users', id: '7' }, tenantId: undefined, type: 'invoice-paid', channel: 'sms' }
 */
export interface GateQuestion {
  readonly notifiable: NotifiableKey | undefined
  readonly tenantId: string | undefined
  readonly type: string
  readonly channel: string
}

/**
 * Decides deliveries from the stored preferences.
 *
 * @example
 * const decision = await gate.decide({ notifiable, tenantId, type, channel: 'slack' })
 */
export class PreferenceGate {
  readonly #store: PreferenceStore
  readonly #settings: NcSettings
  readonly #clock: () => Clock

  constructor(store: PreferenceStore, settings: NcSettings, clock: () => Clock) {
    this.#store = store
    this.#settings = settings
    this.#clock = clock
  }

  /**
   * Decide one delivery.
   *
   * @throws ChannelDeliveryError `notification_channels_unavailable` (retryable) when the preferences can't be read
   * @example
   * await gate.decide(question)
   */
  async decide(question: GateQuestion): Promise<GateDecision> {
    const subject = question.notifiable
    if (subject === undefined) return { send: true }
    const prefs = this.#settings.preferences
    const settings = prefs.types[question.type]
    if (settings === undefined || settings.locked) return { send: true }
    const read = async (): Promise<GateDecision> => {
      const choices = await this.#store.choicesFor(subject, question.type)
      if (!allows(choices, question.type, question.channel, settings))
        return { send: false, reason: 'opted_out' }
      if (prefs.urgentTypes.includes(question.type)) return { send: true }
      const window = await this.#store.quietHours(subject)
      if (window === undefined) return { send: true }
      const until = quietUntil(window, this.#clock().now())
      return until === undefined ? { send: true } : { send: false, reason: 'quiet_hours', until }
    }
    try {
      return question.tenantId === undefined
        ? await read()
        : await runWithTenant(question.tenantId, read)
    } catch (error) {
      if (isTenantRequired(error)) return { send: false, reason: 'no_tenant' }
      throw new ChannelDeliveryError('notification_channels_unavailable', question.channel, {
        retryable: true,
        reason: 'preferences_unreadable',
        cause: error,
      })
    }
  }

  /**
   * For the built-in channels (`mail`, `database`, `broadcast`): `false` when the user turned the
   * channel off for this type. Quiet hours are not applied here (a built-in channel can't be
   * deferred from `shouldSend`).
   *
   * @example
   * await gate.allows({ notifiable, tenantId, type: 'invoice-paid', channel: 'mail' })
   */
  async allows(question: GateQuestion): Promise<boolean> {
    const decision = await this.decide(question)
    return decision.send || decision.reason === 'quiet_hours'
  }
}
