import type {
  ActiveChatGeneration,
  AuthStatus,
  ChatMessage,
  ChatOptions,
  ChatStreamEvent,
  ConversationDetail,
  ConversationMode,
  ConversationSummary,
  DeepSeekChatBridge,
  DesktopChatEvent,
  SendMessageReceipt,
} from '../../../../src/shared/deepseek-chat'

declare global {
  interface Window {
    desktop: {
      chat: DeepSeekChatBridge
    }
  }
}

export interface ChatControllerSnapshot {
  auth: AuthStatus
  conversations: ConversationSummary[]
  listPhase: 'pending' | 'ready' | 'error'
  listError?: string | undefined
  nextCursor?: string | undefined
  mode: 'project' | 'chat'
  activeConversationId?: string | undefined
  conversation?: ConversationDetail | undefined
  conversationPhase: 'idle' | 'loading' | 'ready' | 'error'
  conversationError?: string | undefined
  conversationMode: ConversationMode
  draft: string
  options: ChatOptions
  activeRequestId?: string | undefined
  failedRequestId?: string | undefined
  sendPending: boolean
}

interface FailedRequest {
  requestId: string
  messageId: string
}

const EMPTY_SNAPSHOT: ChatControllerSnapshot = {
  auth: { state: 'checking' },
  conversations: [],
  listPhase: 'pending',
  mode: 'project',
  conversationPhase: 'idle',
  conversationMode: 'quick',
  draft: '',
  options: { thinkingEnabled: false, searchEnabled: true },
  sendPending: false,
}

export function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  return error.message.replace(/^Error invoking remote method '[^']+': Error: /, '')
}

function updateMessage(
  detail: ConversationDetail,
  messageId: string,
  update: (message: ChatMessage) => ChatMessage,
): ConversationDetail {
  return {
    ...detail,
    messages: detail.messages.map(message => message.id === messageId ? update(message) : message),
  }
}

export class DesktopChatController {
  private snapshot: ChatControllerSnapshot = EMPTY_SNAPSHOT
  private readonly listeners = new Set<() => void>()
  private readonly details = new Map<string, ConversationDetail>()
  private readonly drafts = new Map<string, string>()
  private readonly requests = new Map<string, {
    requestId: string
    messageId: string
    lastSequence: number
  }>()
  private readonly failed = new Map<string, FailedRequest>()
  private readonly pendingContent = new Map<string, { content: string; reasoning: string }>()
  private readonly earlyStreamEvents = new Map<string, ChatStreamEvent[]>()
  private readonly recoveredGenerations = new Map<string, ActiveChatGeneration>()
  private readonly pendingSends = new Set<string>()
  private eventDisposer: (() => void) | undefined
  private frameRequest = 0
  private readonly conversationLoads = new Map<string, number>()
  private listLoad = 0
  private selectionRevision = 0
  private accountRevision = 0
  private authEventRevision = 0

  public constructor(
    private readonly bridge: DeepSeekChatBridge,
    private readonly clearProjectSelection: () => void,
  ) {}

  public readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  public readonly getSnapshot = (): ChatControllerSnapshot => this.snapshot

  public initialize(): void {
    this.eventDisposer = this.bridge.onEvent(event => { this.handleEvent(event) })
    const authEventRevision = this.authEventRevision
    void Promise.all([
      this.bridge.getAuthStatus(),
      this.bridge.getUiState(),
      this.bridge.getRuntimeState(),
    ])
      .then(([initialAuth, uiState, runtime]) => {
        const authChangedDuringLoad = authEventRevision !== this.authEventRevision
        const auth = authChangedDuringLoad ? this.snapshot.auth : initialAuth
        if (!authChangedDuringLoad) this.patch({ auth })
        if (auth.state === 'signed-in') {
          for (const generation of runtime.activeGenerations) this.recoverGeneration(generation)
          void this.refreshConversations()
        }
        if (uiState.mode === 'chat' && (!authChangedDuringLoad || auth.state === 'signed-in')) {
          const recoveredId = auth.state === 'signed-in'
            ? uiState.conversationId ?? runtime.activeGenerations.at(-1)?.conversationId
            : undefined
          this.activate(recoveredId, false)
        }
      })
      .catch(error => {
        this.patch({
          auth: { state: 'signed-out', message: errorMessage(error) },
          listPhase: 'error',
          listError: errorMessage(error),
        })
      })
  }

