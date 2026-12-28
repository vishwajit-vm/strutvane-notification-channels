/**
 * `node strut install:notification-channels`: writes `config/notification-channels.ts` and the
 * three migrations (each only when missing), adds the `.env` keys (names only in `.env.example`),
 * and lists the provider and the config. Installing twice changes nothing; uninstalling keeps the
 * files, the tables and the `.env` values (they may hold the only copy of a key).
 *
 * With tenancy on (`config/tenancy.ts`, or `--tenancy`), every table gets the tenant column, so
 * the ORM scopes it and PostgreSQL applies row-level security (ADR-0007).
 *
 * - **Calling codes:** `--allowed-countries=+91,+44` fills `sms.allowedCountries` (a toll-fraud
 *   backstop); without it the list is empty and the installer says how to set it.
 * - **Taken table names:** when one of the app's own migrations or models already uses one of the
 *   three table names, the installer stops before writing anything (two owners of one table would
 *   corrupt each other's rows).
 *
 * @module
 */

import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { DevkitInstallContext, DevkitInstaller } from '@strutvane/framework/devkit'
import {
  CONFIG_PATH,
  configSource,
  ENV_VARS,
  MIGRATIONS,
  migrationSources,
} from './install/stubs.ts'
import { PREFERENCES_TABLE, PUSH_TABLE, QUIET_HOURS_TABLE } from './names.ts'
import { isCallingCode } from './settings.ts'

const TABLES = [PREFERENCES_TABLE, QUIET_HOURS_TABLE, PUSH_TABLE] as const

const PROVIDER = {
  specifier: '@strutvane/notification-channels/provider',
  name: 'NotificationChannelsServiceProvider',
}
const CONFIG = { specifier: './notification-channels.ts', name: 'notificationChannels' }

/**
 * The installer.
 *
 * @example
 * // package.json "strutvane": { "installer": "./dist/installer.mjs" }
 */
export const installer: DevkitInstaller = {
  name: '@strutvane/notification-channels',
  description: 'Notification channels: config, .env keys, three migrations and provider',
  async install(ctx: DevkitInstallContext): Promise<void> {
    await refuseTakenTables(ctx)
    const countries = callingCodes(ctx.answers)
    await writeOnce(ctx, CONFIG_PATH, configSource(countries))
    if (countries.length === 0)
      ctx.log.warn(
        'sms.allowedCountries is empty, so texts may go to any country. List the calling codes you text in config/notification-channels.ts (or install with --allowed-countries=+1,+44).',
      )
    const { tenancy, column, unsure } = await tenancyOf(ctx)
    if (unsure)
      ctx.log.warn(
        "config/tenancy.ts sets enabled from code this installer can't read, so it assumed tenancy is off. If teams are on, run install:notification-channels --tenancy before migrating (the app refuses to boot with tables that lack the tenant column).",
      )
    const sources = migrationSources(tenancy, column)
    let wrote = false
    for (const [name, path] of Object.entries(MIGRATIONS) as [keyof typeof MIGRATIONS, string][]) {
      if (await ctx.fs.exists(path)) continue
      await ctx.fs.write(path, sources[name])
      wrote = true
    }
    if (wrote)
      ctx.log.info(
        tenancy
          ? `Tenancy is on: the notification tables get the tenant column ${column} (and row-level security on PostgreSQL).`
          : 'Tenancy is off: preferences are per user across the app. If the app has teams, run install:notification-channels --tenancy before migrating.',
      )
    await ctx.env.add('Notification channels', ENV_VARS)
    await ctx.app.addProvider(PROVIDER)
    await ctx.app.addConfig(CONFIG)
    ctx.log.info('Run `node strut migrate` to create the notification tables.')
    ctx.log.info(
      'Route notifications with routeNotificationForSlack/Teams/Sms() on your notifiable and toSlack/Teams/Sms/WebPush() on your notifications; list the types users may switch in config/notification-channels.ts.',
    )
  },
  async uninstall(ctx: DevkitInstallContext): Promise<void> {
    await ctx.app.removeProvider(PROVIDER)
    await ctx.app.removeConfig(CONFIG)
    ctx.log.info(
      `Kept ${CONFIG_PATH}, the migrations, the tables and the .env values. Remove them yourself if you no longer need them.`,
    )
  },
}

