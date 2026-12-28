/**
 * The web push channel: one notification to every browser the user subscribed (stored through
 * the API, `POST <path>/push-subscriptions`), encrypted per browser (RFC 8291) and signed with the
 * app's VAPID key (RFC 8292).
 *
 * Routes: a keyed notifiable's stored subscriptions (read in the delivery's tenant), or what
 * `routeNotificationForWebPush()` returns (a `PushSubscription.toJSON()` object or a list), which
 * is also how an anonymous route works. Every endpoint passes the push-service host allow-list and
 * the SSRF guard.
 *
 * Answers: 2xx sent (the subscription's `last_used_at` is updated); 404 or 410 means the browser
 * unsubscribed, so the stored subscription is deleted; 429/5xx are retried by the transport;
 * anything else is a refusal (403 usually means the VAPID keys changed since the browser
 * subscribed).
 *
 * The rate limit counts one per notification, not per browser. When some browsers got it and
 * others failed, the result is `sent` and the failures are logged: retrying the job would send a
 * duplicate to the browsers that already have it.
 *
 * @module
 */
import { createHash } from 'node:crypto'
import type { ChannelResult } from '@strutvane/framework'
import { runWithTenant } from '@strutvane/framework/database'
import { ChannelDeliveryError, errorCode, isDeliveryError } from '../errors.ts'
import { checkOutboundUrl } from '../hosts.ts'
import { type RenderedPush, WebPushMessage } from '../messages/web-push.ts'
import { LOG_MODULE } from '../names.ts'
import type { PushTarget } from '../preferences/store.ts'
import { encryptPayload, subscriptionKeys, vapidAuthorization } from '../push/crypto.ts'
import { type ChannelDeps, type ChannelSpec, invalidMessage } from './pipeline.ts'

/**
 * Bookkeeping after a send (last used, forget a gone subscription), in the delivery's tenant. A
 * failure here must not turn a delivered push into a failed (and retried, so duplicated) one.
 */
async function bestEffort(tenantId: string | undefined, work: () => Promise<void>): Promise<void> {
  try {
    await (tenantId === undefined ? work() : runWithTenant(tenantId, work))
  } catch {
    // Nothing to do: the next send repeats the bookkeeping.
  }
}

/**
 * A push `Topic` from the notification id: 32 base64url characters (RFC 8030's limit), the same
 * for every redelivery of the notification.
 *
 * @example
 * topicFor('0193…') // 'q2v…'
 */
export function topicFor(id: string): string {
  return createHash('sha256').update(id).digest('base64url').slice(0, 32)
}

/** The most subscriptions one route may list. */
export const MAX_ROUTE_SUBSCRIPTIONS = 10

/** A subscription ready to send to; `id` when it is stored (so a 410 can delete it). */
interface PushRoute {
  readonly id: number | undefined
  readonly endpoint: URL
  readonly p256dh: string
  readonly auth: string
}

function invalidRoute(reason: string): ChannelDeliveryError {
  return new ChannelDeliveryError('notification_channels_invalid_route', 'web-push', {
    retryable: false,
    reason,
  })
}

/**
 * Read `PushSubscription.toJSON()` (`{ endpoint, keys: { p256dh, auth } }`), or `undefined` when
 * it isn't one.
 *
 * @example
 * parseSubscription({ endpoint: 'https://fcm.googleapis.com/…', keys: { p256dh: '…', auth: '…' } })
 */
export function parseSubscription(
  value: unknown,
): { readonly endpoint: string; readonly p256dh: string; readonly auth: string } | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { endpoint, keys } = value as { readonly endpoint?: unknown; readonly keys?: unknown }
  if (typeof endpoint !== 'string' || typeof keys !== 'object' || keys === null) return undefined
  const { p256dh, auth } = keys as { readonly p256dh?: unknown; readonly auth?: unknown }
  if (typeof p256dh !== 'string' || typeof auth !== 'string') return undefined
  if (p256dh.length > 128 || auth.length > 64) return undefined
  return { endpoint, p256dh, auth }
}

/**
 * The web push channel's steps.
 *
 * @example
 * packageChannel(webPushSpec(deps), deps)
 */
