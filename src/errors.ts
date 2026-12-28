/**
 * The package's error codes, problem catalog, issue messages and its two error classes.
 *
 * - {@link NcError} is what the HTTP API and the config answer with: an RFC 9457 problem with a
 *   stable lowercase `code`, a fixed title and a hint that says how to fix it (RFC-0003). Titles,
 *   hints and issue messages come from the catalogs below; they never echo request input.
 * - {@link ChannelDeliveryError} is what a channel throws when a delivery fails. It carries the
 *   channel, whether a retry can help, and the provider's HTTP status, never the provider's reply,
 *   the URL or the message (they can hold secrets and personal data).
 *
 * @module
 */
import type { ValidationIssue } from '@strutvane/framework/contracts'

/**
 * The stable problem and failure codes.
 *
 * @example
 * const code: NotificationChannelsErrorCode = 'notification_channels_not_found'
 */
export type NotificationChannelsErrorCode =
  | 'notification_channels_invalid_config'
  | 'notification_channels_not_installed'
  | 'notification_channels_invalid_query'
  | 'notification_channels_validation_failed'
  | 'notification_channels_unauthenticated'
  | 'notification_channels_forbidden'
  | 'notification_channels_tenant_required'
  | 'notification_channels_not_found'
  | 'notification_channels_unavailable'
  | 'notification_channels_invalid_message'
  | 'notification_channels_invalid_route'
  | 'notification_channels_host_not_allowed'
  | 'notification_channels_blocked_address'
  | 'notification_channels_redirect_refused'
  | 'notification_channels_rate_limited'
  | 'notification_channels_provider_rejected'
  | 'notification_channels_provider_unavailable'
  | 'notification_channels_timeout'
  | 'notification_channels_network'

/** One catalog entry: the HTTP status, the title and how to fix it. */
export interface NcProblem {
  readonly status: number
  readonly title: string
  readonly hint: string
}

/**
 * The problem catalog.
 *
 * @example
 * PROBLEMS.notification_channels_not_found.status // 404
 */
export const PROBLEMS: Readonly<Record<NotificationChannelsErrorCode, NcProblem>> = Object.freeze({
  notification_channels_invalid_config: {
    status: 500,
    title: 'Notification channels are misconfigured',
    hint: 'Fix the setting named in the message in config/notification-channels.ts or .env.',
  },
  notification_channels_not_installed: {
    status: 500,
    title: 'Notification channels are not installed',
    hint: 'List NotificationChannelsServiceProvider in bootstrap/providers.ts (node strut install:notification-channels does it).',
  },
  notification_channels_invalid_query: {
    status: 400,
    title: 'Invalid query parameter',
    hint: 'Use only the documented parameters, each once, with the documented values.',
  },
  notification_channels_validation_failed: {
    status: 422,
    title: 'The request is invalid',
    hint: 'Fix every issue listed in issues.',
  },
  notification_channels_unauthenticated: {
    status: 401,
    title: 'Sign in to manage notifications',
    hint: 'Send the request as a signed-in user.',
  },
  notification_channels_forbidden: {
    status: 403,
    title: 'Not allowed',
    hint: 'Ask for the permission named in preferences.permission of config/notification-channels.ts.',
  },
  notification_channels_tenant_required: {
    status: 403,
    title: 'Notification preferences are kept per team',
    hint: 'Send the request as a member of a team (tenant).',
  },
  notification_channels_not_found: {
    status: 404,
    title: 'Not found',
    hint: 'It does not exist, or it is not yours.',
  },
  notification_channels_unavailable: {
    status: 503,
    title: 'Notification preferences are not available',
    hint: 'Run node strut migrate to create the notification tables; the app log (module notification-channels) has the details.',
  },
  notification_channels_invalid_message: {
    status: 500,
    title: 'The notification message is invalid',
    hint: 'Return this package’s message class (or a string) from to<Channel>() and keep within the limits in the README.',
  },
  notification_channels_invalid_route: {
    status: 500,
    title: 'The notification route is invalid',
    hint: 'Return a valid route from routeNotificationFor<Channel>(): an https webhook URL, an E.164 phone number or a push subscription.',
  },
  notification_channels_host_not_allowed: {
    status: 500,
    title: 'The destination host is not allowed',
    hint: 'Add the host to the channel’s hosts list in config/notification-channels.ts if you trust it.',
  },
  notification_channels_blocked_address: {
    status: 500,
    title: 'The destination resolves to a private address',
    hint: 'Webhooks and push endpoints must be public. To reach an internal service on purpose, list it in http.allow.',
  },
  notification_channels_redirect_refused: {
    status: 502,
    title: 'The destination answered with a redirect',
    hint: 'Redirects are never followed. Use the final URL of the webhook.',
  },
  notification_channels_rate_limited: {
    status: 429,
    title: 'The channel’s rate limit was reached',
    hint: 'The delivery can be retried later; raise rateLimit for the channel if the limit is too low.',
  },
  notification_channels_provider_rejected: {
    status: 502,
    title: 'The provider refused the message',
    hint: 'Check the route and the credentials; the status code is in the app log.',
  },
  notification_channels_provider_unavailable: {
    status: 503,
    title: 'The provider is unavailable',
    hint: 'The delivery can be retried later.',
  },
  notification_channels_timeout: {
    status: 504,
    title: 'The provider did not answer in time',
    hint: 'The delivery can be retried later; raise http.timeoutMs if the provider is slow.',
  },
  notification_channels_network: {
    status: 503,
    title: 'The provider could not be reached',
    hint: 'Check DNS and the network; the delivery can be retried later.',
  },
})

