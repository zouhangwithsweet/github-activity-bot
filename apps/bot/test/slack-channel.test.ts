import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import {
  WebAPIPlatformError,
  WebAPIRateLimitedError,
  WebClient,
  type ChatPostMessageArguments,
} from '@slack/web-api'
import { readChatConfig } from '../src/bot-config.ts'
import type { ChatMessage } from '../src/chat-channel.ts'
import { attachChatChannel } from '../src/chat-runtime.ts'
import { createPullRequestMerger } from '../src/github-merge.ts'
import { createLarkGroupRouter } from '../src/lark-group.ts'
import { createSlackTransport } from '../src/slack-channel.ts'

const env = {
  SLACK_BOT_TOKEN: 'xoxb-test',
  SLACK_APP_TOKEN: 'xapp-test',
  SLACK_OWNER_USER_ID: 'UOWNER',
  SLACK_CHANNEL_ID: 'CGROUP',
}
const config = readChatConfig(env).slack!
const dm = {
  type: 'message',
  channel: 'DOWNER',
  channel_type: 'im',
  user: 'UOWNER',
  text: '我的 PR',
  ts: '102.001',
}
const group = { ...dm, channel: 'CGROUP', channel_type: 'channel', text: '<@UBOT> 请看 CI' }

async function fixture(settings = config) {
  const web = new WebClient('offline', {
    fetch: async () => assert.fail('Unexpected network request'),
    retryConfig: { retries: 0 },
  })
  web.auth.test = async () => ({ ok: true, team_id: 'T1', user_id: 'UBOT', app_id: 'A1' })
  web.conversations.open = async (args) => {
    assert.deepEqual(args, { users: 'UOWNER' })
    return { ok: true, channel: { id: 'DOWNER' } }
  }
  const posts: (ChatPostMessageArguments & { text: string })[] = []
  web.chat.postMessage = async (args) => {
    assert.ok('text' in args && typeof args.text === 'string')
    posts.push({ ...args, text: args.text })
    return { ok: true, ts: `300.${posts.length}` }
  }
  const socket = Object.assign(new EventEmitter(), {
    start: async () => {},
    disconnect: async () => {},
  })
  const channel = await createSlackTransport(settings, web, socket)
  const acks: unknown[] = []
  let nextId = 0
  const deliver = (event: object, overrides = {}, type = 'events_api') => {
    socket.emit('slack_event', {
      type,
      ack: async (result: unknown) => {
        acks.push(result)
      },
      body: { event, event_id: String(++nextId), team_id: 'T1', api_app_id: 'A1', ...overrides },
    })
  }
  return { web, channel, posts, deliver, acks }
}

await test('supports Slack alone, Lark alone and independent alert preferences', () => {
  const lark = { LARK_APP_ID: 'cli_test', LARK_APP_SECRET: 'fake', LARK_GITHUB_ALERTS: '1' }
  assert.equal(readChatConfig(env).lark, undefined)
  assert.equal(readChatConfig(lark).slack, undefined)
  assert.deepEqual(readChatConfig({ ...env, ...lark }).alerts, { lark: true, slack: false })
  assert.deepEqual(readChatConfig({ ...env, ...lark, SLACK_GITHUB_ALERTS: '1' }).alerts, {
    lark: true,
    slack: true,
  })
  for (const override of [
    { SLACK_BOT_TOKEN: '' },
    { SLACK_APP_TOKEN: 'bad' },
    { SLACK_OWNER_USER_ID: '' },
    { SLACK_CHANNEL_ID: 'DOWNER' },
  ]) {
    assert.throws(() => readChatConfig({ ...env, ...override }), {
      stage: 'slack',
      code: 'invalid_configuration',
    })
  }
  assert.throws(() => readChatConfig({}), /Configure a Lark or Slack/)
})