export function webPushSpec(deps: ChannelDeps): ChannelSpec<readonly PushRoute[], RenderedPush> {
  const settings = deps.settings.webPush
  const check = (
    endpoint: string,
    p256dh: string,
    auth: string,
    id: number | undefined,
  ): PushRoute => {
    const url = checkOutboundUrl(endpoint, {
      channel: 'web-push',
      hosts: settings.hosts,
      environment: deps.environment,
    })
    if (subscriptionKeys({ p256dh, auth }) === undefined) throw invalidRoute('invalid_keys')
    return { id, endpoint: url, p256dh, auth }
  }
  return {
    name: 'web-push',
    rateLimit: settings.rateLimit,
    async route(raw, _notifiable, delivery) {
      if (raw !== undefined) {
        const list = Array.isArray(raw) ? raw : [raw]
        if (list.length === 0) return undefined
        if (list.length > MAX_ROUTE_SUBSCRIPTIONS) throw invalidRoute('too_many_subscriptions')
        return list.map((item) => {
          const parsed = parseSubscription(item)
          if (parsed === undefined) throw invalidRoute('not_a_subscription')
          return check(parsed.endpoint, parsed.p256dh, parsed.auth, undefined)
        })
      }
      const key = delivery.notifiable
      if (key === undefined) return undefined
      const read = (): Promise<PushTarget[]> => deps.store.pushTargets(key)
      const targets =
        delivery.tenantId === undefined
          ? await read()
          : await runWithTenant(delivery.tenantId, read)
      if (targets.length === 0) return undefined
      const routes: PushRoute[] = []
      for (const target of targets) {
        try {
          routes.push(check(target.endpoint, target.p256dh, target.auth, target.id))
        } catch {
          // A stored subscription the current allow-list refuses (hosts changed): drop it.
          await bestEffort(delivery.tenantId, () => deps.store.forget(target.id))
        }
      }
      return routes.length === 0 ? undefined : routes
    },
    message(raw) {
      if (!(raw instanceof WebPushMessage))
        throw invalidMessage('web-push', ['toWebPush() must return a WebPushMessage.'])
      const rendered = raw.render(deps.environment, {
        appUrl: deps.appUrl,
        allowExternalUrls: settings.allowExternalUrls,
      })
      if (!rendered.ok) throw invalidMessage('web-push', rendered.problems)
      return rendered
    },
    async deliver(routes, message, delivery): Promise<ChannelResult> {
      const keys = settings.keys
      if (keys === undefined)
        throw new ChannelDeliveryError('notification_channels_invalid_config', 'web-push', {
          retryable: false,
          reason: 'vapid_missing',
        })
      const payload = Buffer.from(message.payload, 'utf8')
      let sent = 0
      let gone = 0
      let failure: unknown
      // A push service replaces an undelivered push with the same Topic, so a redelivery of this
      // notification (an ambiguous timeout) can't show twice (RFC 8030 §5.4).
      const topic = message.topic ?? topicFor(delivery.id)
      for (const route of routes) {
        const target = route.id === undefined ? route.endpoint.href : `subscription:${route.id}`
        if (await deps.ledger.seen(delivery.id, 'web-push', target)) {
          sent++
          continue
        }
        try {
          const keysOf = subscriptionKeys({ p256dh: route.p256dh, auth: route.auth })
          if (keysOf === undefined) throw invalidRoute('invalid_keys')
          const response = await deps.transport.post({
            channel: 'web-push',
            public: true,
            url: route.endpoint,
            headers: {
              authorization: vapidAuthorization(route.endpoint.origin, keys, deps.now()),
              'content-encoding': 'aes128gcm',
              'content-type': 'application/octet-stream',
              ttl: String(message.ttl ?? settings.ttlSeconds),
              urgency: message.urgency,
              topic,
            },
            body: encryptPayload(payload, keysOf),
          })
          if (response.ok) {
            sent++
            await deps.ledger.record(delivery.id, 'web-push', target)
            const stored = route.id
            if (stored !== undefined)
              await bestEffort(delivery.tenantId, () =>
                deps.store.touch(stored, new Date(deps.now())),
              )
          } else if (response.status === 404 || response.status === 410) {
            gone++
            const stored = route.id
            if (stored !== undefined)
              await bestEffort(delivery.tenantId, () => deps.store.forget(stored))
          } else
            throw new ChannelDeliveryError('notification_channels_provider_rejected', 'web-push', {
              retryable: false,
              status: response.status,
              reason:
                response.status === 403 || response.status === 401
                  ? 'vapid_rejected'
                  : 'push_rejected',
            })
        } catch (error) {
          failure = error
          deps.logger.warn('web push to one browser failed', {
            module: LOG_MODULE,
            channel: 'web-push',
            id: delivery.id,
            origin: route.endpoint.origin,
            code: errorCode(error),
          })
        }
      }
      if (sent > 0) return { status: 'sent' }
      if (failure !== undefined) {
        if (isDeliveryError(failure)) throw failure
        throw new ChannelDeliveryError('notification_channels_network', 'web-push', {
          retryable: true,
          reason: 'unexpected',
          cause: failure,
        })
      }
      return { status: 'skipped', reason: gone > 0 ? 'subscriptions_gone' : 'no_route' }
    },
  }
}
