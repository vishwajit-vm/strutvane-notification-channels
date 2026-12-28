/**
 * The console commands:
 *
 * - `node strut notification-channels:test <channel> --to=<route> [--message=]`: send a test
 *   message through the real channel (route, limits, SSRF guard, provider), so a webhook URL or
 *   Twilio setup can be checked before a real notification needs it. Prints the outcome, never the
 *   route.
 * - `node strut notification-channels:vapid`: print a fresh VAPID key pair for `.env`. Printed,
 *   not written: the private key is a secret the developer places, and an existing key must never
 *   be replaced silently (every browser subscribed with it would stop receiving pushes).
 *
 * @module
 */
import { type AnyNotification, Notification, type NotificationManager } from '@strutvane/framework'
import type { AnyCommand } from '@strutvane/framework/console'
import { defineCommand } from '@strutvane/framework/console'
import { NcError } from './errors.ts'
import { SlackMessage } from './messages/slack.ts'
import { SmsMessage } from './messages/sms.ts'
import { TeamsMessage } from './messages/teams.ts'
import { WebPushMessage } from './messages/web-push.ts'
import { isPackageChannel, type PackageChannel } from './names.ts'
import { generateVapidKeys } from './push/keys.ts'
import type { NcSettings } from './settings.ts'
import { isCleanText } from './text.ts'

/** The test notification's data. */
type TestData = { readonly channel: string; readonly message: string }

/**
 * The notification `notification-channels:test` sends: one message per channel.
 *
 * @example
 * await manager.sendNow(manager.route('slack', url), new ChannelTestNotification({ channel: 'slack', message: 'Hi' }))
 */
export class ChannelTestNotification extends Notification<TestData> {
  static override readonly type: string = 'notification-channels.test'

  via(): readonly string[] {
    return [this.data.channel]
  }

  toSlack(): SlackMessage {
    return new SlackMessage(this.data.message).header('Strutvane test').section(this.data.message)
  }

  toTeams(): TeamsMessage {
    return new TeamsMessage('Strutvane test').text(this.data.message)
  }

  toSms(): SmsMessage {
    return new SmsMessage(this.data.message)
  }

  toWebPush(): WebPushMessage {
    return new WebPushMessage('Strutvane test').body(this.data.message).tag('strutvane-test')
  }
}

/**
 * What the test command needs.
 *
 * @example
 * testCommand({ settings: () => settings, manager: () => app.make(NotificationManagerToken), run: (work) => app.run(work) })
 */
export interface TestCommandOptions {
  readonly settings: () => NcSettings
  readonly manager: () => NotificationManager
  readonly run: <T>(work: () => Promise<T>) => Promise<T>
}

function usage(message: string, hint: string): NcError {
  return new NcError('notification_channels_invalid_config', { message, hint })
}

/**
 * `notification-channels:test`.
 *
 * @example
 * app.addCommand(testCommand(options))
 */
export function testCommand(options: TestCommandOptions): AnyCommand {
  return defineCommand({
    name: 'notification-channels:test',
    description: 'Send a test message through a notification channel',
    details:
      'Sends through the real channel: host allow-list, SSRF guard, rate limit and provider. The route is a webhook URL (slack, teams), an E.164 number (sms) or a PushSubscription JSON (web-push). The outcome is printed; the route never is.',
    args: {
      channel: { required: true, description: 'slack, teams, sms or web-push' },
    },
    flags: {
      to: {
        type: 'string',
        description: 'The route: webhook URL, phone number or subscription JSON',
      },
      'to-env': {
        type: 'string',
        description:
          'The name of an environment variable holding the route (keeps a webhook URL out of shell history)',
      },
      message: { type: 'string', description: 'The text (default: a short test text)' },
    },
    examples: [
      'node strut notification-channels:test slack --to=https://hooks.slack.com/services/T000/B000/XXXX',
      'node strut notification-channels:test sms --to=+15551234567 --message="Hello"',
      'SLACK_TEST_WEBHOOK=… node strut notification-channels:test slack --to-env=SLACK_TEST_WEBHOOK',
    ],
    async run(ctx) {
      const channel = ctx.args.channel
      const hint = 'See node strut notification-channels:test --help.'
      if (typeof channel !== 'string' || !isPackageChannel(channel))
        throw usage('<channel> must be slack, teams, sms or web-push.', hint)
      if (!options.settings().channels.includes(channel))
        throw usage(
          `The ${channel} channel is not enabled.`,
          'Add it to channels in config/notification-channels.ts.',
        )
      const to = routeArgument(ctx.flags.to, ctx.flags['to-env'], ctx.services.env, hint)
      const message = ctx.flags.message ?? 'This is a test message from Strutvane.'
      if (!isCleanText(message, 500))
        throw usage('--message must be plain text of at most 500 characters.', hint)
      const route = routeFor(channel, to, hint)
      const result = await options.run(async () => {
        const manager = options.manager()
        const notification: AnyNotification = new ChannelTestNotification({ channel, message })
        return manager.sendNow(manager.route(channel, route), notification)
      })
      const outcome = result.reports[0]?.channels[0]
      if (outcome?.status === 'sent') {
        ctx.out.success(`Sent a test message through ${channel}.`)
        return { data: { status: 'sent' } }
      }
      ctx.out.warn(
        `The test message was not sent: ${outcome?.status ?? 'no result'}${outcome?.reason === undefined ? '' : ` (${outcome.reason})`}. The app log (module notification-channels) has the details.`,
      )
      return { data: { status: outcome?.status ?? 'unknown', reason: outcome?.reason ?? null } }
    },
  })
}

/**
 * The route from `--to`, or from the variable `--to-env` names (exactly one of them). A webhook URL
 * is a secret: on the command line it lands in shell history and the process list.
 */
function routeArgument(
  to: string | undefined,
  toEnv: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  hint: string,
): string {
  if (to !== undefined && toEnv !== undefined) throw usage('Give --to or --to-env, not both.', hint)
  if (toEnv !== undefined) {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(toEnv))
      throw usage('--to-env must name an environment variable such as SLACK_TEST_WEBHOOK.', hint)
    const value = env[toEnv]
    if (value === undefined || value === '') throw usage(`${toEnv} is not set.`, hint)
    return value
  }
  if (typeof to !== 'string' || to === '') throw usage('--to (or --to-env) is required.', hint)
  return to
}

function routeFor(channel: PackageChannel, to: string, hint: string): unknown {
  if (channel !== 'web-push') return to
  try {
    return JSON.parse(to) as unknown
  } catch {
    throw usage('For web-push, --to must be a PushSubscription JSON (subscription.toJSON()).', hint)
  }
}

/**
 * `notification-channels:vapid`.
 *
 * @example
 * app.addCommand(vapidCommand())
 */
export function vapidCommand(): AnyCommand {
  return defineCommand({
    name: 'notification-channels:vapid',
    description: 'Print a new VAPID key pair for web push',
    details:
      'Copy both lines into .env (never commit them). Changing the keys later stops pushes to every browser subscribed with the old public key, until it subscribes again.',
    args: {},
    flags: {},
    examples: ['node strut notification-channels:vapid'],
    async run(ctx) {
      const keys = generateVapidKeys()
      ctx.out.info('Add these to .env (keep the private key secret):')
      ctx.out.raw(`VAPID_PUBLIC_KEY=${keys.publicKey}\nVAPID_PRIVATE_KEY=${keys.privateKey}\n`)
      return { data: { publicKey: keys.publicKey } }
    },
  })
}
