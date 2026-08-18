import assert from 'node:assert/strict'
import test from 'node:test'
import type {
  ActiveChatGeneration,
  AuthStatus,
  ConversationDetail,
  ConversationPage,
  DeepSeekChatBridge,
  DesktopChatEvent,
  DesktopChatRuntimeState,
  DesktopChatUiState,
  EditMessageRequest,
  SendMessageReceipt,
  SendMessageRequest,
} from '../src/shared/deepseek-chat'
import { DesktopChatController } from '../harness-plugins/recent-menu/src/client/chat-controller'

let animationFrameId = 0
const animationFrames = new Map<number, FrameRequestCallback>()
globalThis.requestAnimationFrame = callback => {
  const id = ++animationFrameId
  animationFrames.set(id, callback)
  queueMicrotask(() => {
    const pending = animationFrames.get(id)
    if (pending === undefined) return
    animationFrames.delete(id)
    pending(performance.now())
  })
  return id
}
globalThis.cancelAnimationFrame = id => { animationFrames.delete(id) }

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: Error) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept
    reject = decline
  })
  return { promise, resolve, reject }
}

async function settle(): Promise<void> {
  await new Promise<void>(resolve => { setImmediate(resolve) })
  await new Promise<void>(resolve => { setImmediate(resolve) })
}

interface BridgeHarness {
  bridge: DeepSeekChatBridge
  emit: (event: DesktopChatEvent) => void
  calls: {
    edit: EditMessageRequest[]
    send: SendMessageRequest[]
    retry: string[]
    stop: string[]
    states: DesktopChatUiState[]
    histories: string[]
  }
  setAuth: (auth: AuthStatus) => void
  setAuthLookup: (handler: () => Promise<AuthStatus>) => void
  setPage: (page: ConversationPage) => void
  setDetail: (detail: ConversationDetail) => void
  setDelete: (handler: (conversationId: string) => Promise<void>) => void
  setEdit: (handler: (request: EditMessageRequest) => Promise<SendMessageReceipt>) => void
  setInitialUiState: (state: DesktopChatUiState) => void
  setRename: (handler: (conversationId: string, title: string) => Promise<void>) => void
  setRuntime: (runtime: DesktopChatRuntimeState) => void
  setSend: (handler: (request: SendMessageRequest) => Promise<SendMessageReceipt>) => void
  setRetry: (handler: (requestId: string) => Promise<SendMessageReceipt>) => void
}