  public dispose(): void {
    this.eventDisposer?.()
    this.eventDisposer = undefined
    if (this.frameRequest !== 0) cancelAnimationFrame(this.frameRequest)
    this.frameRequest = 0
    this.listeners.clear()
  }

  public activate(conversationId?: string, persist = true): void {
    this.clearProjectSelection()
    this.rememberDraft()
    this.selectionRevision += 1
    const key = conversationId ?? 'draft'
    const cached = conversationId === undefined ? {
      id: '',
      title: '新对话',
      messages: [],
    } : this.details.get(conversationId)
    this.patch({
      mode: 'chat',
      ...(conversationId === undefined ? { activeConversationId: undefined } : { activeConversationId: conversationId }),
      conversation: cached,
      conversationPhase: conversationId === undefined || cached !== undefined ? 'ready' : 'loading',
      conversationError: undefined,
      conversationMode: 'quick',
      draft: this.drafts.get(key) ?? '',
      sendPending: this.pendingSends.has(key),
      ...this.requestFields(conversationId),
    })
    if (persist) this.persistUiState({
      mode: 'chat',
      ...(conversationId === undefined ? {} : { conversationId }),
    })
    if (conversationId !== undefined
      && (cached === undefined || this.recoveredGenerations.has(conversationId))) {
      void this.loadConversation(conversationId)
    }
  }

  public deactivate(): void {
    if (this.snapshot.mode === 'project') return
    this.rememberDraft()
    this.selectionRevision += 1
    this.patch({ mode: 'project', sendPending: false })
    this.persistUiState({
      mode: 'project',
      ...(this.snapshot.activeConversationId === undefined
        ? {}
        : { conversationId: this.snapshot.activeConversationId }),
    })
  }

  public startDraft(): void {
    if (this.snapshot.auth.state !== 'signed-in') {
      void this.openLogin()
      return
    }
    this.activate()
  }

  public async openLogin(): Promise<void> {
    try {
      await this.bridge.openLogin()
    } catch (error) {
      this.clearAccountState({ state: 'signed-out', message: errorMessage(error) }, this.snapshot.mode)
    }
  }

  public async logout(): Promise<void> {
    try {
      await this.bridge.logout()
      this.clearAccountState({ state: 'signed-out' }, 'project')
    } catch (error) {
      this.patch({ conversationError: errorMessage(error) })
    }
  }

  public setDraft(draft: string): void {
    this.patch({ draft })
    this.drafts.set(this.activeKey(), draft)
  }

  public setOptions(options: ChatOptions): void {
    this.patch({ options: { ...options } })
  }

  public setConversationMode(conversationMode: ConversationMode): void {
    if ((this.snapshot.conversation?.messages.length ?? 0) > 0
      || this.snapshot.activeRequestId !== undefined
      || this.snapshot.sendPending) return
    this.patch({ conversationMode })
  }

  public async send(): Promise<void> {
    const prompt = this.snapshot.draft.trim()
    if (prompt === '' || this.snapshot.auth.state !== 'signed-in') return
    const currentId = this.snapshot.activeConversationId
    const key = currentId ?? 'draft'
    if (this.pendingSends.has(key)) return
    if (currentId !== undefined && this.requests.has(currentId)) return
    const sourceDetail = currentId === undefined ? this.snapshot.conversation : this.details.get(currentId)
    const selectionRevision = this.selectionRevision
    const accountRevision = this.accountRevision
    this.pendingSends.add(key)
    this.patch({ conversationError: undefined, sendPending: true })
    try {
      const receipt = await this.bridge.sendMessage({
        ...(currentId === undefined ? {} : { conversationId: currentId }),
        prompt,
        options: { ...this.snapshot.options },
      })
      if (accountRevision !== this.accountRevision) return
      this.adoptReceipt(receipt, prompt, currentId, sourceDetail, selectionRevision)
    } catch (error) {
      if (accountRevision === this.accountRevision && this.isSelected(currentId, selectionRevision)) {
        this.patch({ conversationError: errorMessage(error) })
      }
    } finally {
      this.pendingSends.delete(key)
      if (this.activeKey() === key) this.patch({ sendPending: false })
    }
  }

