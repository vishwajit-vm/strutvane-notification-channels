/**
 * The Slack and Teams channels: both POST JSON to a webhook URL the notifiable gives
 * (`routeNotificationForSlack()` / `routeNotificationForTeams()`), checked against the channel's
 * host allow-list before the SSRF guard.
 *
 * A webhook URL is a secret (whoever has it can post to the channel): it is never logged, and a
 * failure names only the origin.
 *
 * @module
 */
import type { ChannelResult } from '@strutvane/framework'
import { ChannelDeliveryError } from '../errors.ts'
import { checkOutboundUrl } from '../hosts.ts'
import { SlackMessage } from '../messages/slack.ts'
import { TeamsMessage } from '../messages/teams.ts'
import { type ChannelDeps, type ChannelSpec, invalidMessage } from './pipeline.ts'

type Body = Readonly<Record<string, unknown>>

/** A provider error keyword we may log (`no_service`), never free text. */
const KEYWORD = /^[a-z][a-z0-9_]{0,39}$/

async function postJson(
  deps: ChannelDeps,
  channel: 'slack' | 'teams',
  url: URL,
  body: Body,
): Promise<ChannelResult> {
  const response = await deps.transport.post({
    channel,
    url,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body),
  })
  if (response.ok) return { status: 'sent' }
  const text = response.text().trim()
  throw new ChannelDeliveryError('notification_channels_provider_rejected', channel, {
    retryable: false,
    status: response.status,
    reason: KEYWORD.test(text) ? `${channel}_${text}` : `${channel}_rejected`,
  })
}

/**
 * The Slack channel's steps.
 *
 * @example
 * packageChannel(slackSpec(deps), deps)
 */
export function slackSpec(deps: ChannelDeps): ChannelSpec<URL, Body> {
  return {
    name: 'slack',
    rateLimit: deps.settings.slack.rateLimit,
    routeKey: (url) => url.href,
    async route(raw) {
      if (raw === undefined) return undefined
      return checkOutboundUrl(raw, {
        channel: 'slack',
        hosts: deps.settings.slack.hosts,
        environment: deps.environment,
      })
    },
    message(raw) {
      const message =
        raw instanceof SlackMessage
          ? raw
          : typeof raw === 'string'
            ? new SlackMessage(raw)
            : undefined
      if (message === undefined)
        throw invalidMessage('slack', ['toSlack() must return a SlackMessage or a string.'])
      const rendered = message.render(deps.environment)
      if (!rendered.ok) throw invalidMessage('slack', rendered.problems)
      return rendered.body
    },
    deliver: (url, body) => postJson(deps, 'slack', url, body),
  }
}

/**
 * The Teams channel's steps.
 *
 * @example
 * packageChannel(teamsSpec(deps), deps)
 */
export function teamsSpec(deps: ChannelDeps): ChannelSpec<URL, Body> {
  return {
    name: 'teams',
    rateLimit: deps.settings.teams.rateLimit,
    routeKey: (url) => url.href,
    async route(raw) {
      if (raw === undefined) return undefined
      return checkOutboundUrl(raw, {
        channel: 'teams',
        hosts: deps.settings.teams.hosts,
        environment: deps.environment,
      })
    },
    message(raw) {
      const message =
        raw instanceof TeamsMessage
          ? raw
          : typeof raw === 'string'
            ? new TeamsMessage(raw)
            : undefined
      if (message === undefined)
        throw invalidMessage('teams', ['toTeams() must return a TeamsMessage or a string.'])
      const rendered = message.render(deps.environment)
      if (!rendered.ok) throw invalidMessage('teams', rendered.problems)
      return rendered.body
    },
    deliver: (url, body) => postJson(deps, 'teams', url, body),
  }
}
