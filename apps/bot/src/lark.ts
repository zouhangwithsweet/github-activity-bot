// Historical entrypoint used by the desktop launcher and pnpm lark.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { LarkChannelError } from '@larksuiteoapi/node-sdk'
import { BotStartupError, configurationError, readChatConfig } from './bot-config.ts'
import type { ChatChannel } from './chat-channel.ts'
import { attachChatChannel } from './chat-runtime.ts'
import {
  createGitHubNotificationsQuery,
  createPullRequestActivityQuery,
} from './github-activity.ts'
import { runGitHubAlerts } from './github-alert-worker.ts'
import { createPullRequestMerger } from './github-merge.ts'
import { createPullRequestPreviewQuery } from './github-preview.ts'
import { createGitHubStarQueries } from './github-stars.ts'
import { createGitHubWebhookServer } from './github-webhook.ts'
import {
  createPullRequestChecksQuery,
  createPullRequestDetailQuery,
  createPullRequestQuery,
  createPullRequestReviewsQuery,
  isRepositoryName,
} from './github.ts'
import { createLarkTransport } from './lark-channel.ts'
import { createPullRequestReview } from './pull-request-review.ts'
import { createSlackTransport } from './slack-channel.ts'

const webhookStartupCodes = new Set(['EADDRINUSE', 'EACCES', 'EPERM', 'EADDRNOTAVAIL'])

// Share identical in-flight reads, keeping alert cursors and delivery state per recipient.
function sharePoll<Args extends unknown[], Result>(read: (...args: Args) => Promise<Result>) {
  const active = new Map<string, Promise<Result>>()
  return (...args: Args) => {
    const key = JSON.stringify(args)
    const pending = active.get(key)
    if (pending) return pending
    const result = read(...args).finally(() => active.delete(key))
    active.set(key, result)
    return result
  }
}