  public async editMessage(messageId: string, prompt: string): Promise<void> {
    const conversationId = this.snapshot.activeConversationId
    const normalized = prompt.trim()
    if (conversationId === undefined || normalized === ''
      || this.snapshot.auth.state !== 'signed-in'
      || this.requests.has(conversationId)
      || this.pendingSends.has(conversationId)) return
    const source = this.details.get(conversationId)
    const messageIndex = source?.messages.findIndex(message => message.id === messageId) ?? -1
    const edited = source?.messages[messageIndex]
    if (source === undefined || edited?.role !== 'user') throw new Error('只能编辑用户消息')

    const accountRevision = this.accountRevision
    const selectionRevision = this.selectionRevision
    this.pendingSends.add(conversationId)
    this.patch({ conversationError: undefined, sendPending: true })
    try {
      const editMessage = this.bridge.editMessage
      if (typeof editMessage !== 'function') {
        throw new Error('应用组件已更新，请完全退出并重新打开 DeepSeek Harness 后重试')
      }
      const remote = await this.bridge.getConversation(conversationId)
      if (accountRevision !== this.accountRevision) return
      const sameId = remote.messages.find(message => message.id === edited.id && message.role === 'user')
      const indexed = remote.messages[messageIndex]
      const sameIndex = indexed?.role === 'user' && indexed.content === edited.content
        ? indexed
        : undefined
      const sameContent = remote.messages.findLast(message => (
        message.role === 'user' && message.content === edited.content
      ))
      const remoteMessage = sameId ?? sameIndex ?? sameContent
      if (remoteMessage === undefined) throw new Error('找不到要编辑的消息，请刷新对话后重试')
      const receipt = await editMessage({
        conversationId,
        messageId: remoteMessage.id,
        prompt: normalized,
        options: { ...this.snapshot.options },
      })
      if (accountRevision !== this.accountRevision) return
      this.adoptEditedReceipt(
        receipt,
        normalized,
        messageId,
        source,
        selectionRevision,
      )
    } catch (error) {
      if (accountRevision === this.accountRevision
        && this.isSelected(conversationId, selectionRevision)) {
        this.patch({ conversationError: errorMessage(error) })
      }
      throw error
    } finally {
      this.pendingSends.delete(conversationId)
      if (this.snapshot.activeConversationId === conversationId) this.patch({ sendPending: false })
    }
  }

  public async regenerateMessage(messageId: string): Promise<void> {
    const conversation = this.snapshot.conversation
    const assistantIndex = conversation?.messages.findIndex(message => message.id === messageId) ?? -1
    if (conversation === undefined || conversation.messages[assistantIndex]?.role !== 'assistant') return
    const user = conversation.messages.slice(0, assistantIndex).findLast(message => message.role === 'user')
    if (user === undefined) throw new Error('找不到对应的用户消息')
    await this.editMessage(user.id, user.content)
  }

  public async stop(): Promise<void> {
    const requestId = this.snapshot.activeRequestId
    if (requestId === undefined) return
    try {
      await this.bridge.stopGeneration(requestId)
    } catch (error) {
      this.patch({ conversationError: errorMessage(error) })
    }
  }

