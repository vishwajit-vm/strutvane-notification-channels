/**
 * The provider at boot (refusing a half-configured app), the screen, the console commands and
 * the installer through the framework's real installer kit.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { NotificationManagerToken } from '@strutvane/framework'
import { PermissionProviderToken } from '@strutvane/framework/core'
import { runInstaller } from '@strutvane/framework/devkit'
import { describe, expect, it } from 'vitest'
import { ChannelTestNotification, testCommand, vapidCommand } from '../src/commands.ts'
import { CONFIG_PATH, configSource, ENV_VARS, MIGRATIONS } from '../src/install/stubs.ts'
import installerDefault, { installer } from '../src/installer.ts'
import { generateVapidKeys } from '../src/push/keys.ts'
import { preferencesScreen, SCREEN_ID } from '../src/screen.ts'
import { resolveSettings } from '../src/settings.ts'
import { NcFetcherToken } from '../src/tokens.ts'
import { actor, ncApp, receiver, tempDir } from './helpers/app.ts'

/** A fake Twilio auth token (never a real one). */
const FAKE_TOKEN = 't' // trufflehog:ignore

describe('provider boot', () => {
  it('refuses the log SMS driver in production unless allowed on purpose', async () => {
    // The framework wraps a provider's boot error in a ProviderError; the cause is ours.
    await expect(ncApp({ environment: 'production' })).rejects.toMatchObject({
      cause: { code: 'notification_channels_invalid_config' },
    })
    await expect(
      ncApp({ environment: 'production', settings: { sms: { allowLogInProduction: true } } }),
    ).resolves.toBeDefined()
    // Without the sms channel there is nothing to check.
    await expect(
      ncApp({ environment: 'production', settings: { channels: ['slack'] } }),
    ).resolves.toBeDefined()
  })

  it('checks the twilio settings and refuses an unknown driver', async () => {
    await expect(ncApp({ settings: { sms: { driver: 'twilio' } } })).rejects.toThrow(
      /TWILIO_ACCOUNT_SID/,
    )
    await expect(ncApp({ settings: { sms: { driver: 'vonage' } } })).rejects.toThrow(/doesn't ship/)
    const sid = `AC${'a'.repeat(32)}`
    await expect(
      ncApp({
        settings: {
          sms: {
            driver: 'twilio',
            from: '+15550000000',
            twilio: { accountSid: sid, authToken: FAKE_TOKEN },
          },
        },
      }),
    ).resolves.toBeDefined()
  })

  it('refuses tenancy over tables installed without the tenant column', async () => {
    // Installed before tenancy was turned on: every team's choices would be shared.
    await expect(ncApp({ tenancy: true, tablesTenancy: false })).rejects.toMatchObject({
      cause: {
        code: 'notification_channels_invalid_config',
        message: expect.stringMatching(/no tenant_id column/),
      },
    })
    await expect(
      ncApp({ tenancy: true, tablesTenancy: false, engine: 'pglite' }),
    ).rejects.toMatchObject({
      cause: { code: 'notification_channels_invalid_config' },
    })
    await expect(ncApp({ tenancy: true })).resolves.toBeDefined()
  })

  it('honours the test fetcher only in local and testing', async () => {
    const fetcher = (() => Promise.reject(new Error('not reached'))) as never
    await expect(
      ncApp({
        environment: 'production',
        settings: { channels: ['slack'] },
        before: (app) => app.container.value(NcFetcherToken, fetcher),
      }),
    ).rejects.toMatchObject({
      cause: {
        code: 'notification_channels_invalid_config',
        message: expect.stringMatching(/tests only/),
      },
    })
    await expect(
      ncApp({
        settings: { channels: ['slack'] },
        before: (app) => app.container.value(NcFetcherToken, fetcher),
      }),
    ).resolves.toBeDefined()
  })

  it('refuses a bare * host outside local and testing', async () => {
    await expect(
      ncApp({
        environment: 'production',
        settings: { channels: ['slack'], slack: { hosts: ['*'] } },
      }),
    ).rejects.toMatchObject({
      cause: {
        code: 'notification_channels_invalid_config',
        message: expect.stringMatching(/slack\.hosts/),
      },
    })
    await expect(
      ncApp({ environment: 'local', settings: { channels: ['slack'], slack: { hosts: ['*'] } } }),
    ).resolves.toBeDefined()
  })

  it('warns in production about texts to any country and limits counted per process', async () => {
    const twilio = {
      driver: 'twilio',
      from: '+15550000000',
      twilio: { accountSid: `AC${'a'.repeat(32)}`, authToken: FAKE_TOKEN },
    }
    const open = await ncApp({ environment: 'production', settings: { sms: twilio } })
    expect(open.logger.dump()).toContain('SMS may go to any country')
    expect(open.logger.dump()).toContain('counted per process')
    const closed = await ncApp({
      environment: 'production',
      settings: { sms: { ...twilio, allowedCountries: ['+1'] } },
      config: { cache: { default: 'db', stores: { db: { driver: 'database' } } } },
    })
    expect(closed.logger.dump()).not.toContain('SMS may go to any country')
    expect(closed.logger.dump()).not.toContain('counted per process')
    const memory = await ncApp({
      environment: 'production',
      settings: { channels: ['slack'] },
      config: { cache: { default: 'fast', stores: { fast: { driver: 'memory' } } } },
    })
    expect(memory.logger.dump()).toContain('counted per process')
  })

  it('refuses an invalid config at register', async () => {
    await expect(ncApp({ settings: { channels: ['pager'] } })).rejects.toThrow(
      /channels must only hold/,
    )
  })

  it('warns when the tables are missing, and runs with no config at all', async () => {
    const t = await ncApp({ tables: false, settings: null })
    expect(t.logger.dump()).toContain('tables are not in the schema')
  })

  it('serves the preferences screen in the manifest, to users with its permission only', async () => {
    const t = await ncApp({
      before: (app) =>
        app.container.value(PermissionProviderToken, {
          can: async (who: { id: string } | null, permission: string) => ({
            allowed: who?.id === '1' && permission === 'notification_channels.view',
          }),
          filterFor: async () => ({ kind: 'none' }),
        } as never),
    })
    const screensFor = async (id: string) => {
      const { body } = await t.json('GET', '/.well-known/strutvane.json', { actor: actor(id) })
      return JSON.stringify(body)
    }
    const granted = await screensFor('1')
    expect(granted).toContain(SCREEN_ID)
    expect(granted).toContain('/api/_notification-channels/preferences/changes')
    expect(await screensFor('2')).not.toContain(SCREEN_ID)
    expect(
      preferencesScreen(resolveSettings({ permissions: { view: null } }), false),
    ).toBeUndefined()
    expect(preferencesScreen(resolveSettings({ routes: false }), false)).toBeUndefined()
    const tenant = preferencesScreen(resolveSettings({ uiPath: '/settings/alerts' }), true)
    expect(tenant?.audience).toBe('tenant')
    expect(tenant?.permission).toBe('notification_channels.view')
    expect(JSON.stringify(tenant)).toContain('/settings/alerts')
    expect(preferencesScreen(resolveSettings({}), false)?.audience).toBe('any')
  })
})

type Out = { lines: string[] }

function context(
  args: Record<string, unknown>,
  flags: Record<string, unknown>,
  out: Out,
  env: Record<string, string | undefined> = {},
) {
  const push = (text: string) => void out.lines.push(text)
  return {
    args,
    flags,
    services: { env },
    out: { line: push, success: push, info: push, warn: push, raw: push, table: () => undefined },
  } as never
}

describe('commands', () => {
  it('sends a test message through a real channel and prints the outcome, never the route', async () => {
    const hook = await receiver()
    const t = await ncApp({
      settings: {
        channels: ['slack', 'sms'],
        http: { allow: ['127.0.0.1/32'], attempts: 1 },
        slack: { hosts: ['127.0.0.1'] },
      },
    })
    const command = testCommand({
      settings: () => resolveSettings({ channels: ['slack', 'sms'] }),
      manager: () => t.app.make(NotificationManagerToken),
      run: (work) => t.app.run(work),
    })
    const out: Out = { lines: [] }
    const url = `${hook.origin}/services/T0/B0/secret`
    const result = await command.run(context({ channel: 'slack' }, { to: url }, out))
    expect(result).toEqual({ data: { status: 'sent' } })
    expect(out.lines).toEqual(['Sent a test message through slack.'])
    const body = JSON.parse(hook.requests[0]?.body.toString() ?? '{}') as { text: string }
    expect(body.text).toBe('This is a test message from Strutvane.')
    const sms = await command.run(
      context({ channel: 'sms' }, { to: '+15551234567', message: 'Hello' }, out),
    )
    expect(sms).toEqual({ data: { status: 'sent' } })
    // The route can come from an environment variable, out of shell history.
    const fromEnv = await command.run(
      context({ channel: 'slack' }, { 'to-env': 'SLACK_TEST_WEBHOOK' }, out, {
        SLACK_TEST_WEBHOOK: url,
      }),
    )
    expect(fromEnv).toEqual({ data: { status: 'sent' } })
    expect(hook.requests).toHaveLength(2)
    expect(out.lines.join('\n')).not.toContain('secret')
  })

  it('refuses bad input with a hint', async () => {
    const command = testCommand({
      settings: () =>
        resolveSettings({
          channels: ['slack', 'web-push'],
          webPush: { ...generateVapidKeys(), subject: 'mailto:a@example.com' },
        }),
      manager: () => {
        throw new Error('not reached')
      },
      run: (work) => work(),
    })
    const run = (args: Record<string, unknown>, flags: Record<string, unknown>) =>
      command.run(context(args, flags, { lines: [] }))
    await expect(run({ channel: 'pager' }, { to: 'x' })).rejects.toThrow(
      /must be slack, teams, sms or web-push/,
    )
    await expect(run({ channel: 'teams' }, { to: 'x' })).rejects.toThrow(/not enabled/)
    await expect(run({ channel: 'slack' }, {})).rejects.toThrow(/--to \(or --to-env\) is required/)
    await expect(run({ channel: 'slack' }, { to: 'x', 'to-env': 'A' })).rejects.toThrow(/not both/)
    await expect(run({ channel: 'slack' }, { 'to-env': 'lower' })).rejects.toThrow(/must name/)
    await expect(run({ channel: 'slack' }, { 'to-env': 'UNSET_VAR' })).rejects.toThrow(
      /UNSET_VAR is not set/,
    )
    await expect(run({ channel: 'slack' }, { to: 'x', message: 'a\u0000' })).rejects.toThrow(
      /--message/,
    )
    await expect(run({ channel: 'web-push' }, { to: '{nope' })).rejects.toThrow(
      /PushSubscription JSON/,
    )
  }, 30_000)

  it('reports a channel that did not send', async () => {
    const out: Out = { lines: [] }
    const command = testCommand({
      settings: () => resolveSettings({ channels: ['slack'] }),
      manager: () =>
        ({
          route: () => ({}),
          sendNow: async () => ({
            deferred: false,
            reports: [{ channels: [{ channel: 'slack', status: 'skipped', reason: 'no_route' }] }],
          }),
        }) as never,
      run: (work) => work(),
    })
    expect(
      await command.run(context({ channel: 'slack' }, { to: 'https://hooks.slack.com/x' }, out)),
    ).toEqual({
      data: { status: 'skipped', reason: 'no_route' },
    })
    expect(out.lines[0]).toContain('not sent: skipped (no_route)')
  })

  it('prints a fresh VAPID key pair', async () => {
    const out: Out = { lines: [] }
    const result = (await vapidCommand().run(context({}, {}, out))) as {
      data: { publicKey: string }
    }
    expect(out.lines[1]).toMatch(
      /^VAPID_PUBLIC_KEY=[A-Za-z0-9_-]{87}\nVAPID_PRIVATE_KEY=[A-Za-z0-9_-]{43}\n$/,
    )
    expect(out.lines[1]).toContain(result.data.publicKey)
  })

  it('builds the test message for every channel', () => {
    const notification = new ChannelTestNotification({ channel: 'teams', message: 'hi' })
    expect(notification.via()).toEqual(['teams'])
    expect(notification.toSlack().render('production').ok).toBe(true)
    expect(notification.toTeams().render('production').ok).toBe(true)
    expect(notification.toSms().check().ok).toBe(true)
    expect(notification.toWebPush().render('production').ok).toBe(true)
  })
})

const PROVIDERS = `import type { AnyProvider } from '@strutvane/framework'
import { AppServiceProvider } from '../app/providers/app.provider.ts'

const providers: readonly AnyProvider[] = [AppServiceProvider]

export default providers
`

const CONFIG_INDEX = `import type { ConfigFiles } from '@strutvane/framework'
import app from './app.ts'

export default { app } satisfies ConfigFiles
`

function skeleton(tenancy?: string): string {
  const root = tempDir('nc-install-')
  for (const dir of ['bootstrap', 'config', join('database', 'migrations')])
    mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, 'bootstrap', 'providers.ts'), PROVIDERS)
  writeFileSync(join(root, 'config', 'index.ts'), CONFIG_INDEX)
  if (tenancy !== undefined) writeFileSync(join(root, 'config', 'tenancy.ts'), tenancy)
  writeFileSync(join(root, '.env'), 'APP_NAME=Blog\n')
  writeFileSync(join(root, '.env.example'), 'APP_NAME=\n')
  writeFileSync(join(root, 'package.json'), '{ "name": "blog", "private": true }\n')
  return root
}

