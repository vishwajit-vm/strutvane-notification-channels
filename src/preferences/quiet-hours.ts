/**
 * Quiet hours: a daily window (`22:00`–`07:00`, in the user's time zone) when non-urgent
 * notifications wait (or are skipped, by config). Pure functions, so the time math is tested on
 * its own, DST changes included.
 *
 * The window may cross midnight (start after end). Start and end equal is refused: it is either
 * "never" or "always", and neither should be expressed this way.
 *
 * @module
 */

/** `HH:MM`, 24-hour. */
export const TIME: RegExp = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/

/**
 * A quiet-hours window.
 *
 * @example
 * const window: QuietHours = { start: '22:00', end: '07:00', timezone: 'Europe/Berlin' }
 */
export interface QuietHours {
  readonly start: string
  readonly end: string
  readonly timezone: string
}

/**
 * Is `zone` an IANA time zone this runtime knows (`Europe/Berlin`, `UTC`)?
 *
 * @example
 * isTimeZone('Asia/Kolkata') // true
 * isTimeZone('Mars/Olympus') // false
 */
export function isTimeZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || zone.length > 64 || !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(zone))
    return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

function minutesOf(time: string): number {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5))
}

/**
 * The minute of the day (0–1439) at `nowMs` in `zone`.
 *
 * @example
 * localMinute(Date.UTC(2026, 0, 1, 12, 30), 'UTC') // 750
 */
export function localMinute(nowMs: number, zone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(nowMs))
  const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? '0')
  const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? '0')
  return (hour % 24) * 60 + minute
}

/**
 * When the quiet window that `nowMs` falls in ends (epoch ms, rounded up to the minute), or
 * `undefined` when `nowMs` is outside it.
 *
 * Computed from the local minute, so on a DST change night the end can be up to an hour off;
 * a deferred notification then arrives an hour early or late, never inside a later window by more
 * than that (RFC-0038 §5.3).
 *
 * @example
 * quietUntil({ start: '22:00', end: '07:00', timezone: 'UTC' }, Date.UTC(2026, 0, 1, 23, 0))
 * // Date.UTC(2026, 0, 2, 7, 0)
 */
export function quietUntil(window: QuietHours, nowMs: number): number | undefined {
  const start = minutesOf(window.start)
  const end = minutesOf(window.end)
  if (start === end) return undefined
  const now = localMinute(nowMs, window.timezone)
  const inside = start < end ? now >= start && now < end : now >= start || now < end
  if (!inside) return undefined
  const left = (end - now + 1440) % 1440
  const minuteStart = Math.floor(nowMs / 60_000) * 60_000
  return minuteStart + left * 60_000
}