  public async retry(): Promise<void> {
    const conversationId = this.snapshot.activeConversationId
    if (conversationId === undefined) return
    const failed = this.failed.get(conversationId)
    if (failed === undefined || this.requests.has(conversationId) || this.pendingSends.has(conversationId)) return
    const accountRevision = this.accountRevision
    this.pendingSends.add(conversationId)
    this.patch({ conversationError: undefined, sendPending: true })
    try {
      const receipt = await this.bridge.retryMessage(failed.requestId)
      if (accountRevision !== this.accountRevision) return
      const detail = this.details.get(conversationId)
      if (detail !== undefined) {
        const replaced = updateMessage(detail, failed.messageId, message => ({
          ...message,
          id: receipt.assistantMessageId,
          content: '',
          reasoning: undefined,
          reasoningDurationSeconds: undefined,
          sources: undefined,
          status: 'streaming',
          error: undefined,
        }))
        this.details.set(conversationId, replaced)
      }
      this.failed.delete(conversationId)
      this.requests.set(conversationId, {
        requestId: receipt.requestId,
        messageId: receipt.assistantMessageId,
        lastSequence: 0,
      })
      this.syncActiveDetail(conversationId)
      this.replayEarlyEvents(receipt)
    } catch (error) {
      if (accountRevision === this.accountRevision && this.snapshot.activeConversationId === conversationId) {
        this.patch({ conversationError: errorMessage(error) })
      }
    } finally {
      this.pendingSends.delete(conversationId)
      if (this.snapshot.activeConversationId === conversationId) this.patch({ sendPending: false })
    }
  }

  public async rename(title: string): Promise<void> {
    const conversationId = this.snapshot.activeConversationId
    if (conversationId === undefined) return
    try {
      await this.renameConversation(conversationId, title)
    } catch (error) {
      if (this.snapshot.activeConversationId === conversationId) {
        this.patch({ conversationError: errorMessage(error) })
      }
    }
  }

  public async renameConversation(conversationId: string, title: string): Promise<void> {
    const normalized = title.trim()
    if (normalized === '') throw new Error('对话名称不能为空')
    const accountRevision = this.accountRevision
    const updatedAt = await this.bridge.renameConversation(conversationId, normalized)
    if (accountRevision !== this.accountRevision) return
    this.applyConversationRename(conversationId, normalized, updatedAt)
  }

  private applyConversationRename(conversationId: string, title: string, updatedAt: number): void {
    const detail = this.details.get(conversationId)
    const detailChanged = detail !== undefined && detail.title !== title
    const renamed = detailChanged ? { ...detail, title } : detail
    if (renamed !== undefined) this.details.set(conversationId, renamed)
    const currentSummary = this.snapshot.conversations.find(item => item.id === conversationId)
    const conversationsChanged = this.snapshot.conversations[0]?.id !== conversationId
      || currentSummary?.title !== title
      || currentSummary?.updatedAt !== updatedAt
    if (!conversationsChanged && !detailChanged) return
    this.patch({
      ...(conversationsChanged ? {
        conversations: [
          { id: conversationId, title, updatedAt },
          ...this.snapshot.conversations.filter(item => item.id !== conversationId),
        ],
      } : {}),
      ...(detailChanged
        && this.snapshot.mode === 'chat'
        && this.snapshot.activeConversationId === conversationId
        ? { conversation: renamed }
        : {}),
    })
  }

  public async deleteActive(): Promise<void> {
    const conversationId = this.snapshot.activeConversationId
    if (conversationId === undefined || this.pendingSends.has(conversationId)) return
    try {
      await this.deleteConversation(conversationId)
    } catch (error) {
      if (this.snapshot.activeConversationId === conversationId) {
        this.patch({ conversationError: errorMessage(error) })
      }
    }
  }

  public async deleteConversation(conversationId: string): Promise<void> {
    if (this.pendingSends.has(conversationId)) throw new Error('对话正在生成，暂时无法删除')
    const accountRevision = this.accountRevision
    await this.bridge.deleteConversation(conversationId)
    if (accountRevision !== this.accountRevision) return
    this.details.delete(conversationId)
    this.drafts.delete(conversationId)
    this.requests.delete(conversationId)
    this.failed.delete(conversationId)
    this.recoveredGenerations.delete(conversationId)
    this.pendingSends.delete(conversationId)
    this.patch({
      conversations: this.snapshot.conversations.filter(item => item.id !== conversationId),
    })
    if (this.snapshot.mode === 'chat' && this.snapshot.activeConversationId === conversationId) {
      this.activate()
    }
  }

