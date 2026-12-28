/**
 * Small text rules shared by the message builders and the input checks: lengths in code points
 * (what a person counts, not UTF-16 units) and control characters, which would let a message
 * forge lines in a log, a header or a chat client.
 *
 * @module
 */

/**
 * Is the code point a control character: C0 (except line feed and tab when `multiline`), DEL, C1,
 * the Unicode line and paragraph separators, or a bidi override that reorders what a reader sees
 * (Trojan Source)? Checked by number rather than a regex of control characters, so the rule reads
 * as what it is.
 */
function isControl(cp: number, multiline: boolean): boolean {
  if (multiline && (cp === 0x0a || cp === 0x09)) return false
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069)
  )
}

/**
 * Does `text` hold a control character? `multiline` allows `\n` and `\t`.
 *
 * @example
 * hasControl('a\u0007b') // true
 */
export function hasControl(text: string, multiline = true): boolean {
  for (const char of text) if (isControl(char.codePointAt(0) ?? 0, multiline)) return true
  return false
}

/**
 * The length in code points, so an emoji counts once.
 *
 * @example
 * codePoints('a😀') // 2
 */
export function codePoints(text: string): number {
  let count = 0
  for (const _ of text) count++
  return count
}

/**
 * Is `value` a string of 1..`max` code points without control characters?
 *
 * @example
 * isCleanText('Invoice paid', 100) // true
 */
export function isCleanText(value: unknown, max: number, multiline = true): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    codePoints(value) <= max &&
    !hasControl(value, multiline)
  )
}

/**
 * The byte length of `text` in UTF-8.
 *
 * @example
 * utf8Bytes('é') // 2
 */
export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}
