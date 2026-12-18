import { SocketModeClient } from '@slack/socket-mode'
import {
  LogLevel,
  WebClient,
  WebAPIPlatformError,
  WebAPIRateLimitedError,
  type Logger,
} from '@slack/web-api'
import type { ChatChannel, ChatMessage } from './chat-channel.ts'

export interface SlackConfig {
  appToken: string
  botToken: string
  ownerUserId: string
  channelId?: string
}

interface Envelope {
  ack: (response?: { text: string; response_type: 'ephemeral' }) => Promise<void>
  type: string
  body: {
    team_id?: string
    api_app_id?: string
    event_id?: string
    authorizations?: { user_id?: string; is_bot?: boolean }[]
    event?: {
      type?: string
      subtype?: string
      bot_id?: string
      user?: string
      channel?: string
      channel_type?: string
      ts?: string
      thread_ts?: string
      text?: string
    }
    user_id?: string
    channel_id?: string
    command?: string
    text?: string
    trigger_id?: string
  }
}

interface SlackSocket {
  on(event: 'slack_event', listener: (envelope: Envelope) => void): void
  start(): Promise<unknown>
  disconnect(): Promise<void>
}

// SDK logs can include the entire request or a signed WebSocket URL.
const logger: Logger = {
  getLevel: () => LogLevel.ERROR,
  setLevel() {},
  setName() {},
  debug() {},
  info() {},
  warn() {},
  error() {
    console.error('Slack SDK request or connection failed.')
  },
}
const clientOptions = { timeout: 10_000, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true }
const commands = new Set(['/prs', '/failed', '/session', '/review', '/merge'])
const timestamp = /^\d+\.\d+$/

function plainText(text: string) {
  // Resolve Slack's link target, never a potentially misleading display label.
  return text
    .replace(/<(https?:\/\/[^|>\s]+)(?:\|[^>]*)?>/gi, '$1')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
    .trim()
}

function splitText(text: string) {
  const chunks: string[] = []
  let chunk = ''
  for (const point of text) {
    const escaped =
      point === '&' ? '&amp;' : point === '<' ? '&lt;' : point === '>' ? '&gt;' : point
    if (chunk.length + escaped.length > 4000) {
      const boundary = chunk.lastIndexOf('\n') + 1
      const end = boundary >= 2000 ? boundary : chunk.length
      chunks.push(chunk.slice(0, end))
      chunk = chunk.slice(end)
    }
    chunk += escaped
  }
  if (chunk) chunks.push(chunk)
  return chunks
}

