/**
 * `NotificationChannelsServiceProvider`: adds the channels, the preference centre API, the screen,
 * the commands and the messages to an app. Listed in `bootstrap/providers.ts` by
 * `node strut install:notification-channels`.
 *
 * Connections used (hub `docs/17-integration-map.md`): container tokens
 * (`NotificationChannelRegistryToken` to add channels, `NotificationQueueToken` and
 * `NotificationManagerToken` for quiet-hours deferral, `RateLimitStoreToken`, `ScreenRegistryToken`,
 * `PermissionProviderToken`, `LoggerToken`, `ClockToken`, and this package's own), HTTP routes,
 * console commands and the manifest (the screen).
 *
 * Boot refuses a setup that would fail quietly later: the `log` SMS driver in production (unless
 * `sms.allowLogInProduction`), Twilio without credentials, an unknown SMS driver with no provider
 * bound, web push without a valid VAPID pair.
 *
 * @module
 */

import { randomBytes } from 'node:crypto'
import type { ChannelFactoryContext } from '@strutvane/framework'
import {
  type Application,
  type CacheStore,
  KeyringToken,
  MemoryCacheStore,
  type NotificationChannel,
  NotificationChannelRegistryToken,
  type NotificationManager,
  NotificationManagerToken,
  type NotificationQueue,
  NotificationQueueToken,
  RateLimitStoreToken,
  ServiceProvider,
} from '@strutvane/framework'
import {
  ClockToken,
  type Container,
  LoggerToken,
  PermissionProviderToken,
  ScreenRegistryToken,
  systemClock,
} from '@strutvane/framework/core'
import { QueueManagerToken } from '@strutvane/framework/queue'
import { type ChannelDeps, packageChannel } from './channels/pipeline.ts'
import { smsSpec } from './channels/sms.ts'
import { webPushSpec } from './channels/web-push.ts'
import { slackSpec, teamsSpec } from './channels/webhook.ts'
import { testCommand, vapidCommand } from './commands.ts'
import { configError } from './errors.ts'
import { isLocalEnvironment } from './hosts.ts'
import { createHandlers, type NcHandlers } from './http/handlers.ts'
import { Transport } from './http/transport.ts'
import { MESSAGES_EN, typeLabels } from './messages.ts'
import { CONFIG_KEY, LOG_MODULE, PACKAGE_NAME, type PackageChannel, TABLES } from './names.ts'
import { Deferral, DeferralBudget, type DelayingQueues } from './preferences/deferral.ts'
import { PreferenceGate } from './preferences/gate.ts'
import { hasColumn, tableExists } from './preferences/orm.ts'
import { PreferenceStore } from './preferences/store.ts'
import { ChannelRateLimiter } from './rate-limit.ts'
import { preferencesScreen } from './screen.ts'
import { SentLedger } from './sent.ts'
import { checkForEnvironment, checkTwilio, type NcSettings, resolveSettings } from './settings.ts'
import { LogSmsProvider } from './sms/log-provider.ts'
import type { SmsProvider } from './sms/provider.ts'
import { TwilioSmsProvider } from './sms/twilio-provider.ts'
import {
  NcFetcherToken,
  NcSettingsToken,
  PreferenceGateToken,
  PreferenceStoreToken,
  SmsProviderToken,
} from './tokens.ts'

export {
  NcFetcherToken,
  NcSettingsToken,
  PreferenceGateToken,
  PreferenceStoreToken,
  SmsProviderToken,
} from './tokens.ts'

/**
 * The provider.
 *
 * @example
 * // bootstrap/providers.ts
 * import NotificationChannelsServiceProvider from '@strutvane/notification-channels/provider'
 * export default [NotificationChannelsServiceProvider]
 */
export class NotificationChannelsServiceProvider extends ServiceProvider {
  #settings: NcSettings | undefined
  #deps: ChannelDeps | undefined
  #sms: SmsProvider | undefined
  #secrets: readonly Uint8Array[] | undefined

  /** The resolved settings (after `register()`). */
  get settings(): NcSettings | undefined {
    return this.#settings
  }