function createBridgeHarness(): BridgeHarness {
  let listener: ((event: DesktopChatEvent) => void) | undefined
  let auth: AuthStatus = { state: 'signed-in' }
  let getAuth = async (): Promise<AuthStatus> => auth
  let page: ConversationPage = {
    items: [{ id: 'session_1', title: 'Fixture initial title', updatedAt: 1 }],
  }
  let detail: ConversationDetail = {
    id: 'session_1',
    title: 'Fixture initial title',
    messages: [{ id: 'parent_1', role: 'assistant', content: 'Existing', status: 'complete' }],
  }
  let runtime: DesktopChatRuntimeState = { activeGenerations: [] }
  let uiState: DesktopChatUiState = { mode: 'project' }
  let rename = async (): Promise<void> => {}
  let remove = async (): Promise<void> => {}
  let send = async (): Promise<SendMessageReceipt> => ({
    requestId: 'request_1',
    conversationId: 'session_1',
    userMessageId: 'user_1',
    assistantMessageId: 'assistant_1',
  })
  let edit = async (): Promise<SendMessageReceipt> => ({
    requestId: 'request_edit',
    conversationId: 'session_1',
    userMessageId: 'user_edit',
    assistantMessageId: 'assistant_edit',
  })
  let retry = async (): Promise<SendMessageReceipt> => ({
    requestId: 'request_2',
    conversationId: 'session_1',
    userMessageId: 'user_2',
    assistantMessageId: 'assistant_2',
  })
  const calls = {
    edit: [] as EditMessageRequest[],
    send: [] as SendMessageRequest[],
    retry: [] as string[],
    stop: [] as string[],
    states: [] as DesktopChatUiState[],
    histories: [] as string[],
  }
  const bridge: DeepSeekChatBridge = {
    getAuthStatus: async () => await getAuth(),
    openLogin: async () => {},
    logout: async () => {},
    listConversations: async () => page,
    getConversation: async conversationId => {
      calls.histories.push(conversationId)
      return detail
    },
    createConversation: async () => ({ id: 'unused', title: 'unused', updatedAt: 0 }),
    sendMessage: async request => {
      calls.send.push(request)
      return await send(request)
    },
    editMessage: async request => {
      calls.edit.push(request)
      return await edit(request)
    },
    stopGeneration: async requestId => { calls.stop.push(requestId) },
    retryMessage: async requestId => {
      calls.retry.push(requestId)
      return await retry(requestId)
    },
    renameConversation: async (conversationId, title) => {
      await rename(conversationId, title)
      return Date.now()
    },
    deleteConversation: async conversationId => { await remove(conversationId) },
    getRuntimeState: async () => runtime,
    getUiState: async () => uiState,
    setUiState: async state => { calls.states.push(state) },
    onEvent: eventListener => {
      listener = eventListener
      return () => {
        if (listener === eventListener) listener = undefined
      }
    },
  }
  return {
    bridge,
    emit: event => { listener?.(event) },
    calls,
    setAuth: value => { auth = value },
    setAuthLookup: handler => { getAuth = handler },
    setPage: value => { page = value },
    setDetail: value => { detail = value },
    setDelete: handler => { remove = handler },
    setEdit: handler => { edit = handler },
    setInitialUiState: value => { uiState = value },
    setRename: handler => { rename = handler },
    setRuntime: value => { runtime = value },
    setSend: handler => { send = handler },
    setRetry: handler => { retry = handler },
  }
}

test('controller edits a user turn and truncates the following branch', async () => {
  const harness = createBridgeHarness()
  harness.setDetail({
    id: 'session_1',
    title: 'Fixture branch',
    messages: [
      { id: '1', role: 'user', content: 'First question', status: 'complete' },
      { id: '2', role: 'assistant', content: 'First answer', status: 'complete' },
      { id: '3', role: 'user', content: 'Old question', status: 'complete' },
      { id: '4', role: 'assistant', content: 'Old answer', status: 'complete' },
    ],
  })
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  controller.activate('session_1')
  await settle()

  await controller.editMessage('3', 'Edited question')

  assert.deepEqual(harness.calls.edit, [{
    conversationId: 'session_1',
    messageId: '3',
    prompt: 'Edited question',
    options: { thinkingEnabled: false, searchEnabled: true },
  }])
  assert.deepEqual(controller.getSnapshot().conversation?.messages, [
    { id: '1', role: 'user', content: 'First question', status: 'complete' },
    { id: '2', role: 'assistant', content: 'First answer', status: 'complete' },
    { id: 'user_edit', role: 'user', content: 'Edited question', status: 'complete' },
    { id: 'assistant_edit', role: 'assistant', content: '', status: 'streaming' },
  ])
  controller.dispose()
})

test('controller regenerates an assistant turn from its preceding user message', async () => {
  const harness = createBridgeHarness()
  harness.setDetail({
    id: 'session_1',
    title: 'Fixture branch',
    messages: [
      { id: '1', role: 'user', content: 'Question', status: 'complete' },
      { id: '2', role: 'assistant', content: 'Answer', status: 'complete' },
    ],
  })
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  controller.activate('session_1')
  await settle()

  await controller.regenerateMessage('2')

  assert.equal(harness.calls.edit.length, 1)
  assert.equal(harness.calls.edit[0]?.messageId, '1')
  assert.equal(harness.calls.edit[0]?.prompt, 'Question')
  controller.dispose()
})

