/**
 * The files the installer writes into an app: `config/notification-channels.ts` and three
 * migrations. The app owns them afterwards (the Laravel way).
 *
 * Migration file names carry fixed timestamps, so installing twice (or in any order with other
 * packages) never writes a second copy: the installer only writes a file that is missing.
 *
 * @module
 */
import { PREFERENCES_TABLE, PUSH_TABLE, QUIET_HOURS_TABLE } from '../names.ts'

/** Where the installer writes the config file. */
export const CONFIG_PATH = 'config/notification-channels.ts'

/** The migrations, in the order they run. */
export const MIGRATIONS: Readonly<{
  preferences: string
  quietHours: string
  push: string
}> = Object.freeze({
  preferences: `database/migrations/2026_12_28_000001_create_${PREFERENCES_TABLE}_table.ts`,
  quietHours: `database/migrations/2026_12_28_000002_create_${QUIET_HOURS_TABLE}_table.ts`,
  push: `database/migrations/2026_12_28_000003_create_${PUSH_TABLE}_table.ts`,
})

/**
 * The `.env` keys (names only in `.env.example`; values are the developer's).
 *
 * @example
 * await ctx.env.add('Notification channels', ENV_VARS)
 */
export const ENV_VARS: readonly {
  readonly key: string
  readonly value: string
  readonly comment?: string
}[] = Object.freeze([
  { key: 'SMS_DRIVER', value: 'log', comment: 'log (development: nothing is sent) or twilio' },
  { key: 'SMS_FROM', value: '', comment: 'Sender number (E.164, +15551234567) or alphanumeric id' },
  { key: 'TWILIO_ACCOUNT_SID', value: '', comment: 'Twilio account SID (AC…)' },
  { key: 'TWILIO_AUTH_TOKEN', value: '', comment: 'Twilio auth token (or use an API key below)' },
  { key: 'TWILIO_API_KEY', value: '' },
  { key: 'TWILIO_API_SECRET', value: '' },
  {
    key: 'TWILIO_MESSAGING_SERVICE_SID',
    value: '',
    comment: 'Optional: send through a messaging service (MG…)',
  },
  {
    key: 'VAPID_PUBLIC_KEY',
    value: '',
    comment: 'Web push keys: node strut notification-channels:vapid prints a pair',
  },
  { key: 'VAPID_PRIVATE_KEY', value: '' },
  {
    key: 'VAPID_SUBJECT',
    value: '',
    comment: 'mailto: address or https: URL push services can reach',
  },
])

/**
 * The config file's source.
 *
 * @example
 * await fs.write(CONFIG_PATH, configSource(['+91']))
 */
export function configSource(allowedCountries: readonly string[]): string {
  const countries = allowedCountries.map((code) => `'${code}'`).join(', ')
  return `// Notification channels (@strutvane/notification-channels): Slack, Microsoft Teams, SMS and web push
// for your notifications, and a preference centre (per type and channel, quiet hours).
// Every value has a safe default; delete what you don't change. Secrets come from .env only.
import { defineConfig } from '@strutvane/framework'

export default defineConfig((env) => ({
  /** The channels to register. Add 'web-push' once VAPID keys are in .env. */
  channels: ['slack', 'teams', 'sms'],
  http: {
    /** The longest a provider may take to answer, in milliseconds. */
    timeoutMs: 10_000,
    /** Tries per send, for timeouts, 429 and 5xx answers. */
    attempts: 3,
    /** Internal ranges or hosts webhooks may reach on purpose, for example ['10.1.2.0/24']. */
    allow: [],
  },
  slack: {
    /** Webhook hosts accepted as routes. */
    hosts: ['hooks.slack.com', 'hooks.slack-gov.com'],
    rateLimit: { max: 60, perSeconds: 60 },
  },
  teams: {
    /** Workflows webhook hosts accepted as routes. */
    hosts: ['*.logic.azure.com', '*.api.powerplatform.com'],
    rateLimit: { max: 60, perSeconds: 60 },
  },
  sms: {
    driver: env.string('SMS_DRIVER', 'log'),
    from: env.optional('SMS_FROM'),
    twilio: {
      accountSid: env.optional('TWILIO_ACCOUNT_SID'),
      authToken: env.optional('TWILIO_AUTH_TOKEN'),
      apiKey: env.optional('TWILIO_API_KEY'),
      apiSecret: env.optional('TWILIO_API_SECRET'),
      messagingServiceSid: env.optional('TWILIO_MESSAGING_SERVICE_SID'),
    },
    rateLimit: { max: 60, perSeconds: 60 },
    /** Texts one number may get, across every team. */
    perRecipient: { max: 5, perSeconds: 3600 },
    /** Calling codes texts may go to, for example ['+1', '+44']; empty: any country (not advised). */
    allowedCountries: [${countries}],
    /** Texts the whole app may send in a UTC day, and one team; null: no cap. */
    dailyMax: 1_000,
    perTenantDailyMax: 200,
    /** Retry a send that timed out after the request went out? false: never risk a second text. */
    retryAfterWrite: false,
  },
  webPush: {
    publicKey: env.optional('VAPID_PUBLIC_KEY'),
    privateKey: env.optional('VAPID_PRIVATE_KEY'),
    subject: env.optional('VAPID_SUBJECT'),
    /** Seconds a push service keeps a notification for an offline browser. */
    ttlSeconds: 86_400,
    /** Browsers one user may subscribe (the oldest is dropped beyond this). */
    maxSubscriptions: 10,
    /** Let a push link outside your app (APP_URL)? Off: only app paths and APP_URL links. */
    allowExternalUrls: false,
  },
  preferences: {
    /** The notifiable type of your users. */
    notifiable: 'users',
    /** During quiet hours: 'defer' to the end of the window (needs the queue) or 'skip'. */
    quietHours: 'defer',
    /** Types delivered even during quiet hours. */
    urgentTypes: [],
    /** A permission the preferences API needs besides being signed in; null: none. */
    permission: null,
    /** Govern mail and the bell too, once the framework has a delivery hook (until then use respectsPreferences()). */
    builtIns: true,
    /**
     * The types users can switch, for example:
     *   'invoice-paid': { label: 'Invoice paid', channels: ['mail', 'slack', 'sms'] },
     *   'security-alert': { label: 'Security alerts', locked: true },
     */
    types: {},
  },
  /** The permission that shows the "Notification preferences" screen (grant it to roles); null: no screen. */
  permissions: { view: 'notification_channels.view' },
  /** The screen's path in the admin UI. */
  uiPath: '/notification-preferences',
  /** Where the JSON API is served (its last segment starts with _ so it never meets a resource). */
  path: '/api/_notification-channels',
}))
`
}

