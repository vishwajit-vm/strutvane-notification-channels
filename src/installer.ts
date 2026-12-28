/**
 * `node strut install:notification-channels`: writes `config/notification-channels.ts` and the
 * three migrations (each only when missing), adds the `.env` keys (names only in `.env.example`),
 * and lists the provider and the config. Installing twice changes nothing; uninstalling keeps the
 * files, the tables and the `.env` values (they may hold the only copy of a key).
 *
 * With tenancy on (`config/tenancy.ts`, or `--tenancy`), every table gets the tenant column, so
 * the ORM scopes it and PostgreSQL applies row-level security (ADR-0007).
 *
 * @module
 */
import type { DevkitInstallContext, DevkitInstaller } from '@strutvane/framework/devkit'
import {
  CONFIG_PATH,
  CONFIG_SOURCE,
  ENV_VARS,
  MIGRATIONS,
  migrationSources,
} from './install/stubs.ts'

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
    await writeOnce(ctx, CONFIG_PATH, CONFIG_SOURCE)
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
