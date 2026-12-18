import type { LarkConfig } from './lark-channel.ts'
import type { SlackConfig } from './slack-channel.ts'

export class BotStartupError extends Error {
  readonly stage: 'configuration' | 'lark' | 'slack' | 'webhook'
  readonly code: string

  constructor(stage: BotStartupError['stage'], code: string, message: string) {
    super(message)
    this.stage = stage
    this.code = code
  }
}

export const configurationError = (message: string) =>
  new BotStartupError('configuration', 'invalid_configuration', message)

export function readChatConfig(env: NodeJS.ProcessEnv) {
  const appId = env.LARK_APP_ID?.trim()
  const appSecret = env.LARK_APP_SECRET?.trim()
  const ownerOpenId = env.LARK_OWNER_OPEN_ID?.trim() ?? ''
  const testGroupId = env.LARK_TEST_GROUP_CHAT_ID?.trim()
  const appToken = env.SLACK_APP_TOKEN?.trim()
  const botToken = env.SLACK_BOT_TOKEN?.trim()
  const ownerUserId = env.SLACK_OWNER_USER_ID?.trim()
  const channelId = env.SLACK_CHANNEL_ID?.trim()
  let lark: LarkConfig | undefined
  let slack: SlackConfig | undefined
  if (appId || appSecret || ownerOpenId || testGroupId) {
    if (!appId || !appSecret)
      throw configurationError('Set LARK_APP_ID and LARK_APP_SECRET together.')
    if (ownerOpenId && !ownerOpenId.startsWith('ou_')) {
      throw configurationError('LARK_OWNER_OPEN_ID must be the open_id for this Lark app.')
    }
    if (testGroupId && (!testGroupId.startsWith('oc_') || !ownerOpenId)) {
      throw configurationError(
        'Set LARK_TEST_GROUP_CHAT_ID to a group chat_id and set LARK_OWNER_OPEN_ID.',
      )
    }
    lark = { appId, appSecret, ownerOpenId, testGroupId }
  }
  if (appToken || botToken || ownerUserId || channelId) {
    if (
      !appToken?.startsWith('xapp-') ||
      !botToken?.startsWith('xoxb-') ||
      !ownerUserId ||
      !/^[UW][A-Z0-9]+$/.test(ownerUserId) ||
      (channelId && !/^[CG][A-Z0-9]+$/.test(channelId))
    ) {
      throw new BotStartupError(
        'slack',
        'invalid_configuration',
        'Set SLACK_APP_TOKEN (xapp-), SLACK_BOT_TOKEN (xoxb-), SLACK_OWNER_USER_ID (U/W), and optionally SLACK_CHANNEL_ID (C/G).',
      )
    }
    slack = { appToken, botToken, ownerUserId, channelId }
  }
  if (!lark && !slack) throw configurationError('Configure a Lark or Slack application.')
  return {
    lark,
    slack,
    alerts: {
      lark: Boolean(lark && env.LARK_GITHUB_ALERTS?.trim() === '1'),
      slack: Boolean(slack && env.SLACK_GITHUB_ALERTS?.trim() === '1'),
    },
  }
}