const TENANT_COLUMN = /^[a-z][a-z0-9_]{0,62}$/

function tenantLine(tenancy: boolean, column: string): string {
  if (!TENANT_COLUMN.test(column))
    throw new TypeError('The tenant column must be a lowercase column name, such as tenant_id.')
  return tenancy ? `        t.tenant('${column}')\n` : ''
}

function header(table: string, what: string): string {
  return `import { migration } from '@strutvane/framework/schema'

// ${what} (@strutvane/notification-channels). { internal: true }: no generated API or screen;
// rows are written only through the package, which checks every value and the caller's identity.
export default migration({
  up(schema) {
    schema.create(
      '${table}',
      (t) => {
        t.id()
`
}

function footer(table: string): string {
  return `      },
      { internal: true },
    )
  },
  down(schema) {
    schema.dropIfExists('${table}')
  },
})
`
}

/**
 * The preferences migration: one row per (notifiable, type, channel) choice. `*` stands for "every
 * type" or "every channel" (never NULL: a unique index treats NULLs as distinct).
 *
 * @example
 * migrationSources(true, 'tenant_id').preferences
 */
export function migrationSources(
  tenancy: boolean,
  column = 'tenant_id',
): { readonly preferences: string; readonly quietHours: string; readonly push: string } {
  const tenant = tenantLine(tenancy, column)
  // Unique per tenant (RFC-0038 §6): preferences are per (tenant, user), and the same browser may
  // subscribe in two teams.
  const keyed = (columns: string): string => (tenancy ? `'${column}', ${columns}` : columns)
  return {
    preferences: `${header(PREFERENCES_TABLE, 'Per-user notification preferences')}${tenant}        t.string('notifiable_type', 64)
        t.string('notifiable_id', 64)
        t.string('notification_type', 128)
        t.string('channel', 32)
        t.boolean('enabled')
        t.timestamps()
        t.unique(
          [${keyed("'notifiable_type', 'notifiable_id', 'notification_type', 'channel'")}],
          'notification_preferences_choice_unique',
        )
${footer(PREFERENCES_TABLE)}`,
    quietHours: `${header(QUIET_HOURS_TABLE, 'Per-user quiet hours')}${tenant}        t.string('notifiable_type', 64)
        t.string('notifiable_id', 64)
        t.string('starts_at', 5)
        t.string('ends_at', 5)
        t.string('timezone', 64)
        t.timestamps()
        t.unique([${keyed("'notifiable_type', 'notifiable_id'")}], 'notification_quiet_hours_subject_unique')
${footer(QUIET_HOURS_TABLE)}`,
    push: `${header(PUSH_TABLE, 'Browser push subscriptions; endpoint_hash (SHA-256) is the unique key')}${tenant}        t.string('notifiable_type', 64)
        t.string('notifiable_id', 64)
        t.string('endpoint_hash', 64)
        t.text('endpoint')
        t.string('p256dh', 128)
        t.string('auth', 64)
        t.timestamp('last_used_at').nullable()
        t.timestamps()
        t.unique([${keyed("'endpoint_hash'")}], 'notification_push_subscriptions_endpoint_unique')
        t.index(['notifiable_type', 'notifiable_id'], 'notification_push_subscriptions_subject_index')
${footer(PUSH_TABLE)}`,
  }
}
