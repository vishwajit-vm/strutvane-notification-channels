/**
 * `config/notification-channels.ts`, validated once at boot.
 *
 * Unknown keys are refused (a typo such as `webpush` for `webPush` must not silently turn a
 * channel's limits off), and so is every value outside its documented shape. A wrong setup is a
 * boot error that names the setting, never a quiet hole: a missing VAPID key would otherwise show
 * up as every push failing in production.
 *
 * Secrets (`TWILIO_AUTH_TOKEN`, `VAPID_PRIVATE_KEY`) are read by the config file from `.env`;
 * this module only checks their shape and never puts them in an error message.
 *
 * @module
 */
import type { Permission } from '@strutvane/framework/contracts'
import { allowProblem } from './allow.ts'
import { configError } from './errors.ts'
import { isHostPattern, isLocalEnvironment } from './hosts.ts'
import {
  ANY,
  CHANNEL_NAME,
  DEFAULT_PATH,
  NOTIFIABLE_TYPE,
  NOTIFICATION_TYPE,
  PACKAGE_CHANNELS,
  type PackageChannel,
} from './names.ts'
import { checkVapidKeys, type VapidKeys } from './push/keys.ts'
import { isCleanText } from './text.ts'

/**
 * A rate limit: at most `max` sends every `perSeconds`.
 *
 * @example
 * const limit: RateLimit = { max: 60, perSeconds: 60 }
 */
export interface RateLimit {
  readonly max: number
  readonly perSeconds: number
}

/**
 * One notification type offered in the preference centre.
 *
 * @example
 * const type: TypeSettings = { type: 'invoice-paid', label: 'Invoice paid', channels: ['mail', 'slack'], default: true, locked: false }
 */
export interface TypeSettings {
  readonly type: string
  /** What the user reads (plain text; the type name when the config gives a catalog key). */
  readonly label: string
  /**
   * The catalog key of the label (RFC-0003): the configured key when `label` is one
   * (`notification-channels.types.invoice-paid`), else `notification-channels.types.<type>`, which
   * the provider registers with the plain label so an app catalog can translate it.
   */
  readonly labelKey: string
  /** The channels a user may switch for this type; `null`: every channel the app uses. */
  readonly channels: readonly string[] | null
  /** On unless the user turns it off (`true`), or off unless turned on (`false`). */
  readonly default: boolean
  /** Always delivered, whatever the user chose (security alerts, receipts). */
  readonly locked: boolean
}

/** Twilio credentials and sender. */
export interface TwilioSettings {
  readonly accountSid: string | undefined
  readonly authToken: string | undefined
  readonly apiKey: string | undefined
  readonly apiSecret: string | undefined
  readonly messagingServiceSid: string | undefined
}

/**
 * The resolved settings.
 *
 * @example
 * resolveSettings({}).channels // ['slack', 'teams', 'sms']
 */