/**
 * Issue codes and their messages (`:attribute` is the field's label, `:max` a limit of ours).
 *
 * @example
 * ISSUE_MESSAGES.too_long // 'The :attribute may have at most :max characters.'
 */
export const ISSUE_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  required: 'The :attribute is required.',
  invalid_type: 'The :attribute has the wrong type.',
  unknown_key: 'This field is not accepted.',
  too_long: 'The :attribute may have at most :max characters.',
  too_many_items: 'At most :max items are accepted.',
  invalid_characters: 'The :attribute contains control characters.',
  not_listed: 'This notification type is not offered.',
  channel_not_allowed: 'This channel is not offered for this notification type.',
  locked: 'This notification can’t be turned off.',
  invalid_time: 'The :attribute must be a time such as 22:00.',
  same_time: 'The start and end of quiet hours must differ.',
  invalid_timezone: 'The :attribute must be a time zone such as Europe/Berlin.',
  invalid_endpoint: 'The :attribute must be the https address of a supported push service.',
  invalid_key: 'The :attribute is not a valid push subscription key.',
  duplicate: 'This item is listed twice.',
  country_not_allowed: 'Texts to this country are not allowed (sms.allowedCountries).',
})

/** The most issues one problem carries. */
export const MAX_ISSUES = 20

/**
 * One issue with its message from the catalog.
 *
 * @example
 * issue(['preferences', 0, 'type'], 'not_listed')
 */
export function issue(
  path: readonly (string | number)[],
  code: string,
  params: Readonly<Record<string, string | number>> = {},
  attribute = 'value',
): ValidationIssue {
  let message = ISSUE_MESSAGES[code] ?? 'The :attribute is invalid.'
  for (const [name, value] of Object.entries({ attribute, ...params }))
    message = message.replaceAll(`:${name}`, String(value))
  return {
    path: [...path],
    field: path.join('.'),
    code,
    ...(Object.keys(params).length === 0 ? {} : { params: { ...params } }),
    message,
  }
}

/**
 * An error raised on purpose by the API or the config: a code, a fixed message, a hint and, for
 * validation, the issues.
 *
 * @example
 * throw new NcError('notification_channels_validation_failed', { issues: [issue(['start'], 'invalid_time')] })
 */
export class NcError extends Error {
  /** The stable, lowercase code. */
  readonly code: NotificationChannelsErrorCode
  /** How to fix it. */
  readonly hint: string
  /** The HTTP status this error answers with. */
  readonly status: number
  /** For `notification_channels_validation_failed`: every issue (at most {@link MAX_ISSUES}). */
  readonly issues: readonly ValidationIssue[]

  constructor(
    code: NotificationChannelsErrorCode,
    options: {
      readonly message?: string
      readonly hint?: string
      readonly issues?: readonly ValidationIssue[]
    } = {},
  ) {
    const known = PROBLEMS[code]
    super(options.message ?? known.title)
    this.name = 'NcError'
    this.code = code
    this.hint = options.hint ?? known.hint
    this.status = known.status
    this.issues = (options.issues ?? []).slice(0, MAX_ISSUES)
  }
}

