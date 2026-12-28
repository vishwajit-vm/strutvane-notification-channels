/**
 * The preference centre's JSON API (RFC-0038 §6), under `path` (`/api/_notification-channels`):
 *
 * | Route | What |
 * |---|---|
 * | `GET /preferences` | the types and channels on offer, and the caller's choices |
 * | `PUT /preferences` | store choices (`{ preferences: [{ type, channel, enabled }] }`) |
 * | `DELETE /preferences[?type=&channel=]` | forget one choice, or all |
 * | `GET /preferences/changes[?limit=]` | the caller's choices, newest change first (the screen) |
 * | `GET`, `PUT`, `DELETE /quiet-hours` | the caller's quiet hours |
 * | `GET`, `POST /push-subscriptions` | the caller's browsers; save one (`PushSubscription.toJSON()`) |
 * | `DELETE /push-subscriptions/{id}` | remove one of the caller's browsers |
 * | `GET /web-push/key` | the VAPID public key browsers subscribe with |
 *
 * **Whose data:** always the signed-in caller's own (`{ type: preferences.notifiable, id }`). No
 * route takes a user id, so there is nothing to enumerate or swap. Someone else's subscription id
 * answers the same 404 as one that doesn't exist.
 *
 * **Checks, in order:** signed in (401), a team when tenancy is on (403 `notification_channels_tenant_required`),
 * the optional `preferences.permission` (403), the write rate limit (429), then the request.
 * A database failure is a 503 (`notification_channels_unavailable`), logged by error name and code only.
 *
 * @module
 */
import type { AuthUser, CacheStore, HttpContext } from '@strutvane/framework'
import type { Logger, PermissionProvider } from '@strutvane/framework/contracts'
import { currentTenant } from '@strutvane/framework/database'
import { errorCode, isNcError, isTenantRequired, NcError } from '../errors.ts'
import type { PreferenceStore, Subject } from '../preferences/store.ts'
import type { NcSettings } from '../settings.ts'
import {
  checkForgetBody,
  checkPreferencesBody,
  checkQuietHoursBody,
  checkSubscriptionBody,
  MAX_CHANGE_OFFSET,
  offeredChannels,
  parseClearQuery,
  parseNoQuery,
  parsePage,
  subscriptionId,
} from './input.ts'
import { json, problem, problemFrom } from './respond.ts'

/**
 * Writes one user may make per minute (all write routes together). Below the framework's own
 * `throttle:api` default, so a single user can't use up the shared budget with preference writes.
 */
export const WRITES_PER_MINUTE = 30

/**
 * What the handlers need.
 *
 * @example
 * createHandlers({ store, settings, logger, tenancy: false, environment: 'production', permissions: () => undefined, rateStore: () => store })
 */
export interface HandlerOptions {
  readonly store: PreferenceStore
  readonly settings: NcSettings
  readonly logger: Logger
  /** The app uses tenancy: every route then needs a current tenant. */
  readonly tenancy: boolean
  readonly environment: string
  /** The app's permission provider, when bound (needed only with `preferences.permission`). */
  readonly permissions: () => PermissionProvider | undefined
  /** The rate-limit store for the write limit. */
  readonly rateStore: () => CacheStore
}

/** One function per route. */
export interface NcHandlers {
  preferences(ctx: HttpContext): Promise<Response>
  setPreferences(ctx: HttpContext): Promise<Response>
  clearPreferences(ctx: HttpContext): Promise<Response>
  changes(ctx: HttpContext): Promise<Response>
  quietHours(ctx: HttpContext): Promise<Response>
  setQuietHours(ctx: HttpContext): Promise<Response>
  clearQuietHours(ctx: HttpContext): Promise<Response>
  subscriptions(ctx: HttpContext): Promise<Response>
  subscribe(ctx: HttpContext): Promise<Response>
  unsubscribe(ctx: HttpContext): Promise<Response>
  /** `POST /push-subscriptions/forget` `{ endpoint }`: drop this browser (call it on sign-out). */
  forgetBrowser(ctx: HttpContext): Promise<Response>
  vapidKey(ctx: HttpContext): Promise<Response>
}

/**
 * Build the route handlers.
 *
 * @example
 * const handlers = createHandlers(options)
 * router.get('/preferences', (ctx) => handlers.preferences(ctx))
 */