export interface NcSettings {
  /** The channels this package registers. */
  readonly channels: readonly PackageChannel[]
  readonly http: {
    readonly timeoutMs: number
    readonly attempts: number
    /** Internal ranges and hosts the SSRF guard lets through; empty by default. */
    readonly allow: readonly string[]
  }
  readonly slack: { readonly hosts: readonly string[]; readonly rateLimit: RateLimit }
  readonly teams: { readonly hosts: readonly string[]; readonly rateLimit: RateLimit }
  readonly sms: {
    readonly driver: string
    readonly from: string | undefined
    readonly allowLogInProduction: boolean
    readonly twilio: TwilioSettings
    readonly rateLimit: RateLimit
    readonly perRecipient: RateLimit
    /** Calling-code prefixes texts may go to (`['+1', '+44']`); empty: any country. */
    readonly allowedCountries: readonly string[]
    /** Texts the whole app may send per UTC day; `null`: no cap. */
    readonly dailyMax: number | null
    /** Texts one tenant may send per UTC day; `null`: no cap. */
    readonly perTenantDailyMax: number | null
    /**
     * Retry a text whose request may already have reached the provider (a timeout, a reset)?
     * `false` (the default): a lost answer must not turn into two texts.
     */
    readonly retryAfterWrite: boolean
  }
  readonly webPush: {
    readonly keys: VapidKeys | undefined
    readonly hosts: readonly string[]
    readonly ttlSeconds: number
    readonly maxSubscriptions: number
    readonly rateLimit: RateLimit
    /** Let click URLs leave the app (`APP_URL`'s origin); `false`: app paths and that origin only. */
    readonly allowExternalUrls: boolean
  }
  readonly preferences: {
    /** The notifiable type of signed-in users (`users`). */
    readonly notifiable: string
    readonly quietHours: 'defer' | 'skip'
    readonly urgentTypes: readonly string[]
    /** A permission the API needs on top of being signed in; `null`: none. */
    readonly permission: Permission | null
    /**
     * Govern the framework's own channels too, once it has a delivery hook (RFC-0038 §11 gap 1).
     * Off by default so an upgrade never silently stops mail or the bell; the installer writes
     * `true` for new apps. Until the hook exists, `respectsPreferences()` is the per-class opt-in.
     */
    readonly builtIns: boolean
    readonly types: Readonly<Record<string, TypeSettings>>
  }
  /** Permission names: `view` shows the screen (`null`: no screen). */
  readonly permissions: { readonly view: Permission | null }
  /** The screen's path in the UI (it must not meet a resource's UI path). */
  readonly uiPath: string
  /** Where the JSON API is served. */
  readonly path: string
  /** Serve the JSON API at all. */
  readonly routes: boolean
}

/** The channels registered when `channels` is not set: web push is opt-in (it needs keys). */
export const DEFAULT_CHANNELS: readonly PackageChannel[] = Object.freeze(['slack', 'teams', 'sms'])

/** Push services browsers use (RFC-0038 §4.5; the list is unverified, apps extend it). */
export const DEFAULT_PUSH_HOSTS: readonly string[] = Object.freeze([
  'fcm.googleapis.com',
  'updates.push.services.mozilla.com',
  'web.push.apple.com',
  '*.notify.windows.com',
])

/** Slack incoming-webhook hosts (read 2026-12-28 from Slack's docs; GovSlack uses slack-gov.com). */
export const DEFAULT_SLACK_HOSTS: readonly string[] = Object.freeze([
  'hooks.slack.com',
  'hooks.slack-gov.com',
])

/**
 * Teams Workflows webhook hosts *(unverified)*: Microsoft's webhook page ("Create an Incoming
 * Webhook", updated 2026-10-28, read 2026-12-29) doesn't name them; RFC-0038 §4.3, question 7.
 */
export const DEFAULT_TEAMS_HOSTS: readonly string[] = Object.freeze([
  '*.logic.azure.com',
  '*.api.powerplatform.com',
])

/** A permission name with a dot (`notifications.manage`): the framework's `Permission` shape. */
const PERMISSION = /^[A-Za-z][A-Za-z0-9_-]{0,63}\.[A-Za-z0-9_.:-]{1,63}$/
const PATH = /^\/(?:[a-z0-9_-]+\/)*_[a-z0-9_-]+$/
/** A label given as a catalog key of this package (`notification-channels.types.invoice-paid`). */
const LABEL_KEY = /^notification-channels\.[a-z0-9][a-z0-9._-]{0,90}$/
const UI_PATH = /^(?:\/[a-z0-9][a-z0-9-]*)+$/

/** The screen's default path in the UI. */
/**
 * Is `prefix` a calling-code prefix (`+1`, `+44`, `+1268`)?
 *
 * @example
 * isCallingCode('+91') // true
 */
export function isCallingCode(prefix: string): boolean {
  return /^\+[1-9][0-9]{0,3}$/.test(prefix)
}

export const DEFAULT_UI_PATH = '/notification-preferences'