  public async refreshConversations(reset = true): Promise<void> {
    if (this.snapshot.auth.state !== 'signed-in') return
    const generation = ++this.listLoad
    this.patch({ listPhase: reset ? 'pending' : this.snapshot.listPhase, listError: undefined })
    try {
      const page = await this.bridge.listConversations(reset ? undefined : this.snapshot.nextCursor)
      if (generation !== this.listLoad) return
      const items = reset
        ? page.items
        : [...this.snapshot.conversations, ...page.items.filter(item => (
          !this.snapshot.conversations.some(current => current.id === item.id)
        ))]
      for (const item of items) {
        const detail = this.details.get(item.id)
        if (detail !== undefined && detail.title !== item.title) {
          this.details.set(item.id, { ...detail, title: item.title })
        }
      }
      const activeDetail = this.snapshot.activeConversationId === undefined
        ? undefined
        : this.details.get(this.snapshot.activeConversationId)
      this.patch({
        conversations: items,
        listPhase: 'ready',
        nextCursor: page.nextCursor,
        ...(activeDetail === undefined ? {} : { conversation: activeDetail }),
      })
    } catch (error) {
      if (generation !== this.listLoad) return
      this.patch({ listPhase: 'error', listError: errorMessage(error) })
    }
  }

  private async loadConversation(conversationId: string): Promise<void> {
    const generation = (this.conversationLoads.get(conversationId) ?? 0) + 1
    this.conversationLoads.set(conversationId, generation)
    const recovery = this.recoveredGenerations.get(conversationId)
    try {
      const detail = await this.bridge.getConversation(conversationId)
      if (generation !== this.conversationLoads.get(conversationId)) return
      const request = this.requests.get(conversationId)
      if (recovery !== undefined) {
        this.details.set(conversationId, this.mergeRecoveredGeneration(
          detail,
          recovery,
          this.details.get(conversationId),
        ))
        if (request?.requestId !== recovery.requestId) this.recoveredGenerations.delete(conversationId)
      } else if (request === undefined) {
        this.details.set(conversationId, detail)
      } else {
        return
      }
      if (this.snapshot.activeConversationId === conversationId) {
        this.patch({
          conversation: this.details.get(conversationId),
          conversationPhase: 'ready',
          conversationError: undefined,
        })
      }
    } catch (error) {
      if (generation !== this.conversationLoads.get(conversationId)
        || this.snapshot.activeConversationId !== conversationId) return
      this.patch({
        conversationPhase: 'error',
        conversationError: errorMessage(error),
      })
    }
  }

  private adoptReceipt(
    receipt: SendMessageReceipt,
    prompt: string,
    sourceConversationId: string | undefined,
    sourceDetail: ConversationDetail | undefined,
    selectionRevision: number,
  ): void {
    const latestSource = sourceConversationId === undefined
      ? sourceDetail
      : this.details.get(sourceConversationId) ?? sourceDetail
    const base: ConversationDetail = latestSource ?? {
      id: receipt.conversationId,
      title: '新对话',
      messages: [],
    }
    const messages = [
      ...base.messages,
      { id: receipt.userMessageId, role: 'user' as const, content: prompt, status: 'complete' as const },
      { id: receipt.assistantMessageId, role: 'assistant' as const, content: '', status: 'streaming' as const },
    ]
    const detail = { ...base, id: receipt.conversationId, messages }
    this.details.set(receipt.conversationId, detail)
    this.requests.set(receipt.conversationId, {
      requestId: receipt.requestId,
      messageId: receipt.assistantMessageId,
      lastSequence: 0,
    })
    this.failed.delete(receipt.conversationId)
    this.drafts.set(receipt.conversationId, '')
    this.drafts.delete(sourceConversationId ?? 'draft')
    if (this.isSelected(sourceConversationId, selectionRevision)) {
      this.selectionRevision += 1
      this.patch({
        activeConversationId: receipt.conversationId,
        conversation: detail,
        conversationPhase: 'ready',
        draft: '',
        activeRequestId: receipt.requestId,
        failedRequestId: undefined,
        sendPending: false,
      })
      this.persistUiState({ mode: 'chat', conversationId: receipt.conversationId })
    }
    this.replayEarlyEvents(receipt)
    this.flushPending()
  }