test('controller explains that a stale preload must be restarted before editing', async () => {
  const harness = createBridgeHarness()
  harness.setDetail({
    id: 'session_1',
    title: 'Fixture branch',
    messages: [
      { id: '1', role: 'user', content: 'Question', status: 'complete' },
      { id: '2', role: 'assistant', content: 'Answer', status: 'complete' },
    ],
  })
  Reflect.deleteProperty(harness.bridge, 'editMessage')
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  controller.activate('session_1')
  await settle()

  await assert.rejects(
    controller.regenerateMessage('2'),
    /完全退出并重新打开 DeepSeek Harness/,
  )
  assert.match(
    controller.getSnapshot().conversationError ?? '',
    /完全退出并重新打开 DeepSeek Harness/,
  )
  controller.dispose()
})

test('controller ignores a stale startup auth result after a signed-out event', async () => {
  const harness = createBridgeHarness()
  const authLookup = deferred<AuthStatus>()
  harness.setAuthLookup(async () => await authLookup.promise)
  harness.setInitialUiState({ mode: 'chat', conversationId: 'session_1' })
  const controller = new DesktopChatController(harness.bridge, () => {})

  controller.initialize()
  harness.emit({ type: 'auth-changed', status: { state: 'signed-out' } })
  authLookup.resolve({ state: 'signed-in' })
  await settle()

  assert.equal(controller.getSnapshot().auth.state, 'signed-out')
  assert.equal(controller.getSnapshot().mode, 'project')
  assert.deepEqual(harness.calls.histories, [])
  controller.dispose()
})

test('controller enters a lazy local draft and restores project mode without creating a remote chat', async () => {
  const harness = createBridgeHarness()
  let cleared = 0
  const controller = new DesktopChatController(harness.bridge, () => { cleared += 1 })
  controller.initialize()
  await settle()

  assert.equal(controller.getSnapshot().listPhase, 'ready')
  controller.startDraft()
  assert.equal(cleared, 1)
  assert.equal(controller.getSnapshot().mode, 'chat')
  assert.equal(controller.getSnapshot().activeConversationId, undefined)
  assert.deepEqual(controller.getSnapshot().conversation?.messages, [])
  assert.equal(controller.getSnapshot().conversationMode, 'quick')
  controller.setConversationMode('expert')
  assert.equal(controller.getSnapshot().conversationMode, 'expert')
  assert.equal(harness.calls.send.length, 0)

  controller.deactivate()
  assert.equal(controller.getSnapshot().mode, 'project')
  assert.deepEqual(harness.calls.states.at(-1), { mode: 'project' })
  controller.dispose()
})

test('controller blocks duplicate lazy sends and replays all stream events that precede the receipt', async () => {
  const harness = createBridgeHarness()
  const receipt = deferred<SendMessageReceipt>()
  harness.setSend(async () => await receipt.promise)
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  controller.startDraft()
  controller.setDraft('  Fixture question  ')

  const first = controller.send()
  const duplicate = controller.send()
  assert.equal(harness.calls.send.length, 1)
  assert.equal(controller.getSnapshot().sendPending, true)

  const base = { requestId: 'request_new', conversationId: 'session_new', messageId: 'assistant_new' }
  harness.emit({ type: 'stream', event: { type: 'reasoning-delta', ...base, sequence: 1, delta: 'reason' } })
  harness.emit({ type: 'stream', event: {
    type: 'reasoning-duration', ...base, sequence: 2, seconds: 1.6,
  } })
  harness.emit({ type: 'stream', event: { type: 'content-delta', ...base, sequence: 3, delta: 'answer' } })
  harness.emit({ type: 'stream', event: {
    type: 'sources',
    ...base,
    sequence: 4,
    sources: [{ title: 'Fixture source', url: 'https://example.test' }],
  } })
  harness.emit({ type: 'stream', event: { type: 'done', ...base, sequence: 5 } })
  receipt.resolve({
    requestId: 'request_new',
    conversationId: 'session_new',
    userMessageId: 'user_new',
    assistantMessageId: 'assistant_new',
  })
  await Promise.all([first, duplicate])

  assert.equal(controller.getSnapshot().sendPending, false)
  assert.equal(controller.getSnapshot().activeRequestId, undefined)
  assert.equal(controller.getSnapshot().draft, '')
  assert.deepEqual(controller.getSnapshot().conversation?.messages, [
    { id: 'user_new', role: 'user', content: 'Fixture question', status: 'complete' },
    {
      id: 'assistant_new',
      role: 'assistant',
      content: 'answer',
      reasoning: 'reason',
      reasoningDurationSeconds: 1.6,
      sources: [{ title: 'Fixture source', url: 'https://example.test' }],
      status: 'complete',
    },
  ])
  controller.dispose()
})