/** The permission that shows the screen by default (RFC-0038 §7). */
export const VIEW_PERMISSION = 'notification_channels.view' as Permission
const DRIVER = /^[a-z][a-z0-9-]{0,31}$/
const E164 = /^\+[1-9][0-9]{7,14}$/
const ALPHA_SENDER = /^(?=.*[A-Za-z])[A-Za-z0-9 ]{1,11}$/

type Record_ = Readonly<Record<string, unknown>>

function objectAt(value: unknown, path: string, keys: readonly string[]): Record_ {
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw configError(`${path} must be an object.`)
  for (const key of Object.keys(value))
    if (!keys.includes(key))
      throw configError(`${path}.${key.slice(0, 40)} is not a setting (known: ${keys.join(', ')}).`)
  return value as Record_
}

function wholeAt(value: unknown, path: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    throw configError(`${path} must be a whole number from ${min} to ${max}.`)
  return value
}

function boolAt(value: unknown, path: string, fallback: boolean): boolean {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw configError(`${path} must be true or false.`)
  return value
}

/** An optional string from `.env`: empty counts as missing (the installer writes empty values). */
function envAt(value: unknown, path: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') throw configError(`${path} must be a string.`)
  return value.trim() === '' ? undefined : value.trim()
}

function listAt(
  value: unknown,
  path: string,
  test: (item: string) => boolean,
  fallback: readonly string[],
  what: string,
): readonly string[] {
  if (value === undefined) return fallback
  if (!Array.isArray(value) || value.length > 100)
    throw configError(`${path} must be a list of at most 100 ${what}.`)
  for (const item of value)
    if (typeof item !== 'string' || !test(item))
      throw configError(`${path} must only hold ${what}.`)
  return Object.freeze([...new Set(value as string[])])
}

function allowAt(value: unknown): readonly string[] {
  const list = listAt(value, 'http.allow', (entry) => entry !== '', [], 'CIDR ranges or host names')
  for (const entry of list) {
    const problem = allowProblem(entry)
    if (problem !== undefined)
      throw configError(
        `http.allow: "${entry.slice(0, 60)}" is ${problem}. List only the internal ranges or exact hosts a webhook may reach.`,
      )
  }
  return list
}

/** A daily cap: a whole number, or `null` for none. */
function capAt(value: unknown, path: string, fallback: number): number | null {
  if (value === null) return null
  return wholeAt(value, path, 1, 10_000_000, fallback)
}

function rateLimitAt(value: unknown, path: string, fallback: RateLimit): RateLimit {
  if (value === undefined) return fallback
  const raw = objectAt(value, path, ['max', 'perSeconds'])
  return {
    max: wholeAt(raw['max'], `${path}.max`, 1, 1_000_000, fallback.max),
    perSeconds: wholeAt(raw['perSeconds'], `${path}.perSeconds`, 1, 86_400, fallback.perSeconds),
  }
}

function hostsAt(value: unknown, path: string, fallback: readonly string[]): readonly string[] {
  return listAt(
    value,
    path,
    isHostPattern,
    fallback,
    'host names, *. plus at least two labels (*.example.com), or "*" in local/testing',
  )
}

function permissionAt(
  value: unknown,
  path: string,
  fallback: Permission | null,
): Permission | null {
  if (value === undefined) return fallback
  if (value === null) return null
  if (typeof value !== 'string' || !PERMISSION.test(value))
    throw configError(`${path} must be a permission name such as "notifications.manage", or null.`)
  // Checked above: it has the `resource.action` shape the framework's Permission type describes.
  return value as Permission
}

