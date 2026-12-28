/**
 * Does a user want this notification on this channel? A pure function over the user's preference
 * rows and the type's settings, so the precedence is tested on its own (RFC-0038 §5.2):
 *
 * 1. a type the app didn't list in `preferences.types`, or a **locked** one, is always delivered:
 *    the centre governs only what the app offered, so a `(*, *)` row (a stolen session's one-line
 *    opt-out) can't silence sign-in alerts or codes the app never listed;
 * 2. a channel the type doesn't offer for switching is delivered as `via()` says;
 * 3. the most specific row wins: `(type, channel)`, then `(type, *)`, then `(*, channel)`, then
 *    `(*, *)`;
 * 4. no row: the type's `default` (on unless configured off).
 *
 * @module
 */
import { ANY } from '../names.ts'
import type { TypeSettings } from '../settings.ts'

/**
 * One stored choice.
 *
 * @example
 * const row: PreferenceChoice = { type: 'invoice-paid', channel: 'sms', enabled: false }
 */
export interface PreferenceChoice {
  /** A notification type or `*`. */
  readonly type: string
  /** A channel or `*`. */
  readonly channel: string
  readonly enabled: boolean
}

/**
 * Whether the type lets a user switch `channel`.
 *
 * @example
 * switchable({ type: 'x', label: 'X', channels: ['mail'], default: true, locked: false }, 'sms') // false
 */
export function switchable(settings: TypeSettings | undefined, channel: string): boolean {
  if (settings === undefined) return true
  if (settings.locked) return false
  return settings.channels === null || settings.channels.includes(channel)
}

/**
 * Decide one delivery.
 *
 * @example
 * allows([{ type: '*', channel: 'sms', enabled: false }], 'invoice-paid', 'sms', paidSettings) // false
 * allows([{ type: '*', channel: 'sms', enabled: false }], 'sign-in-code', 'sms', undefined) // true
 */
export function allows(
  choices: readonly PreferenceChoice[],
  type: string,
  channel: string,
  settings: TypeSettings | undefined,
): boolean {
  if (settings === undefined || settings.locked) return true
  if (!switchable(settings, channel)) return true
  for (const [wantType, wantChannel] of [
    [type, channel],
    [type, ANY],
    [ANY, channel],
    [ANY, ANY],
  ] as const) {
    const found = choices.find(
      (choice) => choice.type === wantType && choice.channel === wantChannel,
    )
    if (found !== undefined) return found.enabled
  }
  return settings?.default ?? true
}
