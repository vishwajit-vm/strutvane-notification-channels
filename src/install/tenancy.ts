/**
 * Does the app have teams, and which column holds the tenant? Read from `config/tenancy.ts` as
 * **text**, never run: an installer must not execute app code.
 *
 * The reading is the framework's own (`make:migration` and the other generators, framework
 * `console/make/app-tenancy.ts`, which 0.5.9 does not export), so the installer and the
 * generators always agree:
 *
 * - comments are dropped first, so a comment that mentions `enabled: true` never counts;
 * - `enabled: true` or `enabled: false`, with the key bare or quoted: the create-strutvane
 *   installer writes the file as JSON (`"enabled": true`), which 0.1.0 did not recognise, so a
 *   teams app got tables without the tenant column (acceptance A-16);
 * - `column: '<name>'` (key bare or quoted) names the tenant column, `tenant_id` by default.
 *
 * @module
 */

/** The tenant column when `config/tenancy.ts` names none (the framework's `t.tenant()` default). */
export const DEFAULT_TENANT_COLUMN = 'tenant_id'

/** What the text of a `config/tenancy.ts` says. */
export interface TenancyText {
  /** `true` / `false` when written plainly; `undefined` when absent or computed in code. */
  readonly enabled: boolean | undefined
  /** The tenant column. */
  readonly column: string
  /** `enabled` is set, but by code (`env.bool('TEAMS')`), so the text cannot say which. */
  readonly computed: boolean
}

const ENABLED_KEY = /["'`]?enabled["'`]?\s*:/
const ENABLED = /["'`]?enabled["'`]?\s*:\s*(true|false)\b/
const COLUMN = /["'`]?column["'`]?\s*:\s*(["'`])([a-z_][a-z0-9_]{0,62})\1/

/**
 * TypeScript source without its comments: block comments, and line comments that start a line or
 * follow whitespace (so a `//` inside a quoted URL is kept).
 *
 * @example
 * withoutComments('a // note\nb') // 'a \nb'
 */
export function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1')
}

/**
 * Read the text of a `config/tenancy.ts`.
 *
 * @example
 * readTenancy('export default {\n  "enabled": true,\n  "column": "tenant_id"\n}')
 * // { enabled: true, column: 'tenant_id', computed: false }
 * readTenancy('export default { enabled: env.bool("TEAMS") }')
 * // { enabled: undefined, column: 'tenant_id', computed: true }
 */
export function readTenancy(source: string): TenancyText {
  const code = withoutComments(source)
  const enabled = ENABLED.exec(code)?.[1]
  return {
    enabled: enabled === undefined ? undefined : enabled === 'true',
    column: COLUMN.exec(code)?.[2] ?? DEFAULT_TENANT_COLUMN,
    computed: enabled === undefined && ENABLED_KEY.test(code),
  }
}