  private adoptEditedReceipt(
    receipt: SendMessageReceipt,
    prompt: string,
    editedMessageId: string,
    sourceDetail: ConversationDetail,
    selectionRevision: number,
  ): void {
    const latest = this.details.get(receipt.conversationId) ?? sourceDetail
    const messageIndex = latest.messages.findIndex(message => message.id === editedMessageId)
    if (messageIndex < 0) throw new Error('要编辑的消息已发生变化，请重试')
    const detail: ConversationDetail = {
      ...latest,
      messages: [
        ...latest.messages.slice(0, messageIndex),
        { id: receipt.userMessageId, role: 'user', content: prompt, status: 'complete' },
        { id: receipt.assistantMessageId, role: 'assistant', content: '', status: 'streaming' },
      ],
    }
    this.details.set(receipt.conversationId, detail)
    this.requests.set(receipt.conversationId, {
      requestId: receipt.requestId,
      messageId: receipt.assistantMessageId,
      lastSequence: 0,
    })
    this.failed.delete(receipt.conversationId)
    if (this.isSelected(receipt.conversationId, selectionRevision)) {
      this.patch({
        conversation: detail,
        conversationPhase: 'ready',
        activeRequestId: receipt.requestId,
        failedRequestId: undefined,
      })
    }
    this.replayEarlyEvents(receipt)
    this.flushPending()
  }

  private handleEvent(event: DesktopChatEvent): void {
    if (event.type === 'auth-changed') {
      this.authEventRevision += 1
      if (event.status.state === 'signed-in') {
        this.patch({ auth: event.status })
        void this.refreshConversations()
      } else {
        this.clearAccountState(event.status, this.snapshot.mode)
      }
      return
    }
    if (event.type === 'conversations-changed') {
      if (this.snapshot.auth.state === 'signed-in') void this.refreshConversations()
      return
    }
    if (event.type === 'conversation-renamed') {
      this.applyConversationRename(event.conversationId, event.title, event.updatedAt)
      return
    }

    const stream = event.event
    const request = this.requests.get(stream.conversationId)
    if (request?.requestId !== stream.requestId || request.messageId !== stream.messageId) {
      const queued = this.earlyStreamEvents.get(stream.requestId) ?? []
      if (queued.length < 128) queued.push(stream)
      this.earlyStreamEvents.set(stream.requestId, queued)
      if (this.earlyStreamEvents.size > 32) {
        const oldest = this.earlyStreamEvents.keys().next().value as string | undefined
        if (oldest !== undefined) this.earlyStreamEvents.delete(oldest)
      }
      return
    }
    this.acceptStreamEvent(stream)
  }

  private replayEarlyEvents(receipt: SendMessageReceipt): void {
    const earlyEvents = this.earlyStreamEvents.get(receipt.requestId) ?? []
    this.earlyStreamEvents.delete(receipt.requestId)
    for (const event of earlyEvents) {
      const active = this.requests.get(receipt.conversationId)
      if (active?.requestId !== receipt.requestId) break
      this.acceptStreamEvent(event)
    }
  }