test('controller preserves partial output on stop and retries only the current interrupted turn', async () => {
  const harness = createBridgeHarness()
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  controller.activate('session_1')
  await settle()
  controller.setDraft('Fixture follow-up')
  await controller.send()

  const first = { requestId: 'request_1', conversationId: 'session_1', messageId: 'assistant_1' }
  harness.emit({ type: 'stream', event: { type: 'content-delta', ...first, sequence: 1, delta: 'partial' } })
  harness.emit({ type: 'stream', event: { type: 'stopped', ...first, sequence: 2 } })
  assert.equal(controller.getSnapshot().failedRequestId, 'request_1')
  assert.equal(controller.getSnapshot().conversation?.messages.at(-1)?.content, 'partial')
  assert.equal(controller.getSnapshot().conversation?.messages.at(-1)?.status, 'stopped')

  const retryReceipt = deferred<SendMessageReceipt>()
  harness.setRetry(async () => await retryReceipt.promise)
  const retrying = controller.retry()
  const second = { requestId: 'request_2', conversationId: 'session_1', messageId: 'assistant_2' }
  harness.emit({ type: 'stream', event: { type: 'content-delta', ...second, sequence: 1, delta: 'replacement' } })
  harness.emit({ type: 'stream', event: { type: 'done', ...second, sequence: 2 } })
  retryReceipt.resolve({
    requestId: 'request_2',
    conversationId: 'session_1',
    userMessageId: 'user_2',
    assistantMessageId: 'assistant_2',
  })
  await retrying

  assert.deepEqual(harness.calls.retry, ['request_1'])
  assert.equal(controller.getSnapshot().failedRequestId, undefined)
  assert.equal(controller.getSnapshot().conversation?.messages.at(-1)?.content, 'replacement')
  assert.equal(controller.getSnapshot().conversation?.messages.at(-1)?.status, 'complete')
  controller.dispose()
})

test('controller keeps non-retryable errors terminal and synchronizes generated titles', async () => {
  const harness = createBridgeHarness()
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  controller.activate('session_1')
  await settle()
  controller.setDraft('Fixture follow-up')
  await controller.send()

  const base = { requestId: 'request_1', conversationId: 'session_1', messageId: 'assistant_1' }
  harness.emit({ type: 'stream', event: {
    type: 'error',
    ...base,
    sequence: 1,
    code: 'incompatible',
    message: 'Fixture protocol changed',
    retryable: false,
  } })
  assert.equal(controller.getSnapshot().failedRequestId, undefined)
  assert.equal(controller.getSnapshot().conversation?.messages.at(-1)?.status, 'error')

  harness.setPage({
    items: [{ id: 'session_1', title: 'Fixture generated title', updatedAt: 2 }],
  })
  harness.emit({ type: 'conversations-changed' })
  await settle()
  assert.equal(controller.getSnapshot().conversation?.title, 'Fixture generated title')

  controller.dispose()
  const before = controller.getSnapshot()
  harness.emit({ type: 'auth-changed', status: { state: 'signed-out' } })
  assert.equal(controller.getSnapshot(), before)
})