await test('acks before work, drops replays and rejects messages outside the configured workspace, bot, owner and channel', async () => {
  const { channel, deliver, acks } = await fixture()
  const messages: ChatMessage[] = []
  channel.onMessage(async (message) => {
    assert.ok(acks.length)
    messages.push(message)
  })
  deliver(dm, { event_id: 'E1' })
  deliver(dm, { event_id: 'E1' })
  deliver(dm, { team_id: 'T2' })
  deliver(dm, { api_app_id: 'A2' })
  deliver(dm, { authorizations: [{ is_bot: true, user_id: 'UOTHER' }] })
  deliver({ ...dm, user: 'UOTHER' })
  deliver({ ...dm, channel: 'DOTHER' })
  deliver({ ...dm, bot_id: 'B123' })
  deliver({ ...dm, subtype: 'message_changed' })
  deliver({ ...dm, subtype: 'message_deleted' })
  deliver({ ...group, channel: 'COTHER' })
  deliver({ ...group, channel_type: 'mpim' })
  assert.equal(acks.length, 12)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].content, '我的 PR')
  assert.equal(messages[0].chatType, 'p2p')
  assert.equal(channel.appId, 'slack:T1:UBOT')
})

await test('without a configured channel only explicit owner group ID discovery reaches the local log path', async () => {
  const { channel, deliver } = await fixture({ ...config, channelId: undefined })
  const received: ChatMessage[] = []
  channel.onMessage(async (message) => {
    received.push(message)
  })
  deliver(group)
  deliver({ ...group, text: '/group-id' })
  deliver({ ...group, text: '<@UBOT> /group-id', user: 'UOTHER' })
  deliver({ ...group, text: '<@UBOT> /group-id' })
  assert.equal(received.length, 1)
  assert.equal(received[0].content, '/group-id')
  assert.equal(received[0].chatId, 'CGROUP')
  await assert.rejects(channel.send('CGROUP', { text: 'no reply permitted' }))
})

await test('manifest commands run only in the owner DM, slash retries are acknowledged once per envelope', async () => {
  const { channel, deliver, acks } = await fixture()
  const messages: ChatMessage[] = []
  channel.onMessage(async (message) => {
    messages.push(message)
  })
  const manifest = JSON.parse(
    readFileSync(new URL('../../../slack-manifest.json', import.meta.url), 'utf8'),
  ) as {
    features: { slash_commands: { command: string }[] }
  }
  const commands = manifest.features.slash_commands.map((item) => item.command)
  assert.deepEqual(commands, ['/prs', '/failed', '/session', '/review', '/merge'])
  for (const command of commands) {
    const body = {
      event_id: undefined,
      command,
      user_id: 'UOWNER',
      channel_id: 'DOWNER',
      trigger_id: `id:${command}`,
      text: '  ',
    }
    deliver({}, body, 'slash_commands')
    deliver({}, body, 'slash_commands')
    deliver({}, { ...body, trigger_id: 'group', channel_id: 'CGROUP' }, 'slash_commands')
    deliver({}, { ...body, trigger_id: 'other', user_id: 'UOTHER' }, 'slash_commands')
  }
  assert.deepEqual(
    messages.map((msg) => msg.content),
    commands,
  )
  assert.equal(acks.length, 20)
  assert.equal(acks.filter(Boolean).length, 10)
  assert.equal(await channel.addReaction(messages[0]), '')
})

await test('routes only mentioned channel topics and owner follow-ups, preserving real PR targets and exact quotes', async () => {
  const { channel, deliver, web } = await fixture()
  const messages: ChatMessage[] = []
  channel.onMessage(async (msg) => {
    messages.push(msg)
  })
  deliver({ ...group, text: '<@UOTHER> unrelated' })
  deliver({ ...group, text: '<@UBOT> <https://github.com/foo/bar/pull/1|foo/bar#2> &amp; CI' })
  deliver({ ...group, ts: '103.002', thread_ts: '102.001', text: 'session reset' })
  deliver({ ...group, ts: '104.003', thread_ts: '100.000', text: 'ignored' })
  const router = createLarkGroupRouter({ ownerOpenId: 'UOWNER', allowedChatIds: ['CGROUP'] })
  assert.equal(router.route(messages[0]), undefined)
  const topic = router.route(messages[1])!
  assert.equal(topic.threadId, '102.001')
  assert.equal(topic.question, 'https://github.com/foo/bar/pull/1 & CI')
  const followup = router.route(messages[2])!
  assert.equal(followup.sessionKey, topic.sessionKey)
  assert.equal(followup.quotedMessageId, '102.001')
  assert.equal(followup.question, '/session reset')
  assert.equal(router.route(messages[3]), undefined)
  web.conversations.history = async (args) => {
    assert.equal(args.channel, 'CGROUP')
    return {
      ok: true,
      messages: [{ ts: '102.001', text: '<https://github.com/foo/bar/pull/1|PR>' }],
    }
  }
  assert.equal(
    await channel.getQuote('CGROUP', '102.001', 'group'),
    'https://github.com/foo/bar/pull/1',
  )
  assert.equal(await channel.getQuote('CGROUP', '101.999', 'group'), undefined)
  assert.equal(await channel.getQuote('CGROUP', '102.001', 'p2p'), undefined)
  assert.equal(await channel.getQuote('COTHER', '102.001', 'group'), undefined)
})

