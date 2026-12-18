import { createLarkChannel, Domain } from '@larksuiteoapi/node-sdk'
import type { ChatChannel } from './chat-channel.ts'
import { createLarkAlertSender } from './lark-alert-delivery.ts'
import { normalizeLarkQuote } from './lark-quote.ts'
import { closeLarkChannel, createLarkSdkOptions } from './lark-sdk.ts'

export interface LarkConfig {
  appId: string
  appSecret: string
  ownerOpenId: string
  testGroupId?: string
}

export function createLarkTransport(
  { appId, appSecret, ownerOpenId, testGroupId }: LarkConfig,
  signal: AbortSignal,
): ChatChannel {
  const channel = createLarkChannel({
    appId,
    appSecret,
    domain: Domain.Lark,
    transport: 'websocket',
    ...createLarkSdkOptions({ signal }),
    policy: {
      ...(ownerOpenId ? { dmMode: 'allowlist', dmAllowlist: [ownerOpenId] } : { dmMode: 'open' }),
      ...(testGroupId ? { groupAllowlist: [testGroupId], requireMention: false } : {}),
    },
    // Queue Codex turns ourselves so each incoming message can show progress immediately.
    safety: { chatQueue: { enabled: false } },
  })
  const getQuote = async (chatId: string, messageId: string, chatType: 'p2p' | 'group') => {
    const timeout = Promise.withResolvers<undefined>()
    const timer = setTimeout(() => timeout.resolve(undefined), 8_000).unref()
    try {
      const response = await Promise.race([
        channel.rawClient.im.v1.message.get({ path: { message_id: messageId } }),
        timeout.promise,
      ])
      return normalizeLarkQuote(
        chatId,
        messageId,
        response?.data?.items,
        channel.botIdentity,
        chatType,
      )
    } finally {
      clearTimeout(timer)
    }
  }
  channel.on('error', () => console.error('Lark could not process an incoming event.'))
  return {
    kind: 'lark',
    appId,
    ownerOpenId,
    testGroupId,
    getQuote,
    onMessage: (receive) => channel.on('message', receive),
    connect: () => channel.connect(),
    close: () => closeLarkChannel(channel),
    send: (chatId, content, destination) =>
      channel.send(
        chatId,
        content,
        destination && {
          replyTo: destination.replyTo,
          replyInThread: destination.replyInThread,
        },
      ),
    addReaction: (message) => channel.addReaction(message.messageId, 'OnIt'),
    removeReaction: (message, reactionId) => channel.removeReaction(message.messageId, reactionId),
    sendAlert: createLarkAlertSender(channel.rawClient.im.v1.message, (text) => text),
  }
}
