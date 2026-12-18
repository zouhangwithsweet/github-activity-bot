import type { AlertDelivery, AlertToDeliver } from './lark-alert-delivery.ts'

export interface ChatMessage {
  chatId: string
  chatType: 'p2p' | 'group'
  senderId: string
  messageId: string
  content: string
  rawContentType: string
  mentionedBot: boolean
  rootId?: string
  threadId?: string
  replyToMessageId?: string
}

export interface ChatChannel {
  kind: 'lark' | 'slack'
  appId: string
  ownerOpenId: string
  testGroupId?: string
  onMessage: (receive: (message: ChatMessage) => Promise<void>) => void
  connect: () => Promise<void>
  close: () => Promise<void>
  getQuote: (
    chatId: string,
    messageId: string,
    type: ChatMessage['chatType'],
  ) => Promise<string | undefined>
  send: (
    chatId: string,
    content: { text: string } | { image: { source: Buffer } },
    destination?: { replyTo: string; threadId?: string; replyInThread?: boolean },
  ) => Promise<{ messageId: string }>
  addReaction: (message: ChatMessage) => Promise<string>
  removeReaction: (message: ChatMessage, reactionId: string) => Promise<void>
  sendAlert: (alert: AlertToDeliver) => Promise<AlertDelivery>
}