  private applyStreamEvent(stream: ChatStreamEvent): void {
    const conversationId = stream.conversationId
    if (stream.type === 'content-delta' || stream.type === 'reasoning-delta') {
      const pending = this.pendingContent.get(stream.messageId) ?? { content: '', reasoning: '' }
      if (stream.type === 'content-delta') pending.content += stream.delta
      else pending.reasoning += stream.delta
      this.pendingContent.set(stream.messageId, pending)
      this.scheduleFlush()
      return
    }

    this.flushPending()
    const detail = this.details.get(conversationId)
    if (detail !== undefined && stream.type === 'sources') {
      this.details.set(conversationId, updateMessage(detail, stream.messageId, message => ({
        ...message,
        sources: stream.sources,
      })))
      this.syncActiveDetail(conversationId)
      return
    }
    if (detail !== undefined && stream.type === 'reasoning-duration') {
      this.details.set(conversationId, updateMessage(detail, stream.messageId, message => ({
        ...message,
        reasoningDurationSeconds: stream.seconds,
      })))
      this.syncActiveDetail(conversationId)
      return
    }
    if (stream.type === 'done') {
      if (detail !== undefined) {
        this.details.set(conversationId, updateMessage(detail, stream.messageId, message => ({
          ...message,
          status: 'complete',
        })))
      }
      this.requests.delete(conversationId)
      this.failed.delete(conversationId)
      if (this.recoveredGenerations.has(conversationId)) void this.loadConversation(conversationId)
      this.syncActiveDetail(conversationId)
      return
    }
    if (stream.type === 'stopped' || stream.type === 'error') {
      if (detail !== undefined) {
        this.details.set(conversationId, updateMessage(detail, stream.messageId, message => ({
          ...message,
          status: stream.type === 'stopped' ? 'stopped' : 'error',
          ...(stream.type === 'error' ? { error: stream.message } : {}),
        })))
      }
      this.requests.delete(conversationId)
      if (this.recoveredGenerations.has(conversationId)) void this.loadConversation(conversationId)
      if (stream.type === 'stopped' || stream.retryable) {
        this.failed.set(conversationId, { requestId: stream.requestId, messageId: stream.messageId })
      } else {
        this.failed.delete(conversationId)
      }
      this.syncActiveDetail(conversationId)
    }
  }

  private scheduleFlush(): void {
    if (this.frameRequest !== 0) return
    this.frameRequest = requestAnimationFrame(() => {
      this.frameRequest = 0
      this.flushPending()
    })
  }

  private recoverGeneration(generation: ActiveChatGeneration): void {
    this.recoveredGenerations.set(generation.conversationId, generation)
    this.requests.set(generation.conversationId, {
      requestId: generation.requestId,
      messageId: generation.assistantMessageId,
      lastSequence: generation.sequence,
    })
    this.details.set(
      generation.conversationId,
      this.mergeRecoveredGeneration(undefined, generation, undefined),
    )
    this.replayEarlyEvents(generation)
  }

  private acceptStreamEvent(stream: ChatStreamEvent): void {
    const request = this.requests.get(stream.conversationId)
    if (request?.requestId !== stream.requestId || request.messageId !== stream.messageId) return
    if (stream.sequence <= request.lastSequence) return
    request.lastSequence = stream.sequence
    this.applyStreamEvent(stream)
  }

  private mergeRecoveredGeneration(
    fetched: ConversationDetail | undefined,
    generation: ActiveChatGeneration,
    current: ConversationDetail | undefined,
  ): ConversationDetail {
    const source = fetched ?? current ?? {
      id: generation.conversationId,
      title: '新对话',
      messages: [],
    }
    let baseMessages = source.messages
    if (generation.parentMessageId === null) {
      baseMessages = []
    } else {
      const parentId = String(generation.parentMessageId)
      const parentIndex = source.messages.findIndex(message => message.id === parentId)
      if (parentIndex >= 0) {
        baseMessages = source.messages.slice(0, parentIndex + 1)
      } else {
        const promptIndex = source.messages.findLastIndex(message => (
          message.role === 'user' && message.content === generation.prompt
        ))
        if (promptIndex >= 0) baseMessages = source.messages.slice(0, promptIndex)
      }
    }
    const currentAssistant = current?.messages.find(message => (
      message.id === generation.assistantMessageId
    ))
    const content = currentAssistant !== undefined
      && currentAssistant.content.length > generation.content.length
      ? currentAssistant.content
      : generation.content
    const reasoning = currentAssistant !== undefined
      && (currentAssistant.reasoning?.length ?? 0) > (generation.reasoning?.length ?? 0)
      ? currentAssistant.reasoning
      : generation.reasoning
    return {
      id: generation.conversationId,
      title: source.title,
      messages: [
        ...baseMessages,
        {
          id: generation.userMessageId,
          role: 'user',
          content: generation.prompt,
          status: 'complete',
        },
        {
          id: generation.assistantMessageId,
          role: 'assistant',
          content,
          ...(reasoning === undefined ? {} : { reasoning }),
          ...(currentAssistant?.reasoningDurationSeconds !== undefined
            ? { reasoningDurationSeconds: currentAssistant.reasoningDurationSeconds }
            : generation.reasoningDurationSeconds === undefined
              ? {}
              : { reasoningDurationSeconds: generation.reasoningDurationSeconds }),
          ...(currentAssistant?.sources !== undefined
            ? { sources: currentAssistant.sources }
            : generation.sources === undefined ? {} : { sources: generation.sources }),
          status: currentAssistant?.status ?? 'streaming',
          ...(currentAssistant?.error === undefined ? {} : { error: currentAssistant.error }),
        },
      ],
    }
  }