await test('keeps mentions inert, preserves Unicode across long replies and handles progress and delivery errors', async () => {
  const { channel, web, posts, deliver } = await fixture()
  const received: ChatMessage[] = []
  channel.onMessage(async (msg) => {
    received.push(msg)
  })
  deliver(dm)
  const reactions: string[] = []
  web.reactions.add = async (args) => {
    reactions.push(`add ${args.channel} ${args.timestamp} ${args.name}`)
    return { ok: true }
  }
  web.reactions.remove = async (args) => {
    assert.ok('channel' in args && 'timestamp' in args)
    reactions.push(`remove ${args.channel} ${args.timestamp} ${args.name}`)
    return { ok: true }
  }
  await channel.removeReaction(received[0], await channel.addReaction(received[0]))
  assert.deepEqual(reactions, ['add DOWNER 102.001 eyes', 'remove DOWNER 102.001 eyes'])
  const long = 'a'.repeat(3999) + '🌊'
  await channel.send(
    'CGROUP',
    { text: long + '<!channel>' },
    { replyTo: '102.001', threadId: '100.123' },
  )
  assert.equal(posts.length, 2)
  assert.equal(posts[1].text, '🌊&lt;!channel&gt;')
  assert.ok(
    posts.every(
      (post) =>
        post.thread_ts === '100.123' && post.mrkdwn === false && post.unfurl_links === false,
    ),
  )
  await assert.rejects(
    channel.send('CGROUP', { image: { source: Buffer.alloc(1) } }, { replyTo: '102.001' }),
  )
  const alert = { id: 'test', recipientOpenId: 'UOWNER', text: 'CI failed' }
  assert.equal((await channel.sendAlert({ ...alert, recipientOpenId: 'UOTHER' })).kind, 'failed')
  assert.equal((await channel.sendAlert(alert)).kind, 'sent')
  assert.equal(posts.at(-1)?.channel, 'DOWNER')
  web.chat.postMessage = async () => {
    throw new WebAPIRateLimitedError(4)
  }
  assert.deepEqual(await channel.sendAlert(alert), {
    kind: 'retry',
    reason: 'rate_limited',
    retryAfterMs: 4000,
  })
  let parts = 0
  web.chat.postMessage = async () => {
    if (parts++) throw new WebAPIRateLimitedError(4)
    return { ok: true, ts: '300.9' }
  }
  assert.equal((await channel.sendAlert({ ...alert, text: long })).kind, 'unknown')
  web.chat.postMessage = async () => {
    throw new WebAPIPlatformError({ ok: false, error: 'missing_scope' })
  }
  assert.equal((await channel.sendAlert(alert)).kind, 'failed')
  web.chat.postMessage = async () => {
    throw new Error('connection reset')
  }
  assert.equal((await channel.sendAlert(alert)).kind, 'unknown')
})