export default installer

async function writeOnce(ctx: DevkitInstallContext, path: string, source: string): Promise<void> {
  if (await ctx.fs.exists(path)) ctx.log.info(`${path} exists; kept as it is.`)
  else await ctx.fs.write(path, source)
}

/** Tenancy from `--tenancy`, else `config/tenancy.ts` (comments stripped before reading it). */
async function tenancyOf(
  ctx: DevkitInstallContext,
): Promise<{ readonly tenancy: boolean; readonly column: string; readonly unsure: boolean }> {
  const exists = await ctx.fs.exists('config/tenancy.ts')
  const code = exists
    ? (await ctx.fs.read('config/tenancy.ts'))
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:'"])\/\/.*$/gm, '$1')
    : ''
  const column = /\bcolumn\s*:\s*['"]([a-z][a-z0-9_]{0,62})['"]/.exec(code)?.[1] ?? 'tenant_id'
  const answer = ctx.answers['tenancy']
  if (typeof answer === 'boolean') return { tenancy: answer, column, unsure: false }
  const literal = /\benabled\s*:\s*(true|false)\b/.exec(code)?.[1]
  return {
    tenancy: literal === 'true',
    column,
    unsure: literal === undefined && /\benabled\s*:/.test(code),
  }
}

/**
 * The calling codes from `--allowed-countries` (comma-separated, or a list), checked.
 *
 * @throws TypeError when one isn't a calling code such as +1 or +44
 */
function callingCodes(answers: Readonly<Record<string, unknown>>): readonly string[] {
  const raw = answers['allowed-countries'] ?? answers['allowedCountries']
  if (raw === undefined || raw === true || raw === '') return []
  const list = (Array.isArray(raw) ? raw : String(raw).split(','))
    .map((item) => String(item).trim())
    .filter((item) => item !== '')
  const bad = list.filter((item) => !isCallingCode(item))
  if (bad.length > 0)
    throw new TypeError(
      `--allowed-countries takes calling codes such as +1,+44 (got ${bad.length} that aren't).`,
    )
  return [...new Set(list)]
}

/**
 * Stop when an app migration (other than ours) creates, or a model maps, one of the package's
 * tables. Reads only `database/migrations` and `app/models`.
 *
 * @throws Error naming the table and the file, with the fix
 */
async function refuseTakenTables(ctx: DevkitInstallContext): Promise<void> {
  const ours = new Set<string>(Object.values(MIGRATIONS))
  const checks: readonly [string, (table: string) => RegExp][] = [
    [
      'database/migrations',
      (table) => new RegExp(`\\.create(?:Table)?\\(\\s*['"\`]${table}['"\`]`),
    ],
    ['app/models', (table) => new RegExp(`\\btable\\s*:\\s*['"\`]${table}['"\`]`)],
  ]
  for (const [folder, pattern] of checks) {
    for (const path of await sourceFiles(ctx.projectRoot, folder)) {
      if (ours.has(path)) continue
      const code = await ctx.fs.read(path)
      const table = TABLES.find((name) => pattern(name).test(code))
      if (table !== undefined)
        throw new Error(
          `${path} already uses the table ${table}, which @strutvane/notification-channels creates. Rename your table (or remove the file if it is an old copy of this package's migration), then run the install again.`,
        )
    }
  }
}

/** The `.ts`/`.js` files directly in `folder` (project-relative POSIX paths), none when it is missing. */
async function sourceFiles(root: string, folder: string): Promise<readonly string[]> {
  try {
    const names = await readdir(join(root, folder))
    return names
      .filter((name) => /\.(?:[cm]?ts|[cm]?js)$/.test(name))
      .sort()
      .map((name) => `${folder}/${name}`)
  } catch {
    return []
  }
}