  private flushPending(): void {
    if (this.frameRequest !== 0) cancelAnimationFrame(this.frameRequest)
    this.frameRequest = 0
    if (this.pendingContent.size === 0) return
    const pending = [...this.pendingContent.entries()]
    this.pendingContent.clear()
    for (const [messageId, delta] of pending) {
      let matched = false
      for (const [conversationId, detail] of this.details) {
        if (!detail.messages.some(message => message.id === messageId)) continue
        matched = true
        this.details.set(conversationId, updateMessage(detail, messageId, message => ({
          ...message,
          content: `${message.content}${delta.content}`,
          reasoning: `${message.reasoning ?? ''}${delta.reasoning}` || undefined,
        })))
        this.syncActiveDetail(conversationId)
        break
      }
      if (!matched) this.pendingContent.set(messageId, delta)
    }
  }

  private syncActiveDetail(conversationId: string): void {
    if (this.snapshot.activeConversationId !== conversationId) return
    this.patch({
      conversation: this.details.get(conversationId),
      conversationPhase: 'ready',
      ...this.requestFields(conversationId),
    })
  }

  private requestFields(conversationId?: string): Pick<ChatControllerSnapshot, 'activeRequestId' | 'failedRequestId'> {
    if (conversationId === undefined) return { activeRequestId: undefined, failedRequestId: undefined }
    return {
      activeRequestId: this.requests.get(conversationId)?.requestId,
      failedRequestId: this.failed.get(conversationId)?.requestId,
    }
  }

  private activeKey(): string {
    return this.snapshot.activeConversationId ?? 'draft'
  }

  private isSelected(conversationId: string | undefined, revision: number): boolean {
    return this.snapshot.mode === 'chat'
      && this.snapshot.activeConversationId === conversationId
      && (conversationId !== undefined || this.selectionRevision === revision)
  }

  private clearAccountState(status: AuthStatus, mode: 'project' | 'chat'): void {
    this.accountRevision += 1
    this.selectionRevision += 1
    this.conversationLoads.clear()
    this.listLoad += 1
    this.details.clear()
    this.drafts.clear()
    this.requests.clear()
    this.failed.clear()
    this.recoveredGenerations.clear()
    this.pendingSends.clear()
    this.pendingContent.clear()
    this.earlyStreamEvents.clear()
    if (this.frameRequest !== 0) cancelAnimationFrame(this.frameRequest)
    this.frameRequest = 0
    this.patch({
      auth: status,
      conversations: [],
      listPhase: 'ready',
      listError: undefined,
      nextCursor: undefined,
      mode,
      activeConversationId: undefined,
      conversation: undefined,
      conversationPhase: mode === 'chat' ? 'ready' : 'idle',
      conversationError: undefined,
      conversationMode: 'quick',
      draft: '',
      activeRequestId: undefined,
      failedRequestId: undefined,
      sendPending: false,
    })
    this.persistUiState({ mode })
  }

  private persistUiState(state: { mode: 'project' | 'chat'; conversationId?: string }): void {
    void this.bridge.setUiState(state).catch(error => {
      const matches = this.snapshot.mode === state.mode
        && (state.mode === 'project' || this.snapshot.activeConversationId === state.conversationId)
      if (matches) this.patch({ conversationError: errorMessage(error) })
    })
  }

  private rememberDraft(): void {
    this.drafts.set(this.activeKey(), this.snapshot.draft)
  }

  private patch(patch: Partial<ChatControllerSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of this.listeners) listener()
  }
}