async function runtimeFixture(t: TestContext) {
  const { channel, posts, deliver, web } = await fixture()
  const stateDir = mkdtempSync(join(tmpdir(), 'bot-slack-'))
  const work: Promise<void>[] = []
  const onMessage = channel.onMessage
  channel.onMessage = (handler) =>
    onMessage((message) => {
      const result = handler(message)
      work.push(result)
      return result
    })
  const pr = {
    repository: 'foo/bar',
    number: 1,
    title: 'private title',
    url: 'https://github.com/foo/bar/pull/1',
    checks: 'FAILURE',
    draft: false,
    body: '',
    bodyTruncated: false,
    state: 'OPEN',
    baseRefName: 'main',
    headRefName: 'fix',
    headRefOid: 'a'.repeat(40),
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: 'APPROVED',
    changedFiles: 1,
    additions: 2,
    deletions: 0,
  } as const
  let merges = 0
  const runtime = attachChatChannel(channel, {
    github: {
      list: async () => ({ login: 'owner', pullRequests: [pr], unavailableRepositories: [] }),
      detail: async () => pr,
      checks: async () => assert.fail('unexpected checks'),
      reviews: async () => assert.fail('unexpected reviews'),
    },
    reviews: {
      run: async () => ({
        text: 'review result',
        images: [{ label: 'Desktop', png: Buffer.from('test-png') }],
      }),
    },
    merger: createPullRequestMerger(
      { GH_MERGE_REPOSITORIES: 'foo/bar', GH_MERGE_TOKEN: 'test' },
      async () => {
        merges++
        return Response.json({ merged: true, sha: 'b'.repeat(40) })
      },
    ),
    stateDir,
    signal: new AbortController().signal,
    enableAlerts: true,
    redact: (text) => text.replace('private title', 'redacted'),
  })
  t.after(async () => {
    await runtime.close()
    rmSync(stateDir, { recursive: true, force: true })
  })
  return {
    web,
    posts,
    merges: () => merges,
    send: async (event: object) => {
      deliver(event)
      await Promise.all(work.splice(0))
    },
  }
}

await test('Slack reaches the shared PR, CI, session, review and threaded screenshot workflow', async (t) => {
  const { web, posts, send } = await runtimeFixture(t)
  await send(dm)
  assert.match(posts[0].text, /1 个开放 PR/)
  assert.match(posts[0].text, /redacted/)
  await send({ ...dm, text: 'failed' })
  assert.match(posts[1].text, /1 个检查失败的开放 PR/)
  await send({ ...dm, text: 'session' })
  assert.match(posts[2].text, /会话/)
  const uploads: unknown[] = []
  web.files.uploadV2 = async (args) => {
    uploads.push(args)
    return { ok: true, files: [] }
  }
  await send({ ...dm, text: 'review <https://github.com/foo/bar/pull/1|PR> /pricing' })
  await send({ ...dm, text: 'foo/bar#1', thread_ts: '90.0' })
  assert.equal(posts[3].text, 'review result')
  assert.equal(posts[4].thread_ts, '90.0')
  assert.deepEqual(
    uploads,
    ['300.4', '90.0'].map((thread_ts) => ({
      channel_id: 'DOWNER',
      thread_ts,
      file: Buffer.from('test-png'),
      filename: 'pr-preview.png',
    })),
  )
})

await test('channel merge preview and token stay private and only DM confirmation can merge once', async (t) => {
  const { posts, send, merges } = await runtimeFixture(t)
  await send({ ...group, text: '<@UBOT> merge foo/bar#1' })
  const preview = posts.find((post) => post.channel === 'DOWNER')!
  const confirmation = preview.text.match(/确认合并 [0-9A-F]{12}/)?.[0]
  assert.ok(confirmation)
  await send({ ...group, thread_ts: group.ts, ts: '103.001', text: confirmation })
  assert.equal(merges(), 0)
  const publicPosts = posts.filter((post) => post.channel === 'CGROUP')
  assert.ok(publicPosts.length >= 3)
  assert.ok(
    publicPosts.every(
      (post) =>
        post.thread_ts === group.ts &&
        !post.text.includes(confirmation) &&
        !post.text.includes('foo/bar'),
    ),
  )
  await send({ ...dm, text: confirmation })
  await send({ ...dm, text: confirmation })
  assert.equal(merges(), 1)
  assert.match(posts.at(-1)!.text, /已合并/)
})