const read = (root: string, path: string): string => readFileSync(join(root, path), 'utf8')

describe('installer', () => {
  it('writes config, three migrations, env names without values, provider and config entry', async () => {
    expect(installerDefault).toBe(installer)
    const root = skeleton()
    const result = await runInstaller(installer, { projectRoot: root })
    expect(result.committed).toBe(true)
    expect(read(root, CONFIG_PATH)).toBe(configSource([]))
    for (const path of Object.values(MIGRATIONS))
      expect(read(root, path)).not.toContain('t.tenant(')
    const example = read(root, '.env.example')
    for (const { key } of ENV_VARS) expect(example).toMatch(new RegExp(`^${key}=`, 'm'))
    expect(example).toMatch(/^SMS_DRIVER=log$/m)
    expect(example).toMatch(/^VAPID_PRIVATE_KEY=$/m)
    expect(read(root, '.env')).toMatch(/^TWILIO_AUTH_TOKEN=$/m)
    expect(read(root, 'bootstrap/providers.ts')).toContain(
      '@strutvane/notification-channels/provider',
    )
    expect(read(root, 'config/index.ts')).toMatch(/notificationChannels/)
  })

  it("warns when it can't tell whether tenancy is on", async () => {
    const root = skeleton(`export default { enabled: process.env.TENANCY === 'on' }\n`)
    const result = await runInstaller(installer, { projectRoot: root })
    expect(read(root, MIGRATIONS.preferences)).not.toContain('t.tenant(')
    expect(result.messages.map((m) => m.message).join(' ')).toMatch(/can't read.*--tenancy/)
  })

  it('detects tenancy in the JSON-shaped config/tenancy.ts create-strutvane writes (A-16)', async () => {
    // create-strutvane 0.5.7 `tenancyConfig()` for a teams app, byte for byte (quoted keys).
    const root = skeleton(
      '// Teams: each customer company sees only its own data. Isolation: the ORM tenant scope.\n' +
        '// `node strut migrate` and `db:seed` read this file directly, so keep it plain data.\n' +
        '// "resolver": how a request picks its team (the in-app team switcher, or the subdomain).\n' +
        'export default {\n  "enabled": true,\n  "column": "team_id",\n  "resolver": "switcher"\n}\n',
    )
    const result = await runInstaller(installer, { projectRoot: root })
    for (const path of Object.values(MIGRATIONS)) expect(read(root, path)).toContain("'team_id'")
    expect(result.messages.map((m) => m.message).join(' ')).not.toMatch(/can't read/)
    const off = skeleton('export default {\n  "enabled": false,\n  "column": "tenant_id"\n}\n')
    await runInstaller(installer, { projectRoot: off })
    expect(read(off, MIGRATIONS.preferences)).not.toContain('t.tenant(')
  })

  it('adds the tenant column when tenancy is on (comments ignored), or when answered', async () => {
    const root = skeleton(
      `// enabled: true in a comment\nexport default { enabled: true, column: 'team_id' }\n`,
    )
    await runInstaller(installer, { projectRoot: root })
    expect(read(root, MIGRATIONS.preferences)).toContain("'team_id'")
    const off = skeleton(`/* enabled: true */\nexport default { enabled: false }\n`)
    await runInstaller(installer, { projectRoot: off })
    expect(read(off, MIGRATIONS.push)).not.toContain('t.tenant(')
    const answered = skeleton()
    await runInstaller(installer, { projectRoot: answered, answers: { tenancy: true } })
    expect(read(answered, MIGRATIONS.quietHours)).toContain("'tenant_id'")
    // Preferences are per (tenant, user): every unique key starts with the tenant column.
    expect(read(root, MIGRATIONS.preferences)).toContain(
      "['team_id', 'notifiable_type', 'notifiable_id', 'notification_type', 'channel']",
    )
    expect(read(root, MIGRATIONS.quietHours)).toContain(
      "['team_id', 'notifiable_type', 'notifiable_id']",
    )
    expect(read(root, MIGRATIONS.push)).toContain("['team_id', 'endpoint_hash']")
    expect(read(off, MIGRATIONS.push)).toContain("t.unique(['endpoint_hash']")
  })

  it('writes the calling codes it was given, and says so when there are none', async () => {
    const root = skeleton()
    await runInstaller(installer, {
      projectRoot: root,
      answers: { 'allowed-countries': '+91, +44,+91' },
    })
    expect(read(root, CONFIG_PATH)).toContain("allowedCountries: ['+91', '+44'],")
    expect(read(root, CONFIG_PATH)).toContain('builtIns: true,')
    const listed = skeleton()
    await runInstaller(installer, { projectRoot: listed, answers: { allowedCountries: ['+1'] } })
    expect(read(listed, CONFIG_PATH)).toContain("allowedCountries: ['+1'],")
    const none = skeleton()
    const result = await runInstaller(installer, { projectRoot: none })
    expect(result.messages.map((m) => m.message).join(' ')).toMatch(
      /allowedCountries is empty.*--allowed-countries/,
    )
    await expect(
      runInstaller(installer, { projectRoot: skeleton(), answers: { 'allowed-countries': '91' } }),
    ).rejects.toThrow(/calling codes such as \+1/)
  })

  it('stops before writing anything when the app already uses one of its table names', async () => {
    const migration = skeleton()
    writeFileSync(
      join(migration, 'database', 'migrations', '2025_01_01_000000_create_prefs.ts'),
      "export default migration({ up(schema) { schema.create('notification_preferences', () => {}) } })\n",
    )
    await expect(runInstaller(installer, { projectRoot: migration })).rejects.toThrow(
      /create_prefs\.ts already uses the table notification_preferences/,
    )
    expect(() => read(migration, CONFIG_PATH)).toThrow()
    const model = skeleton()
    mkdirSync(join(model, 'app', 'models'), { recursive: true })
    writeFileSync(
      join(model, 'app', 'models', 'push.model.ts'),
      "export default defineModel({ table: 'notification_push_subscriptions' })\n",
    )
    writeFileSync(join(model, 'app', 'models', 'README.md'), "table: 'notification_quiet_hours'\n")
    await expect(runInstaller(installer, { projectRoot: model })).rejects.toThrow(
      /push\.model\.ts already uses the table notification_push_subscriptions/,
    )
    // Unrelated tables and other files are fine.
    const other = skeleton()
    writeFileSync(
      join(other, 'database', 'migrations', '2025_01_01_000000_create_posts.ts'),
      "schema.create('posts', () => {})\n",
    )
    await expect(runInstaller(installer, { projectRoot: other })).resolves.toMatchObject({
      committed: true,
    })
  })

  it('keeps an edited config and existing migrations, and uninstalls without deleting data', async () => {
    const root = skeleton()
    mkdirSync(join(root, 'config'), { recursive: true })
    writeFileSync(join(root, CONFIG_PATH), '// mine\n')
    writeFileSync(join(root, MIGRATIONS.push), '// mine too\n')
    await runInstaller(installer, { projectRoot: root })
    expect(read(root, CONFIG_PATH)).toBe('// mine\n')
    expect(read(root, MIGRATIONS.push)).toBe('// mine too\n')
    const removed = await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
    expect(removed.committed).toBe(true)
    expect(read(root, 'bootstrap/providers.ts')).not.toContain('notification-channels')
    expect(read(root, CONFIG_PATH)).toBe('// mine\n')
  })
})