export async function createSlackTransport(
  { appToken, botToken, ownerUserId, channelId }: SlackConfig,
  web = new WebClient(botToken, { ...clientOptions, logger }),
  socket: SlackSocket = new SocketModeClient({ appToken, logger, clientOptions }),
): Promise<ChatChannel> {
  const auth = await web.auth.test()
  const team = auth.team_id
  const bot = auth.user_id
  if (!team || !bot || bot === ownerUserId) throw new Error('Invalid Slack identity.')
  const dm = (await web.conversations.open({ users: ownerUserId })).channel?.id ?? ''
  if (!dm.startsWith('D')) throw new Error('Invalid Slack DM.')
  const mention = new RegExp(`<@${bot}(?:\\|[^>]*)?>`, 'g')
  const seen = new Set<string>()

  function normalize({ type, body }: Envelope): ChatMessage | undefined {
    if (body.team_id !== team || (auth.app_id && body.api_app_id !== auth.app_id)) return
    if (type === 'slash_commands') {
      if (
        body.user_id !== ownerUserId ||
        body.channel_id !== dm ||
        !body.command ||
        !commands.has(body.command) ||
        !body.trigger_id
      )
        return
      return {
        chatId: dm,
        chatType: 'p2p',
        senderId: ownerUserId,
        // Slash commands have no message timestamp or reaction target.
        messageId: `command:${body.trigger_id}`,
        rawContentType: 'text',
        mentionedBot: false,
        content: plainText(`${body.command} ${body.text ?? ''}`),
      }
    }

    const event = body.event
    if (
      type !== 'events_api' ||
      !body.event_id ||
      event?.type !== 'message' ||
      event.user !== ownerUserId ||
      event.bot_id ||
      (event.subtype && event.subtype !== 'thread_broadcast') ||
      !event.ts ||
      !timestamp.test(event.ts) ||
      typeof event.text !== 'string' ||
      !event.channel
    )
      return
    if (
      body.authorizations?.length &&
      !body.authorizations.some((entry) => entry.is_bot && entry.user_id === bot)
    )
      return
    const direct = event.channel === dm && event.channel_type === 'im'
    if (!direct && event.channel_type !== 'channel' && event.channel_type !== 'group') return
    const root = event.thread_ts !== event.ts ? event.thread_ts : undefined
    if (root && !timestamp.test(root)) return
    const withoutMention = event.text.replace(mention, '')
    const mentionedBot = withoutMention !== event.text
    if (!direct && event.channel !== channelId) {
      // Like Lark, expose the ID only to the local operator on explicit discovery.
      if (channelId || !mentionedBot || withoutMention.trim() !== '/group-id') return
    }
    // Slack does not run slash commands in threads. Accept bare commands there and in DMs.
    const content = plainText(withoutMention).replace(
      /^(prs|failed|session|review|merge)(?=\s|$)/i,
      '/$1',
    )
    return {
      chatId: event.channel,
      chatType: direct ? 'p2p' : 'group',
      senderId: ownerUserId,
      messageId: event.ts,
      content,
      rawContentType: 'text',
      mentionedBot,
      threadId: root ?? (direct ? undefined : event.ts),
      rootId: root,
      replyToMessageId: root,
    }
  }

  async function sendText(channel: string, text: string, thread_ts?: string) {
    let messageId: string | undefined
    for (const part of splitText(text)) {
      const reply = await web.chat
        .postMessage({
          channel,
          text: part,
          thread_ts,
          mrkdwn: false,
          unfurl_links: false,
          unfurl_media: false,
        })
        .catch((error: unknown) => {
          // Never retry a whole alert after publishing a prefix of it.
          if (messageId) throw new Error('Partial Slack delivery.')
          throw error
        })
      if (!reply.ts) throw new Error('Slack did not confirm delivery.')
      messageId ??= reply.ts
    }
    if (!messageId) throw new Error('Empty Slack message.')
    return { messageId }
  }

  return {
    kind: 'slack',
    appId: `slack:${team}:${bot}`,
    ownerOpenId: ownerUserId,
    testGroupId: channelId,
    onMessage(receive) {
      socket.on('slack_event', (envelope) => {
        const message = normalize(envelope)
        const redirect = envelope.type === 'slash_commands' && !message
        void envelope
          .ack(
            redirect
              ? { response_type: 'ephemeral', text: '仅限已绑定的成员在 Bot 私聊中使用。' }
              : undefined,
          )
          .catch(() => console.error('Slack acknowledgement failed.'))
        if (!message) return
        const key = envelope.body.event_id ?? message.messageId
        if (seen.has(key)) return
        seen.add(key)
        if (seen.size > 4096) {
          const oldest = seen.values().next()
          if (!oldest.done) seen.delete(oldest.value)
        }
        void receive(message).catch(() =>
          console.error('Slack could not process an incoming event.'),
        )
      })
    },
    async connect() {
      const deadline = Promise.withResolvers<never>()
      const timer = setTimeout(
        () => deadline.reject(new Error('Slack handshake timed out.')),
        20_000,
      )
      try {
        await Promise.race([socket.start(), deadline.promise])
      } finally {
        clearTimeout(timer)
      }
    },
    close: () => socket.disconnect(),
    async getQuote(channel, messageId, type) {
      if (channel !== (type === 'p2p' ? dm : channelId) || !timestamp.test(messageId)) return
      const { messages } = await web.conversations.history({
        channel,
        latest: messageId,
        inclusive: true,
        limit: 1,
      })
      const root = messages?.find((m) => m.ts === messageId)
      if (root?.text && !root.hidden && root.subtype !== 'message_deleted')
        return plainText(root.text)
    },
    async send(chatId, content, destination) {
      const channel = chatId === ownerUserId ? dm : chatId
      if (channel !== dm && channel !== channelId) throw new Error('Unknown Slack destination.')
      if ('text' in content) return sendText(channel, content.text, destination?.threadId)
      const thread_ts = destination?.threadId ?? destination?.replyTo
      if (channel !== dm || !thread_ts) throw new Error('Slack screenshots require a DM thread.')
      await web.files.uploadV2({
        channel_id: channel,
        thread_ts,
        file: content.image.source,
        filename: 'pr-preview.png',
      })
      return { messageId: thread_ts }
    },
    async addReaction({ chatId, messageId }) {
      if (!timestamp.test(messageId)) return ''
      await web.reactions.add({ channel: chatId, timestamp: messageId, name: 'eyes' })
      return 'eyes'
    },
    async removeReaction({ chatId, messageId }, name) {
      await web.reactions.remove({ channel: chatId, timestamp: messageId, name })
    },
    async sendAlert({ recipientOpenId, text }) {
      if (recipientOpenId !== ownerUserId) return { kind: 'failed', reason: 'recipient_mismatch' }
      try {
        await sendText(dm, text)
        return { kind: 'sent' }
      } catch (error) {
        if (error instanceof WebAPIRateLimitedError) {
          return { kind: 'retry', reason: 'rate_limited', retryAfterMs: error.retryAfter * 1000 }
        }
        if (error instanceof WebAPIPlatformError)
          return { kind: 'failed', reason: 'slack_rejected' }
        return { kind: 'unknown', reason: 'delivery_unconfirmed' }
      }
    },
  }
}