function typesAt(value: unknown): Readonly<Record<string, TypeSettings>> {
  if (value === undefined) return Object.freeze({})
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw configError('preferences.types must be an object keyed by notification type.')
  const out: Record<string, TypeSettings> = Object.create(null) as Record<string, TypeSettings>
  const entries = Object.entries(value)
  if (entries.length > 200) throw configError('preferences.types may list at most 200 types.')
  for (const [type, raw] of entries) {
    if (!NOTIFICATION_TYPE.test(type) || type === ANY)
      throw configError(
        `preferences.types: "${type.slice(0, 40)}" is not a notification type (lowercase, such as invoice-paid).`,
      )
    const path = `preferences.types.${type}`
    const entry = objectAt(raw, path, ['label', 'channels', 'default', 'locked'])
    const configured = entry['label'] ?? type
    if (!isCleanText(configured, 100, false))
      throw configError(
        `${path}.label must be plain text or a notification-channels.* catalog key, at most 100 characters.`,
      )
    const isKey = LABEL_KEY.test(configured)
    const label = isKey ? type : configured
    const labelKey = isKey ? configured : `notification-channels.types.${type}`
    const list =
      entry['channels'] === undefined || entry['channels'] === null
        ? null
        : listAt(
            entry['channels'],
            `${path}.channels`,
            (name) => CHANNEL_NAME.test(name),
            [],
            'channel names',
          )
    out[type] = Object.freeze({
      type,
      label,
      labelKey,
      channels: list ?? null,
      default: boolAt(entry['default'], `${path}.default`, true),
      locked: boolAt(entry['locked'], `${path}.locked`, false),
    })
  }
  return Object.freeze(out)
}

function twilioAt(value: unknown): TwilioSettings {
  const raw = objectAt(value, 'sms.twilio', [
    'accountSid',
    'authToken',
    'apiKey',
    'apiSecret',
    'messagingServiceSid',
  ])
  return {
    accountSid: envAt(raw['accountSid'], 'sms.twilio.accountSid'),
    authToken: envAt(raw['authToken'], 'sms.twilio.authToken'),
    apiKey: envAt(raw['apiKey'], 'sms.twilio.apiKey'),
    apiSecret: envAt(raw['apiSecret'], 'sms.twilio.apiSecret'),
    messagingServiceSid: envAt(raw['messagingServiceSid'], 'sms.twilio.messagingServiceSid'),
  }
}

/**
 * Check the Twilio settings when the `twilio` driver is chosen: the account SID (part of the URL
 * path, so its shape matters), credentials (an auth token, or an API key and secret) and a sender.
 * Called at boot by the provider.
 *
 * @example
 * checkTwilio(settings.sms.twilio, settings.sms.from)
 */
export function checkTwilio(twilio: TwilioSettings, from: string | undefined): void {
  if (twilio.accountSid === undefined || !/^AC[0-9a-f]{32}$/.test(twilio.accountSid))
    throw configError(
      'TWILIO_ACCOUNT_SID must be your Twilio account SID (AC followed by 32 hex characters).',
    )
  const key = twilio.apiKey !== undefined || twilio.apiSecret !== undefined
  if (key) {
    if (twilio.apiKey === undefined || !/^SK[0-9a-f]{32}$/.test(twilio.apiKey))
      throw configError('TWILIO_API_KEY must be an API key SID (SK followed by 32 hex characters).')
    if (twilio.apiSecret === undefined)
      throw configError('TWILIO_API_SECRET must be set when TWILIO_API_KEY is.')
  } else if (twilio.authToken === undefined)
    throw configError(
      'Set TWILIO_AUTH_TOKEN, or TWILIO_API_KEY and TWILIO_API_SECRET, for the twilio SMS driver.',
    )
  if (twilio.messagingServiceSid !== undefined) {
    if (!/^MG[0-9a-f]{32}$/.test(twilio.messagingServiceSid))
      throw configError(
        'TWILIO_MESSAGING_SERVICE_SID must be a messaging service SID (MG followed by 32 hex characters).',
      )
  } else if (from === undefined)
    throw configError('Set SMS_FROM (or TWILIO_MESSAGING_SERVICE_SID) for the twilio SMS driver.')
}

/**
 * Validate the config value (`undefined`: every default).
 *
 * @throws NcError `notification_channels_invalid_config` naming the setting
 * @example
 * const settings = resolveSettings(app.configRepository.get('notificationChannels'))
 */