async function main() {
  const { lark, slack, alerts } = readChatConfig(process.env)
  const alertsEnabled = alerts.lark || alerts.slack
  const ciPollSeconds = Number(process.env.GH_ACTIVITY_POLL_SECONDS?.trim() || 120)
  const starRepoSource = process.env.GH_STAR_REPO_SOURCE?.trim() || undefined
  const starRepositories = (process.env.GH_STAR_REPOSITORIES ?? '')
    .split(',')
    .map((repository) => repository.trim())
    .filter(Boolean)
  const starsEnabled = Boolean(starRepoSource || starRepositories.length)
  const starPollSeconds = Number(process.env.GH_STAR_POLL_SECONDS?.trim() || 300)
  const starWebhookSetting = process.env.GH_STAR_WEBHOOK?.trim() || undefined
  const starWebhookEnabled =
    starWebhookSetting === '1' || (!starsEnabled && starWebhookSetting !== '0')
  const webhookSecret = process.env.GH_WEBHOOK_SECRET?.trim()
  const webhookRepository = process.env.GH_WEBHOOK_REPOSITORY?.trim()
  const webhookPort = Number(process.env.GH_WEBHOOK_PORT?.trim() || 8787)
  const configuredQuery = createPullRequestQuery()
  const configuredDetailQuery = createPullRequestDetailQuery()
  const configuredChecksQuery = createPullRequestChecksQuery()
  const configuredReviewsQuery = createPullRequestReviewsQuery()
  const merger = createPullRequestMerger()

  if (lark && (alerts.lark || starsEnabled) && !lark.ownerOpenId) {
    throw configurationError('Set LARK_OWNER_OPEN_ID to enable GitHub alerts.')
  }
  if (
    starRepoSource !== undefined &&
    starRepoSource !== 'watched' &&
    starRepoSource !== 'accessible'
  ) {
    throw configurationError('GH_STAR_REPO_SOURCE must be watched or accessible.')
  }
  if (starRepositories.some((repository) => !isRepositoryName(repository))) {
    throw configurationError('GH_STAR_REPOSITORIES must contain comma-separated owner/repo names.')
  }
  if (
    starsEnabled &&
    (!Number.isInteger(starPollSeconds) || starPollSeconds < 60 || starPollSeconds > 86400)
  ) {
    throw configurationError('GH_STAR_POLL_SECONDS must be a whole number between 60 and 86400.')
  }
  if (
    starWebhookSetting !== undefined &&
    starWebhookSetting !== '0' &&
    starWebhookSetting !== '1'
  ) {
    throw configurationError('GH_STAR_WEBHOOK must be 0 or 1.')
  }
  if (webhookSecret || webhookRepository) {
    if (
      !alertsEnabled ||
      !webhookSecret ||
      !webhookRepository ||
      !isRepositoryName(webhookRepository)
    ) {
      throw configurationError(
        'GitHub Webhooks require enabled GitHub alerts, GH_WEBHOOK_SECRET, and GH_WEBHOOK_REPOSITORY as owner/repo.',
      )
    }
    if (!Number.isInteger(webhookPort) || webhookPort < 1 || webhookPort > 65535) {
      throw configurationError('GH_WEBHOOK_PORT must be a whole TCP port between 1 and 65535.')
    }
  }
  if (
    alertsEnabled &&
    (!Number.isInteger(ciPollSeconds) || ciPollSeconds < 30 || ciPollSeconds > 86400)
  ) {
    throw configurationError(
      'GH_ACTIVITY_POLL_SECONDS must be a whole number between 30 and 86400.',
    )
  }
  if (
    (lark?.ownerOpenId || slack) &&
    (!configuredQuery ||
      !configuredDetailQuery ||
      !configuredChecksQuery ||
      !configuredReviewsQuery)
  ) {
    throw configurationError('Set GH_TOKEN or GH_ORG_TOKEN to enable PR queries.')
  }

  const shutdown = new AbortController()
  const missingGitHubToken = () => Promise.reject(new Error('GitHub token is missing.'))
  const query = configuredQuery ?? missingGitHubToken
  const github = {
    list: query,
    detail: configuredDetailQuery ?? missingGitHubToken,
    checks: configuredChecksQuery ?? missingGitHubToken,
    reviews: configuredReviewsQuery ?? missingGitHubToken,
  }
  const reviewPullRequest = createPullRequestReview({
    detail: github.detail,
    preview: createPullRequestPreviewQuery(),
    signal: shutdown.signal,
  })
  const stateDir =
    process.env.LARK_MEMORY_DIR?.trim() || join(homedir(), '.local', 'state', 'github-activity-bot')
  const queryCi = alertsEnabled ? createPullRequestActivityQuery() : undefined
  const queryInbox = alertsEnabled ? createGitHubNotificationsQuery() : undefined
  const queryStars = starsEnabled
    ? createGitHubStarQueries({
        source: starRepoSource,
        repositories: starRepositories,
      })
    : undefined
  if (starsEnabled && !queryStars) {
    throw configurationError('Set GH_TOKEN or GH_ORG_TOKEN to enable Star polling.')
  }
  const secrets = [
    lark?.appSecret,
    slack?.appToken,
    slack?.botToken,
    process.env.GH_TOKEN?.trim(),
    process.env.GITHUB_TOKEN?.trim(),
    process.env.GH_ORG_TOKEN?.trim(),
    process.env.GH_NOTIFICATIONS_TOKEN?.trim(),
    process.env.GH_MERGE_TOKEN?.trim(),
    webhookSecret,
  ].filter((value): value is string => Boolean(value))
  const redact = (text: string) =>
    secrets.reduce(
      (value, secret) => value.replaceAll(secret, '[redacted]'),
      text.replace(/\b(?:github_pat_|gh[pousr]_|xoxb-|xapp-)[A-Za-z0-9_-]+/g, '[redacted]'),
    )

  const sharedCi = queryCi && sharePoll(queryCi)
  const sharedChecks = configuredChecksQuery && sharePoll(configuredChecksQuery)
  const sharedStars = queryStars && {
    listRepositories: sharePoll(queryStars.listRepositories.bind(queryStars)),
    readStarCount: sharePoll(queryStars.readStarCount.bind(queryStars)),
  }
  const reviews = { run: reviewPullRequest }
  const chats: { channel: ChatChannel; runtime: ReturnType<typeof attachChatChannel> }[] = []
  const workers: Promise<void>[] = []
  let webhook: ReturnType<typeof createGitHubWebhookServer> | undefined
  async function close() {
    shutdown.abort()
    const results = await Promise.allSettled([
      webhook?.close(),
      ...workers,
      ...chats.map(({ channel }) => channel.close()),
    ])
    const closed = await Promise.allSettled(chats.map(({ runtime }) => runtime.close()))
    if ([...results, ...closed].some((result) => result.status === 'rejected')) {
      console.error('Could not close all Bot components.')
      process.exitCode = 1
    }
  }

  let starting: ChatChannel['kind'] | 'webhook' = 'slack'
  try {
    const add = (channel: ChatChannel) => {
      const runtime = attachChatChannel(channel, {
        github,
        merger,
        reviews,
        stateDir,
        signal: shutdown.signal,
        redact,
        enableAlerts: Boolean((alerts[channel.kind] && queryCi) || queryStars),
      })
      chats.push({ channel, runtime })
    }
    if (slack) add(await createSlackTransport(slack))
    starting = 'lark'
    if (lark) add(createLarkTransport(lark, shutdown.signal))
    await Promise.all(
      chats.map(async ({ channel }) => {
        try {
          await channel.connect()
        } catch (error) {
          starting = channel.kind
          throw error
        }
      }),
    )

    if (webhookSecret && webhookRepository) {
      starting = 'webhook'
      webhook = createGitHubWebhookServer({
        secret: webhookSecret,
        repository: webhookRepository,
        receive(deliveryId, event, receivedAt) {
          let accepted = false
          for (const { channel, runtime } of chats) {
            if (
              alerts[channel.kind] &&
              runtime.alertStore?.receiveWebhook(deliveryId, event, receivedAt)
            ) {
              accepted = true
            }
          }
          return accepted
        },
      })
      await webhook.listen({ host: '127.0.0.1', port: webhookPort })
      console.log(`GitHub Webhook listening on 127.0.0.1:${webhookPort}/webhooks/github.`)
    }
  } catch (error) {
    await close()
    let code = 'unknown'
    if (error instanceof LarkChannelError) code = error.code
    if (
      starting === 'webhook' &&
      error instanceof Error &&
      'code' in error &&
      typeof error.code === 'string' &&
      webhookStartupCodes.has(error.code)
    )
      code = error.code
    const component = { lark: 'Lark', slack: 'Slack', webhook: 'GitHub Webhook' }[starting]
    throw new BotStartupError(starting, code, `Could not start ${component} (${code}).`)
  }

  console.log(
    slack
      ? lark
        ? 'Connected to Lark and Slack.'
        : 'Connected to Slack via Socket Mode.'
      : 'Connected to Lark via WebSocket.',
  )
  if (lark && !lark.ownerOpenId) {
    console.log(
      'Send the bot a private text message to see your open_id here, then set LARK_OWNER_OPEN_ID and restart.',
    )
  }
  for (const { channel, runtime } of chats) {
    if (!runtime.alertStore) continue
    const enabled = alerts[channel.kind]
    workers.push(
      runGitHubAlerts({
        store: runtime.alertStore,
        recipientOpenId: channel.ownerOpenId,
        queryCi: enabled ? sharedCi : undefined,
        queryChecks: sharedChecks,
        queryInbox: enabled ? queryInbox : undefined,
        queryStars: sharedStars,
        webhookRepository: enabled ? webhookRepository : undefined,
        starWebhookEnabled: enabled && starWebhookEnabled,
        send: (alert) => channel.sendAlert({ ...alert, text: redact(alert.text) }),
        signal: shutdown.signal,
        ciIntervalMs: ciPollSeconds * 1_000,
        starIntervalMs: starPollSeconds * 1_000,
        report: (stage, fields) =>
          console.log(
            JSON.stringify({
              timestamp: new Date().toISOString(),
              event: `github_alert.${stage}`,
              channel: channel.kind,
              ...fields,
            }),
          ),
      }),
    )
  }
  const stop = () => {
    if (!shutdown.signal.aborted) void close()
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

try {
  await main()
} catch (error) {
  const diagnostic = error instanceof BotStartupError ? error : undefined
  console.log(
    `github-activity-bot startup_failed ${diagnostic?.stage ?? 'bot'} ${diagnostic?.code ?? 'unknown'}`,
  )
  console.error(diagnostic?.message ?? 'GitHub Activity Bot could not start.')
  process.exitCode = 1
}
