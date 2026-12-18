import { createHash } from 'node:crypto'
import { LarkChannelError } from '@larksuiteoapi/node-sdk'
import { CodexAnswerError, openGitHubConversation, type GitHubConversationTools } from './agent.ts'
import type { ChatChannel } from './chat-channel.ts'
import { openGitHubAlertStore } from './github-alert-store.ts'
import type { createPullRequestMerger } from './github-merge.ts'
import { createPublicRepositoryQuery } from './github.ts'
import { createLarkGroupRouter } from './lark-group.ts'
import { processLarkGroupTurn, trackGroupGitHubAccess } from './lark-group-work.ts'
import {
  answerLarkMessage,
  createLarkConversations,
  larkSessionStatus,
  openRememberedConversation,
  parseLarkSessionCommand,
  startLarkProgress,
  type LarkSessionCommand,
  type LarkSessionEvent,
} from './lark-handler.ts'
import { openLarkMemory } from './lark-memory.ts'
import { createLarkMergeFlow } from './lark-merge.ts'
import { openLarkMergeStore } from './lark-merge-store.ts'
import type { GetLarkQuote } from './lark-quote.ts'
import type { createPullRequestReview, PullRequestReviewReport } from './pull-request-review.ts'

interface ChatOptions {
  github: GitHubConversationTools
  merger: ReturnType<typeof createPullRequestMerger>
  reviews: { run: ReturnType<typeof createPullRequestReview>; active?: Promise<void> }
  stateDir: string
  signal: AbortSignal
  enableAlerts: boolean
  redact: (text: string) => string
}