export function resolveSettings(value: unknown): NcSettings {
  const raw = objectAt(value, 'notificationChannels', [
    'channels',
    'http',
    'slack',
    'teams',
    'sms',
    'webPush',
    'preferences',
    'path',
    'routes',
    'permissions',
    'uiPath',
  ])
  const channels = listAt(
    raw['channels'],
    'channels',
    (name) => (PACKAGE_CHANNELS as readonly string[]).includes(name),
    DEFAULT_CHANNELS,
    `channel names (${PACKAGE_CHANNELS.join(', ')})`,
  ) as readonly PackageChannel[]
  const http = objectAt(raw['http'], 'http', ['timeoutMs', 'attempts', 'allow'])
  const slack = objectAt(raw['slack'], 'slack', ['hosts', 'rateLimit'])
  const teams = objectAt(raw['teams'], 'teams', ['hosts', 'rateLimit'])
  const sms = objectAt(raw['sms'], 'sms', [
    'driver',
    'from',
    'allowLogInProduction',
    'twilio',
    'rateLimit',
    'perRecipient',
    'allowedCountries',
    'dailyMax',
    'perTenantDailyMax',
    'retryAfterWrite',
  ])
  const push = objectAt(raw['webPush'], 'webPush', [
    'publicKey',
    'privateKey',
    'subject',
    'hosts',
    'ttlSeconds',
    'maxSubscriptions',
    'rateLimit',
    'allowExternalUrls',
  ])
  const prefs = objectAt(raw['preferences'], 'preferences', [
    'notifiable',
    'quietHours',
    'urgentTypes',
    'permission',
    'builtIns',
    'types',
  ])
  const permissions = objectAt(raw['permissions'], 'permissions', ['view'])

  const driver = envAt(sms['driver'], 'sms.driver') ?? 'log'
  if (!DRIVER.test(driver))
    throw configError('sms.driver (SMS_DRIVER) must be a driver name such as log or twilio.')
  const from = envAt(sms['from'], 'sms.from')
  if (from !== undefined && !E164.test(from) && !ALPHA_SENDER.test(from))
    throw configError(
      'SMS_FROM must be a phone number in E.164 form (+15551234567) or an alphanumeric sender id of up to 11 characters.',
    )

  const publicKey = envAt(push['publicKey'], 'webPush.publicKey')
  const privateKey = envAt(push['privateKey'], 'webPush.privateKey')
  const subject = envAt(push['subject'], 'webPush.subject')
  // Web push is opt-in (it needs a key pair first: node strut notification-channels:vapid), so
  // the keys are only required, and checked, when the channel is listed.
  const keys = channels.includes('web-push')
    ? checkVapidKeys({ publicKey, privateKey, subject })
    : undefined

  const notifiable = prefs['notifiable'] ?? 'users'
  if (typeof notifiable !== 'string' || !NOTIFIABLE_TYPE.test(notifiable))
    throw configError('preferences.notifiable must be a notifiable type such as users.')
  const quietHours = prefs['quietHours'] ?? 'defer'
  if (quietHours !== 'defer' && quietHours !== 'skip')
    throw configError('preferences.quietHours must be "defer" or "skip".')
  const uiPath = raw['uiPath'] ?? DEFAULT_UI_PATH
  if (typeof uiPath !== 'string' || !UI_PATH.test(uiPath) || uiPath.length > 100)
    throw configError('uiPath must be a lowercase path such as /notification-preferences.')
  const path = raw['path'] ?? DEFAULT_PATH
  if (typeof path !== 'string' || !PATH.test(path) || path.length > 100)
    throw configError(
      'path must be a lowercase path whose last segment starts with _, such as /api/_notification-channels.',
    )

  return Object.freeze({
    channels,
    http: Object.freeze({
      timeoutMs: wholeAt(http['timeoutMs'], 'http.timeoutMs', 100, 60_000, 10_000),
      attempts: wholeAt(http['attempts'], 'http.attempts', 1, 5, 3),
      allow: allowAt(http['allow']),
    }),
    slack: Object.freeze({
      hosts: hostsAt(slack['hosts'], 'slack.hosts', DEFAULT_SLACK_HOSTS),
      rateLimit: rateLimitAt(slack['rateLimit'], 'slack.rateLimit', { max: 60, perSeconds: 60 }),
    }),
    teams: Object.freeze({
      hosts: hostsAt(teams['hosts'], 'teams.hosts', DEFAULT_TEAMS_HOSTS),
      rateLimit: rateLimitAt(teams['rateLimit'], 'teams.rateLimit', { max: 60, perSeconds: 60 }),
    }),
    sms: Object.freeze({
      driver,
      from,
      allowLogInProduction: boolAt(sms['allowLogInProduction'], 'sms.allowLogInProduction', false),
      twilio: twilioAt(sms['twilio']),
      rateLimit: rateLimitAt(sms['rateLimit'], 'sms.rateLimit', { max: 60, perSeconds: 60 }),
      allowedCountries: listAt(
        sms['allowedCountries'],
        'sms.allowedCountries',
        isCallingCode,
        [],
        'calling-code prefixes such as +1 or +44',
      ),
      perRecipient: rateLimitAt(sms['perRecipient'], 'sms.perRecipient', {
        max: 5,
        perSeconds: 3600,
      }),
      dailyMax: capAt(sms['dailyMax'], 'sms.dailyMax', 1_000),
      perTenantDailyMax: capAt(sms['perTenantDailyMax'], 'sms.perTenantDailyMax', 200),
      retryAfterWrite: boolAt(sms['retryAfterWrite'], 'sms.retryAfterWrite', false),
    }),
    webPush: Object.freeze({
      keys,
      hosts: hostsAt(push['hosts'], 'webPush.hosts', DEFAULT_PUSH_HOSTS),
      ttlSeconds: wholeAt(push['ttlSeconds'], 'webPush.ttlSeconds', 0, 2_419_200, 86_400),
      maxSubscriptions: wholeAt(push['maxSubscriptions'], 'webPush.maxSubscriptions', 1, 50, 10),
      rateLimit: rateLimitAt(push['rateLimit'], 'webPush.rateLimit', { max: 600, perSeconds: 60 }),
      allowExternalUrls: boolAt(push['allowExternalUrls'], 'webPush.allowExternalUrls', false),
    }),
    preferences: Object.freeze({
      notifiable,
      quietHours,
      urgentTypes: listAt(
        prefs['urgentTypes'],
        'preferences.urgentTypes',
        (type) => NOTIFICATION_TYPE.test(type),
        [],
        'notification types',
      ),
      permission: permissionAt(prefs['permission'], 'preferences.permission', null),
      builtIns: boolAt(prefs['builtIns'], 'preferences.builtIns', false),
      types: typesAt(prefs['types']),
    }),
    permissions: Object.freeze({
      view: permissionAt(permissions['view'], 'permissions.view', VIEW_PERMISSION),
    }),
    uiPath,
    path,
    routes: boolAt(raw['routes'], 'routes', true),
  })
}

/**
 * The rules that depend on `APP_ENV`, checked by the provider at boot: `*` alone in a host list
 * (any public host) is for a local test receiver only, since a webhook or push endpoint from any
 * user could then go anywhere on the internet.
 *
 * @throws NcError `notification_channels_invalid_config` naming the list
 * @example
 * checkForEnvironment(settings, app.environment)
 */
export function checkForEnvironment(settings: NcSettings, environment: string): void {
  if (isLocalEnvironment(environment)) return
  for (const [path, hosts] of [
    ['slack.hosts', settings.slack.hosts],
    ['teams.hosts', settings.teams.hosts],
    ['webPush.hosts', settings.webPush.hosts],
  ] as const)
    if (hosts.includes('*'))
      throw configError(
        `${path} holds "*", which allows any host; it is accepted only when APP_ENV is local or testing. List the hosts you send to.`,
      )
}