export function createHandlers(options: HandlerOptions): NcHandlers {
  const { store, settings } = options
  const prefs = settings.preferences
  const pushOn = settings.channels.includes('web-push') && settings.webPush.keys !== undefined

  const serve = async (
    ctx: HttpContext,
    work: (subject: Subject) => Promise<Response>,
    write = false,
  ): Promise<Response> => {
    try {
      const user: AuthUser | null = ctx.user
      if (user === null) return problem('notification_channels_unauthenticated')
      if (options.tenancy && currentTenant() === undefined)
        return problem('notification_channels_tenant_required')
      if (prefs.permission !== null) {
        const permissions = options.permissions()
        if (
          permissions === undefined ||
          (await permissions.can(user, prefs.permission)).allowed !== true
        )
          return problem('notification_channels_forbidden')
      }
      const subject: Subject = { type: prefs.notifiable, id: String(user.id) }
      if (write) {
        const key = `notification-channels:api:${currentTenant() ?? '_'}:${subject.type}:${subject.id}`
        if ((await options.rateStore().increment(key, 1, 60)) > WRITES_PER_MINUTE)
          return problem('notification_channels_rate_limited')
      }
      return await work(subject)
    } catch (error) {
      if (isNcError(error)) return problemFrom(error)
      if (isTenantRequired(error)) return problem('notification_channels_tenant_required')
      if (isRequestError(error)) throw error
      options.logger.warn('notification-channels: a request failed', {
        error: error instanceof Error ? error.name : typeof error,
        code: errorCode(error),
      })
      return problem('notification_channels_unavailable')
    }
  }

  const needPush = (): void => {
    if (!pushOn) throw new NcError('notification_channels_not_found')
  }

  return {
    preferences: (ctx) =>
      serve(ctx, async (subject) => {
        parseNoQuery(ctx.query)
        const stored = await store.preferences(subject)
        return json(200, {
          data: {
            channels: offeredChannels(settings),
            types: Object.values(prefs.types).map((type) => ({
              type: type.type,
              label: type.label,
              labelKey: type.labelKey,
              channels: type.channels ?? offeredChannels(settings),
              default: type.default,
              locked: type.locked,
            })),
            preferences: stored.map((row) => ({
              type: row.type,
              channel: row.channel,
              enabled: row.enabled,
            })),
          },
        })
      }),
    setPreferences: (ctx) =>
      serve(
        ctx,
        async (subject) => {
          parseNoQuery(ctx.query)
          const choices = checkPreferencesBody(await ctx.body(), settings)
          await store.setPreferences(subject, choices)
          return json(200, { data: choices })
        },
        true,
      ),
    clearPreferences: (ctx) =>
      serve(
        ctx,
        async (subject) => {
          const which = parseClearQuery(ctx.query)
          await store.clearPreferences(subject, which)
          return json(204, null)
        },
        true,
      ),
    changes: (ctx) =>
      serve(ctx, async (subject) => {
        const { limit, offset } = parsePage(ctx.query)
        const rows = (await store.preferences(subject, offset + limit + 1)).slice(offset)
        const hasMore = rows.length > limit && offset + limit < MAX_CHANGE_OFFSET
        return json(200, {
          data: rows.slice(0, limit).map((row) => ({
            id: `${row.type}:${row.channel}`,
            type: row.type,
            label: row.type === '*' ? '*' : (prefs.types[row.type]?.label ?? row.type),
            channel: row.channel,
            enabled: row.enabled,
            updated_at: row.updatedAt ?? null,
          })),
          meta: {
            page: { size: limit, hasMore, nextCursor: hasMore ? String(offset + limit) : null },
          },
        })
      }),
    quietHours: (ctx) =>
      serve(ctx, async (subject) => {
        parseNoQuery(ctx.query)
        return json(200, { data: (await store.quietHours(subject)) ?? null })
      }),
    setQuietHours: (ctx) =>
      serve(
        ctx,
        async (subject) => {
          parseNoQuery(ctx.query)
          const window = checkQuietHoursBody(await ctx.body())
          await store.setQuietHours(subject, window)
          return json(200, { data: window })
        },
        true,
      ),
    clearQuietHours: (ctx) =>
      serve(
        ctx,
        async (subject) => {
          parseNoQuery(ctx.query)
          await store.clearQuietHours(subject)
          return json(204, null)
        },
        true,
      ),
    subscriptions: (ctx) =>
      serve(ctx, async (subject) => {
        needPush()
        parseNoQuery(ctx.query)
        return json(200, { data: await store.subscriptions(subject) })
      }),
    subscribe: (ctx) =>
      serve(
        ctx,
        async (subject) => {
          needPush()
          parseNoQuery(ctx.query)
          const input = checkSubscriptionBody(await ctx.body(), settings, options.environment)
          const id = await store.subscribe(subject, input, settings.webPush.maxSubscriptions)
          return json(201, { data: { id } })
        },
        true,
      ),
    unsubscribe: (ctx) =>
      serve(
        ctx,
        async (subject) => {
          needPush()
          parseNoQuery(ctx.query)
          const id = subscriptionId(ctx.param('id'))
          if (id === undefined || !(await store.unsubscribe(subject, id)))
            return problem('notification_channels_not_found')
          return json(204, null)
        },
        true,
      ),
    forgetBrowser: (ctx) =>
      serve(
        ctx,
        async () => {
          needPush()
          parseNoQuery(ctx.query)
          // 204 whether or not a row existed: the answer says nothing about other users.
          await store.forgetEndpoint(checkForgetBody(await ctx.body()))
          return json(204, null)
        },
        true,
      ),
    vapidKey: (ctx) =>
      serve(ctx, async () => {
        needPush()
        parseNoQuery(ctx.query)
        return json(200, { data: { publicKey: settings.webPush.keys?.publicKey ?? null } })
      }),
  }
}

/** A 4xx the framework raised about the request itself (415, 413, malformed JSON). */
function isRequestError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const status = (error as { readonly status?: unknown }).status
  return typeof status === 'number' && status >= 400 && status < 500
}