  override register(app: Application): void {
    const repository = app.configRepository
    const settings = resolveSettings(
      repository.has(CONFIG_KEY) ? repository.get(CONFIG_KEY) : undefined,
    )
    this.#settings = settings
    const store = new PreferenceStore()
    const gate = new PreferenceGate(store, settings, () => app.make(ClockToken))
    app.container.value(NcSettingsToken, settings)
    app.container.value(PreferenceStoreToken, store)
    app.container.value(PreferenceGateToken, gate)

    const registry = app.make(NotificationChannelRegistryToken)
    for (const name of settings.channels)
      registry.extend(name, (context) => channelFor(name, this.#depsFor(app, context, store, gate)))

    if (settings.routes) {
      let handlers: NcHandlers | undefined
      const ready = (): NcHandlers => {
        handlers ??= createHandlers({
          store,
          settings,
          logger: app.make(LoggerToken).child({ module: LOG_MODULE }),
          tenancy: tenancyOn(app),
          environment: app.environment,
          permissions: () =>
            app.container.has(PermissionProviderToken)
              ? app.make(PermissionProviderToken)
              : undefined,
          rateStore: () => rateStore(app.container),
        })
        return handlers
      }
      app.addRoutes(
        (router) => {
          router
            .get('/preferences', (ctx) => ready().preferences(ctx))
            .name('notification-channels.preferences')
          router
            .put('/preferences', (ctx) => ready().setPreferences(ctx))
            .name('notification-channels.preferences.update')
          router
            .delete('/preferences', (ctx) => ready().clearPreferences(ctx))
            .name('notification-channels.preferences.clear')
          router
            .get('/preferences/changes', (ctx) => ready().changes(ctx))
            .name('notification-channels.preferences.changes')
          router
            .get('/quiet-hours', (ctx) => ready().quietHours(ctx))
            .name('notification-channels.quiet-hours')
          router
            .put('/quiet-hours', (ctx) => ready().setQuietHours(ctx))
            .name('notification-channels.quiet-hours.update')
          router
            .delete('/quiet-hours', (ctx) => ready().clearQuietHours(ctx))
            .name('notification-channels.quiet-hours.clear')
          router
            .get('/push-subscriptions', (ctx) => ready().subscriptions(ctx))
            .name('notification-channels.push.index')
          router
            .post('/push-subscriptions', (ctx) => ready().subscribe(ctx))
            .name('notification-channels.push.store')
          router
            .post('/push-subscriptions/forget', (ctx) => ready().forgetBrowser(ctx))
            .name('notification-channels.push.forget')
          router
            .delete('/push-subscriptions/{id}', (ctx) => ready().unsubscribe(ctx))
            .name('notification-channels.push.destroy')
          router
            .get('/web-push/key', (ctx) => ready().vapidKey(ctx))
            .name('notification-channels.push.key')
        },
        { prefix: settings.path, group: 'api' },
      )
    }

    app.addMessages(MESSAGES_EN, typeLabels(settings))
    app.addCommand(
      testCommand({
        settings: () => settings,
        manager: () => app.make(NotificationManagerToken),
        run: (work) => app.run(work),
      }),
    )
    app.addCommand(vapidCommand())
  }

  override boot(app: Application): void {
    const settings = this.#settings ?? resolveSettings(undefined)
    const logger = app.make(LoggerToken).child({ module: LOG_MODULE })
    checkForEnvironment(settings, app.environment)
    this.#secrets ??= rateSecrets(app)
    if (settings.channels.includes('sms') && !app.container.has(SmsProviderToken)) {
      const driver = settings.sms.driver
      if (driver === 'log') {
        if (app.environment === 'production' && !settings.sms.allowLogInProduction)
          throw configError(
            'SMS_DRIVER is log in production, so no text would ever be sent. Set SMS_DRIVER=twilio (or bind SmsProviderToken), or set sms.allowLogInProduction to true on purpose.',
          )
      } else if (driver === 'twilio') {
        checkTwilio(settings.sms.twilio, settings.sms.from)
        if (app.environment === 'production' && settings.sms.allowedCountries.length === 0)
          logger.warn('notification-channels: SMS may go to any country', {
            hint: "List the calling codes you text in sms.allowedCountries (for example ['+1']): a toll-fraud backstop.",
          })
      } else
        throw configError(
          `SMS_DRIVER is "${driver}", which this package doesn't ship. Use log or twilio, or bind your provider to SmsProviderToken in a service provider.`,
        )
    }
    if (app.container.has(ScreenRegistryToken)) {
      const registration = preferencesScreen(settings, tenancyOn(app))
      if (registration !== undefined)
        app.make(ScreenRegistryToken).for(PACKAGE_NAME).add(registration)
    }
    const local = isLocalEnvironment(app.environment)
    if (!local && app.container.has(NcFetcherToken))
      throw configError(
        `NcFetcherToken is bound while APP_ENV is ${app.environment}. It replaces the SSRF guard and is for tests only (local, testing); remove the binding.`,
      )
    if (!local && perProcessLimits(app))
      logger.warn('notification-channels: rate limits are counted per process', {
        hint: 'The cache store is memory, so each worker counts alone. Use a shared cache (database or Redis) in config/cache.ts.',
      })
    const missing = TABLES.filter((table) => !tableExists(table))
    if (tenancyOn(app)) {
      // A table migrated before tenancy was turned on has no tenant column, and the ORM would then
      // share one user's choices and browsers across every team with the same user id. Refuse.
      const column = tenantColumn(app)
      const shared = TABLES.filter((table) => !missing.includes(table) && !hasColumn(table, column))
      if (shared.length > 0)
        throw configError(
          `Tenancy is on, but ${shared.join(', ')} ${shared.length === 1 ? 'has' : 'have'} no ${column} column, so preferences and push subscriptions would be shared across teams. Add a migration that adds t.tenant() to ${shared.length === 1 ? 'it' : 'them'}, or run install:notification-channels --tenancy before migrating.`,
        )
    }
    if (missing.length > 0)
      logger.warn('notification-channels: tables are not in the schema', {
        tables: missing.join(', '),
        hint: 'Run node strut migrate (node strut install:notification-channels writes the migrations).',
      })
  }

  /** The shared channel dependencies, built on the first channel's first use (after boot). */
  #depsFor(
    app: Application,
    context: ChannelFactoryContext,
    store: PreferenceStore,
    gate: PreferenceGate,
  ): ChannelDeps {
    if (this.#deps !== undefined) return this.#deps
    const settings = this.#settings ?? resolveSettings(undefined)
    const container = context.container
    const logger = context.logger.child({ module: LOG_MODULE })
    const transport = new Transport({
      logger,
      timeoutMs: settings.http.timeoutMs,
      attempts: settings.http.attempts,
      allow: settings.http.allow,
      ...(container.has(NcFetcherToken) && isLocalEnvironment(context.environment)
        ? { fetcher: container.make(NcFetcherToken) }
        : {}),
    })
    const now = (): number => context.clock.now()
    this.#secrets ??= rateSecrets(app)
    const secrets = this.#secrets
    const [current = randomBytes(32)] = secrets
    const limiter = new ChannelRateLimiter(() => rateStore(container), current)
    const appUrl: unknown = app.configRepository.has('app.url')
      ? app.configRepository.get('app.url')
      : undefined
    this.#deps = {
      settings,
      transport,
      limiter,
      gate,
      deferral: new Deferral({
        queue: (): NotificationQueue | undefined =>
          container.has(NotificationQueueToken)
            ? container.make(NotificationQueueToken)
            : undefined,
        manager: (): NotificationManager => app.make(NotificationManagerToken),
        queues: () => delayingQueues(container),
        now,
        budget: new DeferralBudget(
          () => rateStore(container),
          (value) => limiter.subject(value),
        ),
      }),
      ledger: new SentLedger(() => rateStore(container), secrets),
      store,
      sms: () => {
        this.#sms ??= container.has(SmsProviderToken)
          ? container.make(SmsProviderToken)
          : settings.sms.driver === 'twilio'
            ? new TwilioSmsProvider(
                settings.sms.twilio,
                transport,
                undefined,
                settings.sms.retryAfterWrite,
              )
            : new LogSmsProvider(logger)
        return this.#sms
      },
      logger,
      now,
      environment: context.environment,
      appUrl: typeof appUrl === 'string' && appUrl !== '' ? appUrl : undefined,
    }
    return this.#deps
  }
}

export default NotificationChannelsServiceProvider

/** The framework channel for one of this package's channel names. */
function channelFor(name: PackageChannel, deps: ChannelDeps): NotificationChannel {
  switch (name) {
    case 'slack':
      return packageChannel(slackSpec(deps), deps)
    case 'teams':
      return packageChannel(teamsSpec(deps), deps)
    case 'sms':
      return packageChannel(smsSpec(deps), deps)
    case 'web-push':
      return packageChannel(webPushSpec(deps), deps)
  }
}

/** One fallback store per container when the app bound none (tests, a bare kernel). */
const fallbackStores = new WeakMap<Container, CacheStore>()

/** The app's rate-limit store, or an in-memory one when none is bound. */
function rateStore(container: Container): CacheStore {
  if (container.has(RateLimitStoreToken)) return container.make(RateLimitStoreToken)
  let store = fallbackStores.get(container)
  if (store === undefined) {
    store = new MemoryCacheStore({
      clock: container.has(ClockToken) ? container.make(ClockToken) : systemClock,
    })
    fallbackStores.set(container, store)
  }
  return store
}

/**
 * The keys the recipient, deferral and sent-pair hashes are made with, current first: the keyring's
 * subkeys for `notification-channels.rate-limit`, so every worker hashes a number the same way and
 * no app key reaches the cache. Counters use the current key only (a rotation starts the windows
 * again); the sent record is also read under the earlier ones. Without a keyring (only a bare
 * kernel) boot fails, except in `testing`, where a random key per process is enough.
 */
function rateSecrets(app: Application): readonly Uint8Array[] {
  if (app.container.has(KeyringToken)) {
    const keys = app.make(KeyringToken).deriveAll('notification-channels.rate-limit')
    if (keys.length > 0) return keys
  }
  if (app.environment === 'testing') return [randomBytes(32)]
  throw configError(
    "No app keyring is bound, so phone numbers can't be counted under a keyed hash. Set APP_KEY (node strut key:generate).",
  )
}

/** The queue connections as a deferral sees them, or `undefined` without a queue manager. */
function delayingQueues(container: Container): DelayingQueues | undefined {
  if (!container.has(QueueManagerToken)) return undefined
  const manager = container.make(QueueManagerToken)
  return {
    defaultConnection: manager.defaultConnection,
    keepsDelayedJobs(name: string): boolean {
      try {
        // The sync connection has no driver: it runs a job at dispatch and can't delay it.
        return manager.connection(name).driver !== undefined
      } catch {
        return false
      }
    },
  }
}

/**
 * Are the rate limits counted per process? The rate-limit store is the app's default cache store,
 * or memory when there is none; a memory store is per process (RFC-0038 §11 gap 12: the framework
 * can't say which store it bound, so this reads the cache config).
 */
function perProcessLimits(app: Application): boolean {
  const repository = app.configRepository
  const cache: unknown = repository.has('cache') ? repository.get('cache') : undefined
  if (typeof cache !== 'object' || cache === null) return true
  const { default: name = 'memory', stores } = cache as {
    readonly default?: unknown
    readonly stores?: Readonly<Record<string, { readonly driver?: unknown } | undefined>>
  }
  if (typeof name !== 'string') return true
  const driver = stores?.[name]?.driver ?? (name === 'memory' ? 'memory' : undefined)
  return driver === 'memory'
}

/** Does the app use tenancy (`config/tenancy.ts` saying `enabled: true`)? */

/** The tenant column from `config/tenancy.ts` (`tenant_id` unless set). */
function tenantColumn(app: Application): string {
  const repository = app.configRepository
  const column: unknown = repository.has('tenancy.column')
    ? repository.get('tenancy.column')
    : undefined
  return typeof column === 'string' && /^[a-z][a-z0-9_]{0,62}$/.test(column) ? column : 'tenant_id'
}

function tenancyOn(app: Application): boolean {
  const repository = app.configRepository
  const tenancy: unknown = repository.has('tenancy') ? repository.get('tenancy') : undefined
  return (
    typeof tenancy === 'object' &&
    tenancy !== null &&
    (tenancy as { readonly enabled?: unknown }).enabled === true
  )
}