test('controller does not cancel an active generation when project mode is restored', async () => {
  const harness = createBridgeHarness()
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  controller.activate('session_1')
  await settle()
  controller.setDraft('Fixture follow-up')
  await controller.send()
  controller.deactivate()

  assert.equal(controller.getSnapshot().mode, 'project')
  assert.deepEqual(harness.calls.stop, [])
  const base = { requestId: 'request_1', conversationId: 'session_1', messageId: 'assistant_1' }
  harness.emit({ type: 'stream', event: { type: 'content-delta', ...base, sequence: 1, delta: 'background' } })
  harness.emit({ type: 'stream', event: { type: 'done', ...base, sequence: 2 } })
  assert.equal(controller.getSnapshot().mode, 'project')
  assert.equal(controller.getSnapshot().conversation?.messages.at(-1)?.content, 'background')
  controller.dispose()
})

test('controller keeps a pending send bound to its source conversation across navigation', async () => {
  const harness = createBridgeHarness()
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()

  harness.setDetail({
    id: 'session_a',
    title: 'Conversation A',
    messages: [{ id: 'parent_a', role: 'assistant', content: 'A existing', status: 'complete' }],
  })
  controller.activate('session_a')
  await settle()
  controller.setDraft('Question for A')
  const receipt = deferred<SendMessageReceipt>()
  harness.setSend(async () => await receipt.promise)
  const sending = controller.send()

  harness.setDetail({
    id: 'session_b',
    title: 'Conversation B',
    messages: [{ id: 'parent_b', role: 'assistant', content: 'B existing', status: 'complete' }],
  })
  controller.activate('session_b')
  await settle()
  assert.equal(controller.getSnapshot().sendPending, false)

  receipt.resolve({
    requestId: 'request_a',
    conversationId: 'session_a',
    userMessageId: 'user_a',
    assistantMessageId: 'assistant_a',
  })
  await sending

  assert.equal(controller.getSnapshot().activeConversationId, 'session_b')
  assert.equal(controller.getSnapshot().conversation?.messages[0]?.content, 'B existing')
  controller.activate('session_a')
  assert.deepEqual(controller.getSnapshot().conversation?.messages.map(message => message.content), [
    'A existing',
    'Question for A',
    '',
  ])
  controller.dispose()
})

test('controller does not let stale rename or delete completions replace a newer selection', async () => {
  const harness = createBridgeHarness()
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  harness.setDetail({ id: 'session_a', title: 'A', messages: [] })
  controller.activate('session_a')
  await settle()

  const renamed = deferred<void>()
  harness.setRename(async () => await renamed.promise)
  const renaming = controller.rename('A renamed')
  harness.setDetail({ id: 'session_b', title: 'B', messages: [] })
  controller.activate('session_b')
  await settle()
  renamed.resolve(undefined)
  await renaming
  assert.equal(controller.getSnapshot().activeConversationId, 'session_b')
  assert.equal(controller.getSnapshot().conversation?.title, 'B')

  controller.activate('session_a')
  assert.equal(controller.getSnapshot().conversation?.title, 'A renamed')
  const deleted = deferred<void>()
  harness.setDelete(async () => await deleted.promise)
  const deleting = controller.deleteActive()
  controller.activate('session_b')
  deleted.resolve(undefined)
  await deleting
  assert.equal(controller.getSnapshot().activeConversationId, 'session_b')
  assert.equal(controller.getSnapshot().conversation?.title, 'B')
  controller.dispose()
})

test('controller renames and deletes a conversation without selecting it', async () => {
  const harness = createBridgeHarness()
  harness.setPage({
    items: [
      { id: 'session_a', title: 'A', updatedAt: 2 },
      { id: 'session_b', title: 'B', updatedAt: 1 },
    ],
  })
  const renamed: Array<[string, string]> = []
  const deleted: string[] = []
  harness.setRename(async (conversationId, title) => { renamed.push([conversationId, title]) })
  harness.setDelete(async conversationId => { deleted.push(conversationId) })
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()

  await controller.renameConversation('session_b', '  B renamed  ')
  assert.deepEqual(renamed, [['session_b', 'B renamed']])
  assert.equal(controller.getSnapshot().conversations.find(item => item.id === 'session_b')?.title, 'B renamed')
  assert.equal(controller.getSnapshot().mode, 'project')

  await controller.deleteConversation('session_b')
  assert.deepEqual(deleted, ['session_b'])
  assert.equal(controller.getSnapshot().conversations.some(item => item.id === 'session_b'), false)
  assert.equal(controller.getSnapshot().mode, 'project')
  controller.dispose()
})