export function attachChatChannel(channel: ChatChannel, options: ChatOptions) {
  const { appId, ownerOpenId, testGroupId, getQuote } = channel
  const { github, merger, reviews, stateDir, signal, enableAlerts, redact } = options
  const memory = ownerOpenId ? openLarkMemory(stateDir, { appId, ownerOpenId }) : undefined
  const logSession = (
    scope: string,
    { action, ...fields }: LarkSessionEvent | { action: 'reset_requested' | 'command_failed' },
  ) => {
    console.log(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        event: `${channel.kind}.session_${action}`,
        kind: scope.startsWith('dm:') ? 'dm' : 'group',
        scope: createHash('sha256').update(scope).digest('hex').slice(0, 12),
        ...fields,
      }),
    )
  }
  const openSession = (tools: GitHubConversationTools, name: string, resume?: string) =>
    openGitHubConversation(tools, signal, memory && { cwd: memory.cwd, resume }, name)
  const conversations = createLarkConversations((chatId) => {
    const scope = `dm:${chatId}`
    return openRememberedConversation(
      scope,
      memory,
      (resume) => openSession(github, 'GitHub Bot · 私聊', resume),
      (event) => logSession(scope, event),
    )
  })
  const groups = createLarkGroupRouter({
    ownerOpenId,
    allowedChatIds: testGroupId ? [testGroupId] : [],
    memory,
  })
  const publicRepository = createPublicRepositoryQuery()
  const groupConversations = createLarkConversations(async (scope) => {
    return openRememberedConversation(
      scope,
      memory,
      async (resume) => {
        const access = trackGroupGitHubAccess(github, publicRepository, memory && { scope, memory })
        const conversation = await openSession(access.tools, 'GitHub Bot · 群话题', resume)
        try {
          access.bindSession(conversation.id)
        } catch (error) {
          await conversation.close().catch(() => undefined)
          throw error
        }
        return {
          id: conversation.id,
          answer: async (question: string) => {
            const text = await conversation.answer(question)
            return { text, canReplyInGroup: await access.canReplyInGroup() }
          },
          close: conversation.close,
        }
      },
      (event) => logSession(scope, event),
    )
  }, 30 * 60_000)
  const manageSession = async (
    command: LarkSessionCommand,
    scope: string,
    reset: (requestReset: () => boolean) => Promise<boolean>,
  ) => {
    if (!memory) return '会话记忆尚未启用。'
    try {
      if (command === 'status') return larkSessionStatus(memory, scope)
      if (!(await reset(() => memory.requestSessionReset(scope)))) {
        return '当前聊天还没有可重置的 Codex 会话。'
      }
      logSession(scope, { action: 'reset_requested' })
      return '当前会话已重置。历史仍可在 Codex 里查看，下次问答时会开启新会话。'
    } catch {
      logSession(scope, { action: 'command_failed' })
      return '暂时无法完成会话操作，请稍后重试。'
    }
  }

  const getPrivateQuote: GetLarkQuote = (chatId, messageId) => getQuote(chatId, messageId, 'p2p')
  const mergeStore = memory && openLarkMergeStore(memory.databasePath)
  const mergeFlow =
    mergeStore &&
    createLarkMergeFlow({
      ownerOpenId,
      detail: github.detail,
      merger,
      store: mergeStore,
      getQuote: getPrivateQuote,
      signal,
    })
  const pendingMerges = new Set<Promise<string>>()
  const trackMerge = (result: Promise<string>) => {
    pendingMerges.add(result)
    return result.finally(() => pendingMerges.delete(result))
  }
  const alertStore = memory && enableAlerts ? openGitHubAlertStore(memory.databasePath) : undefined
  channel.onMessage(async (message) => {
    if (signal.aborted) return
    const startedAt = performance.now()
    const durationMs = () => Math.round(performance.now() - startedAt)
    const log = (event: string, fields: Record<string, string | number | undefined> = {}) => {
      console.log(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          event: `${channel.kind}.${event}`,
          messageId: message.messageId.startsWith('command:') ? undefined : message.messageId,
          ...fields,
        }),
      )
    }

    if (message.chatType === 'group') {
      if (
        !testGroupId &&
        ownerOpenId &&
        message.senderId === ownerOpenId &&
        message.mentionedBot &&
        message.content.trim() === '/group-id'
      ) {
        log('group_discovered', { chatId: message.chatId })
        return
      }
      const turn = groups.route(message)
      if (!turn) return
      log('group_received')

      try {
        const replyInGroup = async (text: string) => {
          const destination = turn.threadId
            ? { replyTo: turn.messageId, replyInThread: true, threadId: turn.threadId }
            : undefined
          const reply = await channel.send(turn.chatId, { text: redact(text) }, destination)
          if (!signal.aborted) {
            groups.recordReply(turn, reply.messageId, turn.threadId)
          }
        }
        const sessionCommand = parseLarkSessionCommand(turn.question)
        if (sessionCommand) {
          const text = await manageSession(sessionCommand, turn.sessionKey, (requestReset) =>
            groupConversations.reset(turn.sessionKey, requestReset),
          )
          if (!signal.aborted) await replyInGroup(text)
          return
        }
        await processLarkGroupTurn(turn, {
          signal,
          run: groupConversations.run,
          getQuote: (chatId, messageId) => getQuote(chatId, messageId, 'group'),
          previewMerge:
            mergeFlow &&
            ((turn, text, getQuote) =>
              trackMerge(mergeFlow.previewFromGroup(turn, text, getQuote))),
          replyInGroup,
          sendPrivately: async (text) => {
            await channel.send(ownerOpenId, { text: redact(text) })
          },
          reportFailure: (step, error) => {
            const diagnostic =
              error instanceof CodexAnswerError
                ? error.diagnostic
                : { code: error instanceof LarkChannelError ? error.code : 'unknown' }
            log('group_processing_failed', { step, ...diagnostic, durationMs: durationMs() })
          },
        })
        log('group_completed', { durationMs: durationMs() })
      } catch (error) {
        const code = error instanceof LarkChannelError ? error.code : 'unknown'
        log('group_reply_failed', { code, durationMs: durationMs() })
      }
      return
    }

    let stopProgress: ReturnType<typeof startLarkProgress> | undefined
    let source: 'merge' | 'review' | undefined
    let reviewImages: PullRequestReviewReport['images'] = []
    let reviewCompletion: PromiseWithResolvers<void> | undefined
    let cleanup: Promise<void> | undefined
    let reply: Record<string, string> = {}
    try {
      const text = await answerLarkMessage(message, {
        ownerOpenId,
        query: github.list,
        run: conversations.run,
        sessionCommand: (command, chatId) =>
          manageSession(command, `dm:${chatId}`, (requestReset) =>
            conversations.reset(chatId, requestReset),
          ),
        getQuote: getPrivateQuote,
        merge: mergeFlow && ((message, intent) => trackMerge(mergeFlow.answerDm(message, intent))),
        review: async (request) => {
          if (reviews.active) return '上一条 PR 评审还在处理，请稍后再试。'
          reviewCompletion = Promise.withResolvers<void>()
          reviews.active = reviewCompletion.promise
          const report = await reviews.run(request)
          reviewImages = report.images
          return report.text
        },
        onUnconfiguredOwner: (openId) => console.log(`Received DM from open_id: ${openId}`),
        onEvent: (entry) => {
          if (entry.event === 'received') {
            source = entry.source
            log(
              entry.event,
              source
                ? { source, action: entry.text }
                : channel.kind === 'lark'
                  ? { text: redact(entry.text) }
                  : {},
            )
            stopProgress = startLarkProgress({
              show: () => channel.addReaction(message),
              hide: (reactionId) => channel.removeReaction(message, reactionId),
              acknowledge: async () => {
                if (signal.aborted) return
                await channel.send(
                  message.chatId,
                  { text: '收到，正在处理…' },
                  { replyTo: message.messageId, threadId: message.threadId },
                )
              },
              onError: (operation) => log('progress_failed', { operation }),
            })
            return
          }
          const diagnostic =
            entry.source === 'codex'
              ? entry.error instanceof CodexAnswerError
                ? entry.error.diagnostic
                : { code: 'unexpected_error' }
              : {}
          log(entry.event, { source: entry.source, ...diagnostic, durationMs: durationMs() })
        },
      })
      if (text === undefined) return
      cleanup = stopProgress?.()
      const safeText = redact(text)
      reply = source ? { source } : channel.kind === 'lark' ? { text: safeText } : {}
      if (signal.aborted) {
        log('reply_skipped', { reason: 'shutdown', durationMs: durationMs() })
        return
      }
      const summary = await channel.send(
        message.chatId,
        { text: safeText },
        { replyTo: message.messageId, threadId: message.threadId },
      )
      log('reply_sent', { ...reply, durationMs: durationMs() })
      const missingImages: string[] = []
      for (const [index, { label, png }] of reviewImages.entries()) {
        if (signal.aborted) break
        try {
          await channel.send(
            message.chatId,
            { image: { source: png } },
            { replyTo: summary.messageId, threadId: message.threadId },
          )
        } catch {
          missingImages.push(`图 ${index + 1} · ${label}`)
        }
      }
      if (missingImages.length && !signal.aborted) {
        log('review_images_failed', { count: missingImages.length })
        await channel.send(
          message.chatId,
          { text: `这些截图发送失败。可以重新发起评审。\n${missingImages.join('\n')}` },
          { replyTo: summary.messageId, threadId: message.threadId },
        )
      }
    } catch (error) {
      const code = error instanceof LarkChannelError ? error.code : 'unknown'
      log('reply_failed', { ...reply, code, durationMs: durationMs() })
    } finally {
      if (reviewCompletion) {
        reviews.active = undefined
        reviewCompletion.resolve()
      }
      await (cleanup ?? stopProgress?.())
    }
  })
  return {
    alertStore,
    async close() {
      const results = await Promise.allSettled([
        conversations.close(),
        groupConversations.close(),
        reviews.active,
        ...pendingMerges,
      ])
      alertStore?.close()
      mergeStore?.close()
      memory?.close()
      if (results.some((result) => result.status === 'rejected'))
        throw new Error('Chat failed to close.')
    },
  }
}
