/**
 * The `notification-channels:*` commands for `node strut` (package.json `strutvane.commands`).
 *
 * **Why this module exists.** `node strut` finds a package's commands through
 * `strutvane.commands` and parses them before the app boots. On framework 0.5 it never sees the
 * commands a provider adds with `app.addCommand()` (providers only run when the app boots), so
 * without this entry `node strut notification-channels:vapid`, which `.env.example` and the README
 * point to, answered "Unknown command" (acceptance A-14).
 *
 * - `notification-channels:vapid` needs no app: it is exported as it is.
 * - `notification-channels:test` sends through the app's real channels. The command here has the
 *   provider's name, help and flags, so the CLI can list and parse it; when it runs, it boots the
 *   app and runs the command the provider registered (one implementation, with the app's own
 *   settings and services), and always shuts the app down afterwards.
 *
 * @module
 */
import { type Application, loadApplication } from '@strutvane/framework'
import type { AnyCommand, CommandContext, CommandOutcome } from '@strutvane/framework/console'
import { testCommand, vapidCommand } from './commands.ts'
import { NcError } from './errors.ts'

/** How the commands get the app (tests pass a loader that returns an app they built). */
export interface NcCliDeps {
  readonly load: (root: string) => Promise<Application>
}

const DEFAULT_DEPS: NcCliDeps = { load: loadApplication }

/**
 * Stand-in for the definition's settings, manager and runner. Never called: `run` is replaced by
 * one that delegates to the booted app's own command.
 */
function notBooted(): never {
  throw new NcError('notification_channels_not_installed', {
    message: 'This command runs inside a booted app: use node strut.',
  })
}

/** Read through a function so TypeScript does not narrow the state across `await app.boot()`. */
const isBooted = (app: Application): boolean => app.state === 'booted'

/**
 * Run the command named `name` that the app's providers registered, in the booted app.
 *
 * Boots the app unless it is already booted, and shuts down only an app it booted itself.
 *
 * @throws NcError (`notification_channels_not_installed`) when the provider is not registered
 */
async function runRegistered(
  app: Application,
  name: string,
  ctx: CommandContext,
): Promise<CommandOutcome | undefined> {
  const owned = !isBooted(app)
  try {
    if (owned) await app.boot()
    const command = app.commands.find((candidate) => candidate.name === name)
    if (command === undefined)
      throw new NcError('notification_channels_not_installed', {
        message: `${name} needs the notification channels provider, which is not registered.`,
      })
    return await command.run(ctx)
  } finally {
    if (owned && isBooted(app)) await app.shutdown()
  }
}

/**
 * The commands the CLI loads: `notification-channels:test` (booting the app to run) and
 * `notification-channels:vapid`.
 *
 * @example
 * // package.json: "strutvane": { "commands": "./dist/cli.mjs" }
 * export default ncCliCommands()
 */
export function ncCliCommands(deps: NcCliDeps = DEFAULT_DEPS): readonly AnyCommand[] {
  const test = testCommand({ settings: notBooted, manager: notBooted, run: notBooted })
  return [
    {
      ...test,
      run: async (ctx: CommandContext) =>
        runRegistered(await deps.load(ctx.requireProject().root), test.name, ctx),
    },
    vapidCommand(),
  ]
}

/** The commands `node strut` loads (its default export). */
const commands: readonly AnyCommand[] = ncCliCommands()

export default commands
