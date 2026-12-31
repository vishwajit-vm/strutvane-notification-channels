/**
 * `node strut` finds the `notification-channels:*` commands (package.json `strutvane.commands`,
 * acceptance A-14): the framework's own CLI lists and parses them from an app's `node_modules`;
 * `vapid` runs without an app, and `test` boots the app and runs the command the provider
 * registered.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Application } from '@strutvane/framework'
import { BUILTIN_COMMANDS, type CommandContext, runCli } from '@strutvane/framework/console'
import { describe, expect, it } from 'vitest'
import cliDefault, { ncCliCommands } from '../src/cli.ts'
import { APP_KEY, ncApp, tempDir } from './helpers/app.ts'

const REPO = new URL('..', import.meta.url)
const PACKAGE_JSON = readFileSync(new URL('package.json', REPO), 'utf8')
const NAMES = ['notification-channels:test', 'notification-channels:vapid']

/** The `strutvane.commands` path package.json declares. */
function declaredCommands(): string {
  const manifest: unknown = JSON.parse(PACKAGE_JSON)
  const block =
    typeof manifest === 'object' && manifest !== null && 'strutvane' in manifest
      ? manifest.strutvane
      : undefined
  const path =
    typeof block === 'object' && block !== null && 'commands' in block ? block.commands : undefined
  if (typeof path !== 'string') throw new Error('package.json declares no strutvane.commands')
  return path
}

/**
 * An app with this package installed: the real package.json, and at its declared commands path a
 * module that re-exports `src/cli.ts` (the build of that file is what ships there).
 */
function appWithPackage(): string {
  const root = tempDir('nc-cli-')
  writeFileSync(join(root, 'strutvane.config.ts'), 'export default {}\n')
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'shop',
      private: true,
      dependencies: { '@strutvane/notification-channels': '0.1.1' },
    }),
  )
  const installed = join(root, 'node_modules', '@strutvane', 'notification-channels')
  const entry = join(installed, declaredCommands())
  mkdirSync(dirname(entry), { recursive: true })
  writeFileSync(join(installed, 'package.json'), PACKAGE_JSON)
  writeFileSync(
    entry,
    `export { default } from ${JSON.stringify(new URL('src/cli.ts', REPO).href)}\n`,
  )
  return root
}

async function cli(
  root: string,
  argv: readonly string[],
): Promise<{ code: number; out: string; err: string }> {
  let out = ''
  let err = ''
  const code = await runCli({
    argv,
    cwd: root,
    builtins: BUILTIN_COMMANDS,
    streams: {
      stdout: (text) => {
        out += text
      },
      stderr: (text) => {
        err += text
      },
    },
  })
  return { code, out, err }
}

/** The parts of a command context the commands use; printed lines are collected. */
function context(
  root: string,
  args: Readonly<Record<string, unknown>> = {},
  flags: Readonly<Record<string, unknown>> = {},
): { ctx: CommandContext; lines: string[] } {
  const lines: string[] = []
  const push = (text: string): void => {
    lines.push(text)
  }
  const ctx = {
    args,
    flags,
    services: { env: {} },
    requireProject: () => ({ root, packageJson: {} }),
    out: { line: push, info: push, success: push, warn: push, raw: push, table: () => undefined },
  }
  return { ctx: ctx as unknown as CommandContext, lines }
}

describe('node strut notification-channels:*', () => {
  it('ships the CLI module where package.json says, with every provider command', () => {
    expect(declaredCommands()).toBe('./dist/cli.mjs')
    expect(readFileSync(new URL('tsdown.config.ts', REPO), 'utf8')).toContain("cli: 'src/cli.ts'")
    expect(cliDefault.map((command) => command.name)).toEqual(NAMES)
  })

  it('is listed by the framework CLI from the app’s node_modules, with no load problem', async () => {
    const root = appWithPackage()
    const help = await cli(root, ['help'])
    expect(help.code).toBe(0)
    for (const name of NAMES) expect(help.out).toContain(name)
    expect(help.err).not.toContain('@strutvane/notification-channels')
    const one = await cli(root, ['notification-channels:test', '--help'])
    expect(one.code).toBe(0)
    expect(one.out).toContain('--to-env')
    const vapid = await cli(root, ['notification-channels:vapid'])
    expect(vapid.code).toBe(0)
    expect(vapid.out).toMatch(/^VAPID_PUBLIC_KEY=\S+$/m)
    expect(vapid.out).toMatch(/^VAPID_PRIVATE_KEY=\S+$/m)
  })

  it('runs the command the provider registered, in the booted app', async () => {
    const fx = await ncApp({ settings: { channels: ['sms'] } })
    const test = ncCliCommands({ load: async () => fx.app }).find(
      (command) => command.name === 'notification-channels:test',
    )
    const { ctx, lines } = context(
      tempDir('nc-cli-run-'),
      { channel: 'sms' },
      { to: '+15551234567' },
    )
    expect(await test?.run(ctx)).toEqual({ data: { status: 'sent' } })
    expect(lines).toEqual(['Sent a test message through sms.'])
    // An app it did not boot is left running.
    expect(fx.app.state).toBe('booted')
  })

  it('boots an app it loads, shuts it down afterwards, and says when the provider is missing', async () => {
    const basePath = tempDir('nc-cli-bare-')
    mkdirSync(join(basePath, 'storage', 'logs'), { recursive: true })
    const app = Application.configure({ basePath, env: { APP_ENV: 'testing', APP_KEY } }).create()
    const test = ncCliCommands({ load: async () => app }).find(
      (command) => command.name === 'notification-channels:test',
    )
    const { ctx } = context(basePath, { channel: 'sms' }, { to: '+15551234567' })
    await expect(test?.run(ctx)).rejects.toThrow(/notification channels provider/)
    expect(app.state).toBe('stopped')
  })
})
