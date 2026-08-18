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
  RegenerateMessageRequest,
  SendMessageReceipt,
  SendMessageRequest,
  SetMessageFeedbackRequest,
  UploadAttachmentRequest,
  UploadedAttachment,
} from '../src/shared/deepseek-chat'
import { projectChatMessages } from '../src/shared/deepseek-chat'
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
    feedback: SetMessageFeedbackRequest[]
    regenerate: RegenerateMessageRequest[]
    send: SendMessageRequest[]
    retry: string[]
    stop: string[]
    states: DesktopChatUiState[]
    histories: string[]
    previews: string[]
    uploads: UploadAttachmentRequest[]
    cancelledUploads: string[]
  }
  setAuth: (auth: AuthStatus) => void
  setAuthLookup: (handler: () => Promise<AuthStatus>) => void
  setPage: (page: ConversationPage) => void
  setPreview: (handler: (fileId: string) => Promise<{ bytes: ArrayBuffer; mimeType: string }>) => void
  setDetail: (detail: ConversationDetail) => void
  setDelete: (handler: (conversationId: string) => Promise<void>) => void
  setEdit: (handler: (request: EditMessageRequest) => Promise<SendMessageReceipt>) => void
  setFeedback: (handler: (request: SetMessageFeedbackRequest) => Promise<void>) => void
  setInitialUiState: (state: DesktopChatUiState) => void
  setRename: (handler: (conversationId: string, title: string) => Promise<void>) => void
  setRuntime: (runtime: DesktopChatRuntimeState) => void
  setSend: (handler: (request: SendMessageRequest) => Promise<SendMessageReceipt>) => void
  setUpload: (handler: (request: UploadAttachmentRequest) => Promise<UploadedAttachment>) => void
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
  let feedback = async (): Promise<void> => {}
  const regenerate = async (): Promise<SendMessageReceipt> => ({
    requestId: 'request_regenerate',
    conversationId: 'session_1',
    userMessageId: 'user_regenerate',
    assistantMessageId: 'assistant_regenerate',
  })
  let retry = async (): Promise<SendMessageReceipt> => ({
    requestId: 'request_2',
    conversationId: 'session_1',
    userMessageId: 'user_2',
    assistantMessageId: 'assistant_2',
  })
  let upload = async (request: UploadAttachmentRequest): Promise<UploadedAttachment> => ({
    fileId: 'file_fixture',
    name: request.name,
    mimeType: request.mimeType,
    size: request.bytes.byteLength,
    kind: request.mimeType.startsWith('image/') ? 'image' : 'file',
  })
  let preview = async (): Promise<{ bytes: ArrayBuffer; mimeType: string }> => ({
    bytes: new Uint8Array([137, 80, 78, 71]).buffer,
    mimeType: 'image/png',
  })
  const calls = {
    edit: [] as EditMessageRequest[],
    feedback: [] as SetMessageFeedbackRequest[],
    regenerate: [] as RegenerateMessageRequest[],
    send: [] as SendMessageRequest[],
    retry: [] as string[],
    stop: [] as string[],
    states: [] as DesktopChatUiState[],
    histories: [] as string[],
    previews: [] as string[],
    uploads: [] as UploadAttachmentRequest[],
    cancelledUploads: [] as string[],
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
    setMessageFeedback: async request => {
      calls.feedback.push(request)
      await feedback(request)
    },
    getAttachmentPreview: async fileId => {
      calls.previews.push(fileId)
      return await preview(fileId)
    },
    uploadAttachment: async request => {
      calls.uploads.push(request)
      return await upload(request)
    },
    cancelAttachmentUpload: async uploadId => { calls.cancelledUploads.push(uploadId) },
    sendMessage: async request => {
      calls.send.push(request)
      return await send(request)
    },
    editMessage: async request => {
      calls.edit.push(request)
      return await edit(request)
    },
    regenerateMessage: async request => {
      calls.regenerate.push(request)
      return await regenerate(request)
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
    setPreview: handler => { preview = handler },
    setDetail: value => { detail = value },
    setDelete: handler => { remove = handler },
    setEdit: handler => { edit = handler },
    setFeedback: handler => { feedback = handler },
    setInitialUiState: value => { uiState = value },
    setRename: handler => { rename = handler },
    setRuntime: value => { runtime = value },
    setSend: handler => { send = handler },
    setUpload: handler => { upload = handler },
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

test('controller uploads attachments from the message editor and submits changed file ids', async () => {
  const harness = createBridgeHarness()
  harness.setDetail({
    id: 'session_1',
    title: 'Fixture edit upload',
    messages: [
      { id: '1', role: 'user', content: 'Describe this', status: 'complete' },
      { id: '2', role: 'assistant', content: 'Old answer', status: 'complete' },
    ],
  })
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  controller.activate('session_1')
  await settle()

  const progress: string[][] = []
  const attachments = await controller.uploadEditAttachments([
    new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' }),
  ], [], batch => {
    progress.push(batch.map(attachment => attachment.status))
  })
  await controller.editMessage('1', 'Describe this image', attachments)

  assert.equal(harness.calls.uploads.length, 1)
  assert.deepEqual(progress, [['uploading'], ['ready']])
  assert.equal(attachments[0]?.kind, 'image')
  assert.match(attachments[0]?.previewUrl ?? '', /^blob:/)
  assert.deepEqual(harness.calls.edit[0]?.refFileIds, ['file_fixture'])
  assert.deepEqual(
    controller.getSnapshot().conversation?.messages[0]?.attachments,
    attachments.map(({ status: _status, error: _error, ...attachment }) => attachment),
  )
  controller.dispose()
})

test('controller keeps quick-mode extraction failures visible on edit and draft attachments', async () => {
  const harness = createBridgeHarness()
  harness.setUpload(async () => { throw new Error('未提取到文字') })
  harness.setDetail({
    id: 'session_1',
    title: 'Fixture extraction failure',
    messages: [
      { id: '1', role: 'user', content: 'Describe this', status: 'complete' },
      { id: '2', role: 'assistant', content: 'Old answer', status: 'complete' },
    ],
  })
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  controller.activate('session_1')
  await settle()

  const editProgress: string[][] = []
  const editAttachments = await controller.uploadEditAttachments([
    new File([new Uint8Array([1, 2, 3])], 'empty.png', { type: 'image/png' }),
  ], [], batch => {
    editProgress.push(batch.map(attachment => attachment.status))
  })
  assert.deepEqual(editProgress, [['uploading'], ['error']])
  assert.equal(editAttachments[0]?.error, '未提取到文字')
  assert.match(editAttachments[0]?.previewUrl ?? '', /^blob:/)

  await controller.addAttachments([
    new File([new Uint8Array([1, 2, 3])], 'empty-draft.png', { type: 'image/png' }),
  ])
  assert.equal(controller.getSnapshot().attachments[0]?.status, 'error')
  assert.equal(controller.getSnapshot().attachments[0]?.error, '未提取到文字')
  assert.equal(controller.getSnapshot().conversationError, undefined)
  controller.dispose()
})

test('controller hydrates historical attachments into local preview URLs', async () => {
  const harness = createBridgeHarness()
  harness.setPreview(async fileId => fileId === 'file_image'
    ? {
        bytes: new Uint8Array([137, 80, 78, 71]).buffer,
        mimeType: 'image/png',
      }
    : {
        bytes: new TextEncoder().encode('export const fixture = true').buffer,
        mimeType: 'text/javascript',
      })
  harness.setDetail({
    id: 'session_1',
    title: 'Fixture historical attachments',
    messages: [{
      id: '1',
      role: 'user',
      content: 'Historical attachments',
      attachments: [
        {
          id: 'file_image',
          fileId: 'file_image',
          name: 'image.png',
          mimeType: 'image/png',
          size: 4,
          kind: 'image',
        },
        {
          id: 'file_script',
          fileId: 'file_script',
          name: 'fixture.js',
          mimeType: 'application/octet-stream',
          size: 27,
          kind: 'file',
        },
      ],
      status: 'complete',
    }],
  })
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  controller.activate('session_1')
  await settle()

  assert.deepEqual(harness.calls.previews, ['file_image', 'file_script'])
  const attachments = controller.getSnapshot().conversation?.messages[0]?.attachments ?? []
  assert.match(attachments[0]?.previewUrl ?? '', /^blob:/)
  assert.match(attachments[1]?.previewUrl ?? '', /^blob:/)
  assert.equal(attachments[1]?.mimeType, 'text/javascript')
  assert.equal(attachments[1]?.kind, 'file')
  controller.dispose()
})

test('controller regenerates an assistant turn through the official endpoint and truncates its branch', async () => {
  const harness = createBridgeHarness()
  harness.setDetail({
    id: 'session_1',
    title: 'Fixture branch',
    messages: [
      { id: '1', role: 'user', content: 'Question', status: 'complete' },
      { id: '2', role: 'assistant', content: 'Answer', status: 'complete' },
      { id: '3', role: 'user', content: 'Follow-up', status: 'complete' },
      { id: '4', role: 'assistant', content: 'Later answer', status: 'complete' },
    ],
  })
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  controller.activate('session_1')
  await settle()

  harness.setDetail({
    id: 'session_1',
    title: 'Fixture branch',
    messages: [
      { id: '10', role: 'user', content: 'Question', status: 'complete' },
      { id: '20', role: 'assistant', content: 'Answer', status: 'complete' },
      { id: '30', role: 'user', content: 'Follow-up', status: 'complete' },
      { id: '40', role: 'assistant', content: 'Later answer', status: 'complete' },
    ],
  })

  await controller.regenerateMessage('2')

  assert.deepEqual(harness.calls.regenerate, [{
    conversationId: 'session_1',
    messageId: '20',
    options: { thinkingEnabled: false, searchEnabled: true },
  }])
  assert.equal(harness.calls.edit.length, 0)
  assert.deepEqual(controller.getSnapshot().conversation?.messages, [
    { id: '1', role: 'user', content: 'Question', status: 'complete' },
    { id: 'assistant_regenerate', role: 'assistant', content: '', status: 'streaming' },
  ])
  controller.dispose()
})

test('controller resolves remote message ids and keeps feedback mutually exclusive', async () => {
  const harness = createBridgeHarness()
  const localTree = [
    { id: 'user_local', parentId: null, role: 'user' as const, content: 'Question', status: 'complete' as const },
    {
      id: 'assistant_local',
      parentId: 'user_local',
      role: 'assistant' as const,
      content: 'Answer',
      status: 'complete' as const,
    },
  ]
  harness.setDetail({
    id: 'session_1',
    title: 'Fixture feedback',
    messages: projectChatMessages(localTree),
    messageTree: localTree,
  })
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  controller.activate('session_1')
  await settle()

  const remoteTree = [
    { id: '10', parentId: null, role: 'user' as const, content: 'Question', status: 'complete' as const },
    { id: '20', parentId: '10', role: 'assistant' as const, content: 'Answer', status: 'complete' as const },
  ]
  harness.setDetail({
    id: 'session_1',
    title: 'Fixture feedback',
    messages: projectChatMessages(remoteTree),
    messageTree: remoteTree,
  })

  await controller.setMessageFeedback('assistant_local', 'GOOD')
  assert.equal(controller.getSnapshot().conversation?.messages[1]?.feedback, 'GOOD')
  assert.equal(controller.getSnapshot().conversation?.messageTree?.[1]?.feedback, 'GOOD')

  await controller.setMessageFeedback('assistant_local', 'BAD', 'nonsense', 'fixture detail')
  assert.equal(controller.getSnapshot().conversation?.messages[1]?.feedback, 'BAD')
  assert.equal(controller.getSnapshot().conversation?.messageTree?.[1]?.feedback, 'BAD')

  await controller.setMessageFeedback('assistant_local', null)
  assert.equal(controller.getSnapshot().conversation?.messages[1]?.feedback, undefined)
  assert.equal(controller.getSnapshot().conversation?.messageTree?.[1]?.feedback, undefined)
  assert.deepEqual(harness.calls.feedback, [
    { conversationId: 'session_1', messageId: '20', feedbackType: 'GOOD' },
    {
      conversationId: 'session_1',
      messageId: '20',
      feedbackType: 'BAD',
      feedbackTag: 'nonsense',
      description: 'fixture detail',
    },
    { conversationId: 'session_1', messageId: '20', feedbackType: null },
  ])
  controller.dispose()
})

test('controller preserves feedback when the remote update fails', async () => {
  const harness = createBridgeHarness()
  harness.setDetail({
    id: 'session_1',
    title: 'Fixture feedback failure',
    messages: [{
      id: '2', role: 'assistant', content: 'Answer', status: 'complete', feedback: 'GOOD',
    }],
  })
  harness.setFeedback(async () => { throw new Error('fixture feedback failure') })
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  controller.activate('session_1')
  await settle()

  await assert.rejects(controller.setMessageFeedback('2', null), /fixture feedback failure/)
  assert.equal(controller.getSnapshot().conversation?.messages[0]?.feedback, 'GOOD')
  assert.equal(controller.getSnapshot().conversationError, 'fixture feedback failure')
  controller.dispose()
})

test('controller switches message branches and continues from the selected leaf', async () => {
  const harness = createBridgeHarness()
  const messageTree = [
    { id: '1', parentId: null, role: 'user' as const, content: 'Initial question', status: 'complete' as const },
    { id: '2', parentId: '1', role: 'assistant' as const, content: 'Initial answer', status: 'complete' as const },
    { id: '3', parentId: '2', role: 'user' as const, content: 'Old follow-up', status: 'complete' as const },
    { id: '4', parentId: '3', role: 'assistant' as const, content: 'Old answer', status: 'complete' as const },
    { id: '5', parentId: '2', role: 'user' as const, content: 'Edited follow-up', status: 'complete' as const },
    { id: '6', parentId: '5', role: 'assistant' as const, content: 'First answer', status: 'complete' as const },
    { id: '7', parentId: '5', role: 'assistant' as const, content: 'Regenerated answer', status: 'complete' as const },
  ]
  harness.setDetail({
    id: 'session_1',
    title: 'Fixture branches',
    messages: projectChatMessages(messageTree),
    messageTree,
  })
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  controller.activate('session_1')
  await settle()

  assert.deepEqual(
    controller.getSnapshot().conversation?.messages.map(message => message.id),
    ['1', '2', '5', '7'],
  )
  controller.selectMessageBranch('7', -1)
  assert.deepEqual(
    controller.getSnapshot().conversation?.messages.map(message => message.id),
    ['1', '2', '5', '6'],
  )
  assert.equal(controller.getSnapshot().conversation?.messages.at(-1)?.branchIndex, 1)

  controller.selectMessageBranch('5', -1)
  assert.deepEqual(
    controller.getSnapshot().conversation?.messages.map(message => message.id),
    ['1', '2', '3', '4'],
  )
  controller.setDraft('Continue this branch')
  await controller.send()
  assert.equal(harness.calls.send[0]?.parentMessageId, '4')
  controller.dispose()
})

test('controller explains that a stale preload must be restarted before regenerating', async () => {
  const harness = createBridgeHarness()
  harness.setDetail({
    id: 'session_1',
    title: 'Fixture branch',
    messages: [
      { id: '1', role: 'user', content: 'Question', status: 'complete' },
      { id: '2', role: 'assistant', content: 'Answer', status: 'complete' },
    ],
  })
  Reflect.deleteProperty(harness.bridge, 'regenerateMessage')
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
  assert.equal(controller.getSnapshot().options.searchEnabled, true)
  controller.setConversationMode('expert')
  assert.equal(controller.getSnapshot().conversationMode, 'expert')
  assert.equal(controller.getSnapshot().options.searchEnabled, false)
  controller.setConversationMode('vision')
  assert.equal(controller.getSnapshot().conversationMode, 'vision')
  assert.equal(controller.getSnapshot().options.searchEnabled, false)
  controller.setConversationMode('quick')
  assert.equal(controller.getSnapshot().options.searchEnabled, true)
  assert.equal(harness.calls.send.length, 0)

  controller.deactivate()
  assert.equal(controller.getSnapshot().mode, 'project')
  assert.deepEqual(harness.calls.states.at(-1), { mode: 'project' })
  controller.dispose()
})

test('controller uploads pasted images in quick mode and sends their file ids', async () => {
  const harness = createBridgeHarness()
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  controller.startDraft()

  controller.setConversationMode('expert')
  await controller.addAttachments([new File(['blocked'], 'blocked.txt', { type: 'text/plain' })])
  assert.equal(harness.calls.uploads.length, 0)
  assert.equal(controller.getSnapshot().conversationError, undefined)
  assert.deepEqual(controller.getSnapshot().attachments, [])

  controller.setConversationMode('quick')
  await controller.addAttachments([new File([new Uint8Array([1, 2, 3])], 'fixture.png', {
    type: 'image/png',
  })])
  assert.equal(controller.getSnapshot().conversationMode, 'quick')
  assert.equal(controller.getSnapshot().attachments[0]?.status, 'ready')
  assert.equal(harness.calls.uploads[0]?.mode, 'quick')

  controller.setDraft('识别这张图片')
  await controller.send()
  assert.equal(harness.calls.send[0]?.mode, 'quick')
  assert.deepEqual(harness.calls.send[0]?.refFileIds, ['file_fixture'])
  assert.deepEqual(controller.getSnapshot().attachments, [])
  const sentAttachment = controller.getSnapshot().conversation?.messages
    .find(message => message.role === 'user')
    ?.attachments?.[0]
  assert.equal(sentAttachment?.fileId, 'file_fixture')
  assert.equal(sentAttachment?.name, 'fixture.png')
  assert.match(sentAttachment?.previewUrl ?? '', /^blob:/)
  controller.dispose()
})

test('controller creates local previews for uploaded documents', async () => {
  const harness = createBridgeHarness()
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  controller.startDraft()

  await controller.addAttachments([new File(['preview content'], 'notes.md', { type: 'text/markdown' })])

  assert.equal(controller.getSnapshot().attachments[0]?.status, 'ready')
  assert.match(controller.getSnapshot().attachments[0]?.previewUrl ?? '', /^blob:/)
  controller.setConversationMode('vision')
  assert.equal(controller.getSnapshot().conversationMode, 'quick')
  const attachmentId = controller.getSnapshot().attachments[0]?.id
  assert.ok(attachmentId)
  controller.removeAttachment(attachmentId)
  controller.setConversationMode('vision')
  assert.equal(controller.getSnapshot().conversationMode, 'vision')
  controller.dispose()
})

test('controller cancels an in-flight attachment when it is removed', async () => {
  const harness = createBridgeHarness()
  const upload = deferred<UploadedAttachment>()
  harness.setUpload(async () => await upload.promise)
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  controller.startDraft()

  const adding = controller.addAttachments([new File(['fixture'], 'fixture.txt', { type: 'text/plain' })])
  await settle()
  const uploadId = harness.calls.uploads[0]?.uploadId
  assert.ok(uploadId)

  controller.removeAttachment(uploadId)
  assert.deepEqual(harness.calls.cancelledUploads, [uploadId])
  assert.deepEqual(controller.getSnapshot().attachments, [])

  upload.resolve({
    fileId: 'file_removed',
    name: 'fixture.txt',
    mimeType: 'text/plain',
    size: 7,
    kind: 'file',
  })
  await adding
  assert.deepEqual(controller.getSnapshot().attachments, [])
  controller.dispose()
})

test('controller serializes attachment uploads across picker batches', async () => {
  const harness = createBridgeHarness()
  const gates: Array<Deferred<void>> = []
  let activeUploads = 0
  let maximumActiveUploads = 0
  harness.setUpload(async request => {
    const gate = deferred<void>()
    gates.push(gate)
    activeUploads += 1
    maximumActiveUploads = Math.max(maximumActiveUploads, activeUploads)
    await gate.promise
    activeUploads -= 1
    return {
      fileId: `file_${request.name}`,
      name: request.name,
      mimeType: request.mimeType,
      size: request.bytes.byteLength,
      kind: 'file',
    }
  })
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  controller.startDraft()

  const firstBatch = controller.addAttachments([
    new File(['a'], 'a.txt', { type: 'text/plain' }),
    new File(['b'], 'b.txt', { type: 'text/plain' }),
  ])
  const secondBatch = controller.addAttachments([
    new File(['c'], 'c.txt', { type: 'text/plain' }),
  ])
  await settle()
  assert.equal(harness.calls.uploads.length, 1)

  gates[0]?.resolve(undefined)
  await settle()
  assert.equal(harness.calls.uploads.length, 2)
  gates[1]?.resolve(undefined)
  await settle()
  assert.equal(harness.calls.uploads.length, 3)
  gates[2]?.resolve(undefined)
  await Promise.all([firstBatch, secondBatch])

  assert.equal(maximumActiveUploads, 1)
  assert.deepEqual(controller.getSnapshot().attachments.map(attachment => attachment.status), [
    'ready',
    'ready',
    'ready',
  ])
  controller.dispose()
})

test('controller rejects drafts whose attachments exceed 500 MB in aggregate', async () => {
  const harness = createBridgeHarness()
  const controller = new DesktopChatController(harness.bridge, () => {})
  controller.initialize()
  await settle()
  controller.startDraft()
  const files = Array.from({ length: 6 }, (_, index) => ({
    name: `fixture-${index}.bin`,
    type: 'application/octet-stream',
    size: 90 * 1024 * 1024,
  }) as File)

  await controller.addAttachments(files)

  assert.deepEqual(harness.calls.uploads, [])
  assert.match(controller.getSnapshot().conversationError ?? '', /500 MB/)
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