test('controller applies rename events without reloading the conversation list', async () => {
  const harness = createBridgeHarness()
  harness.setPage({
    items: [
      { id: 'session_a', title: 'A', updatedAt: 3 },
      { id: 'session_1', title: 'Fixture initial title', updatedAt: 2 },
      { id: 'session_b', title: 'B', updatedAt: 1 },
    ],
  })
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  controller.activate('session_1')
  await settle()

  harness.emit({
    type: 'conversation-renamed',
    conversationId: 'session_1',
    title: 'Fixture renamed title',
    updatedAt: 2_000_000_000_000,
  })

  assert.equal(controller.getSnapshot().listPhase, 'ready')
  assert.deepEqual(controller.getSnapshot().conversations.map(item => item.id), [
    'session_1',
    'session_a',
    'session_b',
  ])
  assert.equal(controller.getSnapshot().conversations[0]?.title, 'Fixture renamed title')
  assert.equal(controller.getSnapshot().conversations[0]?.updatedAt, 2_000_000_000_000)
  assert.equal(controller.getSnapshot().conversation?.title, 'Fixture renamed title')
  controller.dispose()
})

test('controller clears account-scoped conversation state before a new sign-in', async () => {
  const harness = createBridgeHarness()
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  controller.activate('session_1')
  await settle()
  assert.equal(controller.getSnapshot().conversation?.messages[0]?.content, 'Existing')

  harness.emit({ type: 'auth-changed', status: { state: 'signed-out' } })
  assert.equal(controller.getSnapshot().activeConversationId, undefined)
  assert.equal(controller.getSnapshot().conversation, undefined)
  harness.emit({ type: 'auth-changed', status: { state: 'signed-in' } })
  await settle()
  assert.equal(controller.getSnapshot().conversation, undefined)
  assert.deepEqual(controller.getSnapshot().conversations.map(item => item.id), ['session_1'])
  controller.dispose()
})

test('controller restores an active generation and deduplicates events covered by its snapshot', async () => {
  const harness = createBridgeHarness()
  const generation: ActiveChatGeneration = {
    requestId: 'request_recovered',
    conversationId: 'session_1',
    userMessageId: 'user_recovered',
    assistantMessageId: 'assistant_recovered',
    parentMessageId: 'parent_1',
    prompt: 'Recovered question',
    content: 'snapshot',
    sequence: 2,
  }
  harness.setRuntime({ activeGenerations: [generation] })
  harness.setInitialUiState({ mode: 'chat', conversationId: 'session_1' })
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()

  assert.equal(controller.getSnapshot().activeRequestId, 'request_recovered')
  assert.equal(controller.getSnapshot().conversation?.messages.at(-1)?.content, 'snapshot')
  const base = {
    requestId: generation.requestId,
    conversationId: generation.conversationId,
    messageId: generation.assistantMessageId,
  }
  harness.emit({ type: 'stream', event: {
    type: 'content-delta', ...base, sequence: 2, delta: 'snapshot',
  } })
  harness.emit({ type: 'stream', event: {
    type: 'content-delta', ...base, sequence: 3, delta: ' plus live',
  } })
  harness.emit({ type: 'stream', event: { type: 'done', ...base, sequence: 4 } })
  await settle()

  assert.equal(controller.getSnapshot().activeRequestId, undefined)
  assert.equal(controller.getSnapshot().conversation?.messages.at(-1)?.content, 'snapshot plus live')
  assert.equal(controller.getSnapshot().conversation?.messages.at(-1)?.status, 'complete')
  controller.dispose()
})