/**
 * Is `value` an {@link NcError}?
 *
 * @example
 * if (isNcError(error)) return problemFrom(error)
 */
export function isNcError(value: unknown): value is NcError {
  return value instanceof NcError
}

/**
 * A validation error for a list of issues.
 *
 * @example
 * throw invalid([issue(['preferences'], 'too_many_items', { max: 100 })])
 */
export function invalid(issues: readonly ValidationIssue[]): NcError {
  return new NcError('notification_channels_validation_failed', { issues })
}

/**
 * A config error naming the setting (a boot error: the app must not start half-configured).
 *
 * @example
 * throw configError('sms.driver must be "log" or "twilio"')
 */
export function configError(message: string): NcError {
  return new NcError('notification_channels_invalid_config', { message })
}

/**
 * A failed delivery. `retryable` says whether trying again later can help (a timeout, a 5xx, a
 * rate limit), as opposed to a refusal that will never change (a deleted webhook, a bad number).
 * A queue worker that sees the error retries the job as often as the job allows.
 *
 * @example
 * throw new ChannelDeliveryError('notification_channels_provider_rejected', 'slack', { retryable: false, status: 404 })
 */
export class ChannelDeliveryError extends Error {
  readonly code: NotificationChannelsErrorCode
  /** The channel that failed (`slack`). */
  readonly channel: string
  /** Whether a later retry can succeed. */
  readonly retryable: boolean
  /** The provider's HTTP status, when it answered. */
  readonly status: number | undefined
  /** A short, fixed reason of ours or the provider's error keyword (`no_service`), never free text. */
  readonly reason: string | undefined
  /** For a rate limit of ours: seconds until the window opens again. */
  readonly retryAfterSeconds: number | undefined

  constructor(
    code: NotificationChannelsErrorCode,
    channel: string,
    options: {
      readonly retryable: boolean
      readonly status?: number
      readonly reason?: string
      readonly message?: string
      readonly cause?: unknown
      readonly retryAfterSeconds?: number
    },
  ) {
    super(
      options.message ??
        `${PROBLEMS[code].title} (${channel}${options.status === undefined ? '' : `, HTTP ${options.status}`}). ${PROBLEMS[code].hint}`,
      options.cause === undefined ? undefined : { cause: options.cause },
    )
    this.name = 'ChannelDeliveryError'
    this.code = code
    this.channel = channel
    this.retryable = options.retryable
    this.status = options.status
    this.reason = options.reason
    this.retryAfterSeconds = options.retryAfterSeconds
  }
}

/**
 * Is `value` a {@link ChannelDeliveryError}?
 *
 * @example
 * if (isDeliveryError(error) && error.retryable) scheduleRetry()
 */
export function isDeliveryError(value: unknown): value is ChannelDeliveryError {
  return value instanceof ChannelDeliveryError
}

/**
 * Did the ORM refuse a statement because no tenant is active? Matched by name and code: the
 * framework 0.5.8 has two `TenantRequiredError` classes (RFC-0038 §11 gap 7).
 *
 * @example
 * if (isTenantRequired(error)) return problem('notification_channels_tenant_required')
 */
export function isTenantRequired(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { readonly code?: unknown }).code
  return error.name === 'TenantRequiredError' || code === 'tenant_required'
}

/**
 * Did the database refuse a duplicate? Matched by name and driver code so every engine counts.
 *
 * @example
 * if (isUniqueViolation(error)) return reread()
 */
export function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { readonly code?: unknown }).code
  return (
    error.name === 'UniqueViolationError' ||
    code === 'unique_violation' ||
    code === '23505' ||
    code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    code === 'ER_DUP_ENTRY'
  )
}

/**
 * A stable code for logs: the error's code, never its message (a message can quote data).
 *
 * @example
 * logger.warn('failed', { code: errorCode(error) })
 */
export function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { readonly code?: unknown }).code
    if (typeof code === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(code)) return code
    const name = (error as { readonly name?: unknown }).name
    if (typeof name === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(name)) return name
  }
  return 'error'
}
