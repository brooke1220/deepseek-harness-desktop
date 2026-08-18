import { BrowserWindow, session } from 'electron'
import { randomUUID } from 'node:crypto'
import {
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import type {
  ActiveChatGeneration,
  AttachmentPreviewData,
  AuthStatus,
  ChatOptions,
  ChatStreamEvent,
  ChatStreamEventPayload,
  ConversationMode,
  ConversationDetail,
  ConversationPage,
  ConversationSummary,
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
} from '../../shared/deepseek-chat'
import {
  DEEPSEEK_API_BASE,
  DEEPSEEK_CHAT_ORIGIN,
  DEEPSEEK_SIGN_IN_URL,
  DeepSeekAuthError,
  DeepSeekProtocolError,
  DeepSeekRateLimitError,
  DeepSeekRequestError,
  DeepSeekStreamError,
  DeepSeekWebAdapter,
  type CompletionDelta,
  type DeepSeekWebModelConfig,
  type WireMessageId,
} from './protocol'
import { chromiumUserAgent } from './browser-identity'
import {
  AccountConcurrencyLimiter,
  AccountConcurrencyQueueFullError,
  DEEPSEEK_ACCOUNT_CONCURRENCY_LIMIT,
} from './concurrency'
import { DeepSeekPowSolver } from './pow'

const CHAT_PARTITION = 'persist:deepseek-chat'
// The Electron partition currently owns one signed-in account; keep the key explicit for future multi-account maps.
const CURRENT_ACCOUNT_KEY = 'deepseek-current-account'
const AUTH_HEADER_NAMES = new Set([
  'authorization',
  'x-app-version',
  'x-client-locale',
  'x-client-platform',
  'x-client-version',
  'x-device-id',
])

interface DeepSeekChatServiceOptions {
  getMainWindow: () => BrowserWindow | undefined
  statePath: string
  publish: (event: DesktopChatEvent) => void
}

interface GenerationRecordBase {
  conversationId: string
  parentMessageId: WireMessageId | null
  prompt: string
  options: ChatOptions
}

type RetryRecord = GenerationRecordBase & (
  | { kind: 'completion'; mode: ConversationMode; refFileIds: string[] }
  | { kind: 'edit'; messageId: WireMessageId; refFileIds?: string[] | undefined }
  | { kind: 'regenerate'; messageId: WireMessageId }
)

interface ActiveGeneration {
  controller: AbortController
  finished: Promise<void>
  snapshot: ActiveChatGeneration
  terminal: boolean
}

interface ActiveUpload {
  controller: AbortController
  finished: Promise<void>
}

function isDeepSeekNavigation(target: string): boolean {
  try {
    const url = new URL(target)
    return url.protocol === 'https:'
      && (url.hostname === 'deepseek.com' || url.hostname.endsWith('.deepseek.com'))
  } catch {
    return false
  }
}

function isDeepSeekSignInNavigation(target: string): boolean {
  try {
    const url = new URL(target)
    return url.origin === DEEPSEEK_CHAT_ORIGIN && url.pathname.replace(/\/+$/, '') === '/sign_in'
  } catch {
    return false
  }
}

function isRequestBlockedPage(title: string): boolean {
  return /request blocked/i.test(title)
}

function defaultUiState(): DesktopChatUiState {
  return { mode: 'project' }
}

function parseUiState(value: unknown): DesktopChatUiState {
  if (value === null || typeof value !== 'object') return defaultUiState()
  const candidate = value as Record<string, unknown>
  if (candidate.mode !== 'project' && candidate.mode !== 'chat') return defaultUiState()
  const conversationId = typeof candidate.conversationId === 'string'
    ? candidate.conversationId
    : undefined
  return {
    mode: candidate.mode,
    ...(conversationId === undefined ? {} : { conversationId }),
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function wireMessageId(value: string): WireMessageId {
  if (/^(?:0|[1-9]\d*)$/.test(value)) {
    const parsed = Number(value)
    if (Number.isSafeInteger(parsed)) return parsed
  }
  return value
}

export class DeepSeekChatService {
  private readonly browserSession = session.fromPartition(CHAT_PARTITION)
  private readonly powSolver = new DeepSeekPowSolver(this.browserSession)
  private readonly adapter = new DeepSeekWebAdapter(
    this.browserSession,
    () => ({ ...this.authHeaders }),
    (challenge, signal) => this.powSolver.solve(challenge, signal),
  )
  private readonly accountConcurrency = new AccountConcurrencyLimiter(DEEPSEEK_ACCOUNT_CONCURRENCY_LIMIT)
  private readonly activeByRequest = new Map<string, ActiveGeneration>()
  private readonly activeByConversation = new Map<string, string>()
  private readonly retries = new Map<string, RetryRecord>()
  private readonly latestRetryByConversation = new Map<string, string>()
  private readonly attachmentUploads = new Map<string, ActiveUpload>()
  private authHeaders: Record<string, string> = {}
  private authRevision = 0
  private authStatus: AuthStatus = { state: 'checking' }
  private loginWindow: BrowserWindow | undefined
  private validation: Promise<void> | undefined
  private uiState: DesktopChatUiState
  private readonly authListeners = new Set<(status: AuthStatus) => void>()

  public constructor(private readonly options: DeepSeekChatServiceOptions) {
    this.uiState = this.loadUiState()
  }

  public initialize(): void {
    this.browserSession.setUserAgent(chromiumUserAgent(process.versions.chrome))
    this.browserSession.setPermissionCheckHandler(() => false)
    this.browserSession.setPermissionRequestHandler((_contents, _permission, callback) => {
      callback(false)
    })
    this.installRequestCapture()
    void this.bootstrapAuth()
  }

  public getAuthStatus(): AuthStatus {
    return { ...this.authStatus }
  }

  public subscribeAuthStatus(listener: (status: AuthStatus) => void): () => void {
    this.authListeners.add(listener)
    return () => { this.authListeners.delete(listener) }
  }

  public async discoverGatewayModels(signal?: AbortSignal): Promise<DeepSeekWebModelConfig[]> {
    await this.requireSignedIn()
    return await this.runRequest(() => this.adapter.listEnabledModels(signal), signal)
  }

  public async createGatewayConversation(signal?: AbortSignal): Promise<string> {
    await this.requireSignedIn()
    return (await this.runRequest(() => this.adapter.createConversation(signal), signal)).id
  }

  public async deleteGatewayConversation(conversationId: string, signal?: AbortSignal): Promise<void> {
    await this.requireSignedIn()
    await this.runRequest(() => this.adapter.deleteConversation(conversationId, signal), signal)
  }

  public async uploadGatewayAttachment(
    request: UploadAttachmentRequest,
    signal: AbortSignal,
  ): Promise<UploadedAttachment> {
    await this.requireSignedIn()
    return await this.runRequest(() => this.adapter.uploadAttachment(request, signal), signal)
  }

  public async completeGatewayConversation(
    conversationId: string,
    prompt: string,
    options: ChatOptions,
    modelType: string,
    refFileIds: readonly string[],
    signal: AbortSignal,
    onDelta: (event: CompletionDelta) => void,
  ): Promise<void> {
    await this.requireSignedIn()
    await this.runRequest(() => this.adapter.completeWithModelType(
      conversationId,
      null,
      prompt,
      options,
      modelType,
      refFileIds,
      signal,
      onDelta,
    ), signal)
  }

  public async openLogin(): Promise<void> {
    this.authHeaders = {}
    this.authRevision += 1
    this.updateAuthStatus({ state: 'checking' })
    const loginWindow = this.ensureLoginWindow(false)
    try {
      await loginWindow.loadURL(DEEPSEEK_SIGN_IN_URL)
      if (loginWindow.isDestroyed()) return
      if (!isDeepSeekSignInNavigation(loginWindow.webContents.getURL())) {
        await this.validateAuth()
      }
      if (this.authStatus.state !== 'signed-in' && !loginWindow.isDestroyed()) {
        loginWindow.show()
        loginWindow.focus()
      }
    } catch (error) {
      this.updateAuthStatus({ state: 'signed-out', message: errorMessage(error) })
      throw error
    }
  }

  public async logout(): Promise<void> {
    for (const generation of this.activeByRequest.values()) generation.controller.abort()
    this.authHeaders = {}
    this.authRevision += 1
    this.updateAuthStatus({ state: 'signed-out' })
    this.accountConcurrency.cancelAll(new DOMException('DeepSeek logout cancelled queued requests', 'AbortError'))
    const uploads = [...this.attachmentUploads.values()]
    for (const upload of uploads) upload.controller.abort()
    await Promise.all(uploads.map(upload => upload.finished))
    this.retries.clear()
    this.latestRetryByConversation.clear()
    await this.browserSession.clearStorageData()
    await this.browserSession.clearCache()
    this.loginWindow?.destroy()
    this.loginWindow = undefined
    this.setUiState({ mode: 'project' })
  }

  public async listConversations(cursor?: string): Promise<ConversationPage> {
    await this.requireSignedIn()
    return await this.runRequest(() => this.adapter.listConversations(cursor))
  }

  public async getConversation(conversationId: string): Promise<ConversationDetail> {
    await this.requireSignedIn()
    const fetched = await this.runRequest(() => this.adapter.getConversation(conversationId))
    return fetched.detail
  }

  public async createConversation(): Promise<ConversationSummary> {
    await this.requireSignedIn()
    const created = await this.runRequest(() => this.adapter.createConversation())
    this.options.publish({ type: 'conversations-changed' })
    return created
  }

  public async setMessageFeedback(request: SetMessageFeedbackRequest): Promise<void> {
    await this.requireSignedIn()
    await this.runRequest(() => this.adapter.setMessageFeedback(
      request.conversationId,
      wireMessageId(request.messageId),
      request.feedbackType,
      request.feedbackTag,
      request.description,
    ))
  }

  public async getAttachmentPreview(fileId: string): Promise<AttachmentPreviewData> {
    await this.requireSignedIn()
    return await this.runRequest(() => this.adapter.getAttachmentPreview(fileId))
  }

  public async uploadAttachment(request: UploadAttachmentRequest): Promise<UploadedAttachment> {
    if (this.attachmentUploads.has(request.uploadId)) throw new Error('上传任务已存在')
    const controller = new AbortController()
    let finishUpload: () => void = () => {}
    const finished = new Promise<void>(resolve => { finishUpload = resolve })
    const upload = { controller, finished }
    this.attachmentUploads.set(request.uploadId, upload)
    try {
      await this.requireSignedIn()
      controller.signal.throwIfAborted()
      return await this.runRequest(() => this.adapter.uploadAttachment(request, controller.signal), controller.signal)
    } finally {
      if (this.attachmentUploads.get(request.uploadId) === upload) {
        this.attachmentUploads.delete(request.uploadId)
      }
      finishUpload()
    }
  }

  public async cancelAttachmentUpload(uploadId: string): Promise<void> {
    const upload = this.attachmentUploads.get(uploadId)
    if (upload === undefined) return
    upload.controller.abort()
    await upload.finished
  }

  public async renameConversation(conversationId: string, title: string): Promise<number> {
    await this.requireSignedIn()
    await this.runRequest(() => this.adapter.renameConversation(conversationId, title))
    const updatedAt = Date.now()
    this.options.publish({ type: 'conversation-renamed', conversationId, title, updatedAt })
    return updatedAt
  }

  public async deleteConversation(conversationId: string): Promise<void> {
    await this.requireSignedIn()
    const activeRequest = this.activeByConversation.get(conversationId)
    if (activeRequest !== undefined) await this.stopGeneration(activeRequest)
    await this.runRequest(() => this.adapter.deleteConversation(conversationId))
    const retryRequestId = this.latestRetryByConversation.get(conversationId)
    if (retryRequestId !== undefined) this.retries.delete(retryRequestId)
    this.latestRetryByConversation.delete(conversationId)
    if (this.uiState.conversationId === conversationId) this.setUiState({ mode: this.uiState.mode })
    this.options.publish({ type: 'conversations-changed' })
  }

  public async sendMessage(request: SendMessageRequest): Promise<SendMessageReceipt> {
    await this.requireSignedIn()
    let conversationId: string
    let parentMessageId: WireMessageId | null
    if (request.conversationId === undefined) {
      conversationId = (await this.runRequest(() => this.adapter.createConversation())).id
      parentMessageId = null
      this.options.publish({ type: 'conversations-changed' })
    } else {
      conversationId = request.conversationId
      const fetched = await this.runRequest(() => this.adapter.getConversation(conversationId))
      if (request.parentMessageId === undefined) {
        parentMessageId = fetched.lastMessageId
      } else {
        const selectedParent = (fetched.detail.messageTree ?? fetched.detail.messages)
          .find(message => message.id === request.parentMessageId)
        if (selectedParent === undefined) throw new Error('所选对话分支已发生变化，请刷新后重试')
        parentMessageId = wireMessageId(selectedParent.id)
      }
    }
    return this.startGeneration({
      kind: 'completion',
      conversationId,
      parentMessageId,
      prompt: request.prompt,
      options: { ...request.options },
      mode: request.mode,
      refFileIds: [...request.refFileIds],
    })
  }

  public async editMessage(request: EditMessageRequest): Promise<SendMessageReceipt> {
    await this.requireSignedIn()
    const fetched = await this.runRequest(() => this.adapter.getConversation(request.conversationId))
    const messages = fetched.detail.messageTree ?? fetched.detail.messages
    const messageIndex = messages.findIndex(message => message.id === request.messageId)
    const edited = messages[messageIndex]
    if (edited?.role !== 'user') throw new Error('只能编辑用户消息')
    const previous = edited.parentId === undefined
      ? messages[messageIndex - 1]
      : edited.parentId === null
        ? undefined
        : messages.find(message => message.id === edited.parentId)
    return this.startGeneration({
      kind: 'edit',
      conversationId: request.conversationId,
      parentMessageId: previous === undefined ? null : wireMessageId(previous.id),
      messageId: wireMessageId(edited.id),
      prompt: request.prompt,
      options: { ...request.options },
      ...(request.refFileIds === undefined ? {} : { refFileIds: [...request.refFileIds] }),
    })
  }

  public async regenerateMessage(request: RegenerateMessageRequest): Promise<SendMessageReceipt> {
    await this.requireSignedIn()
    const fetched = await this.runRequest(() => this.adapter.getConversation(request.conversationId))
    const messages = fetched.detail.messageTree ?? fetched.detail.messages
    const messageIndex = messages.findIndex(message => message.id === request.messageId)
    const regenerated = messages[messageIndex]
    if (regenerated?.role !== 'assistant') throw new Error('只能重新生成助手消息')
    let userIndex = messageIndex - 1
    while (userIndex >= 0 && messages[userIndex]?.role !== 'user') userIndex -= 1
    const user = regenerated.parentId === undefined
      ? messages[userIndex]
      : regenerated.parentId === null
        ? undefined
        : messages.find(message => message.id === regenerated.parentId)
    if (user?.role !== 'user') throw new Error('找不到对应的用户消息')
    const previous = user.parentId === undefined
      ? messages[userIndex - 1]
      : user.parentId === null
        ? undefined
        : messages.find(message => message.id === user.parentId)
    return this.startGeneration({
      kind: 'regenerate',
      conversationId: request.conversationId,
      parentMessageId: previous === undefined ? null : wireMessageId(previous.id),
      messageId: wireMessageId(regenerated.id),
      prompt: user.content,
      options: { ...request.options },
    })
  }

  private startGeneration(retry: RetryRecord): SendMessageReceipt {
    const conversationId = retry.conversationId
    if (this.activeByConversation.has(conversationId)) {
      throw new Error('这个对话正在生成回复')
    }

    const requestId = randomUUID()
    const userMessageId = randomUUID()
    const assistantMessageId = randomUUID()
    const receipt = { requestId, conversationId, userMessageId, assistantMessageId }
    const previousRetryId = this.latestRetryByConversation.get(conversationId)
    if (previousRetryId !== undefined) this.retries.delete(previousRetryId)
    this.retries.set(requestId, retry)
    this.latestRetryByConversation.set(conversationId, requestId)
    const controller = new AbortController()
    const generation: ActiveGeneration = {
      controller,
      finished: Promise.resolve(),
      snapshot: {
        ...receipt,
        content: '',
        parentMessageId: retry.parentMessageId,
        prompt: retry.prompt,
        sequence: 0,
      },
      terminal: false,
    }
    this.activeByRequest.set(requestId, generation)
    this.activeByConversation.set(conversationId, requestId)
    generation.finished = new Promise(resolve => {
      setImmediate(() => {
        void this.runGeneration(requestId, retry, assistantMessageId, controller.signal).then(resolve)
      })
    })
    return receipt
  }

  public async stopGeneration(requestId: string): Promise<void> {
    const generation = this.activeByRequest.get(requestId)
    if (generation === undefined) return
    generation.controller.abort()
    await generation.finished
  }

  public async retryMessage(requestId: string): Promise<SendMessageReceipt> {
    await this.requireSignedIn()
    const retry = this.retries.get(requestId)
    if (retry === undefined
      || this.latestRetryByConversation.get(retry.conversationId) !== requestId) {
      throw new Error('没有可重试的消息')
    }
    return this.startGeneration({
      ...retry,
      options: { ...retry.options },
    })
  }

  public getUiState(): DesktopChatUiState {
    return { ...this.uiState }
  }

  public getRuntimeState(): DesktopChatRuntimeState {
    return {
      activeGenerations: [...this.activeByRequest.values()]
        .filter(generation => !generation.terminal)
        .map(generation => ({
        ...generation.snapshot,
        ...(generation.snapshot.sources === undefined
          ? {}
          : { sources: generation.snapshot.sources.map(source => ({ ...source })) }),
        })),
    }
  }

  public setUiState(state: DesktopChatUiState): void {
    this.uiState = { ...state }
    const temporary = `${this.options.statePath}.tmp`
    writeFileSync(temporary, `${JSON.stringify(this.uiState)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, this.options.statePath)
  }

  public dispose(): void {
    for (const generation of this.activeByRequest.values()) generation.controller.abort()
    for (const upload of this.attachmentUploads.values()) upload.controller.abort()
    this.accountConcurrency.stop()
    this.loginWindow?.destroy()
    this.loginWindow = undefined
  }

  private ensureLoginWindow(show: boolean): BrowserWindow {
    if (this.loginWindow !== undefined && !this.loginWindow.isDestroyed()) {
      if (show) {
        this.loginWindow.show()
        this.loginWindow.focus()
      }
      return this.loginWindow
    }

    const loginWindow = new BrowserWindow({
      width: 520,
      height: 760,
      minWidth: 420,
      minHeight: 620,
      show,
      parent: this.options.getMainWindow(),
      title: '登录 DeepSeek',
      backgroundColor: '#ffffff',
      webPreferences: {
        partition: CHAT_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    loginWindow.removeMenu()
    loginWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    loginWindow.webContents.on('will-navigate', (event, target) => {
      if (!isDeepSeekNavigation(target)) event.preventDefault()
    })
    loginWindow.webContents.on('did-finish-load', () => {
      if (isRequestBlockedPage(loginWindow.webContents.getTitle())) {
        this.updateAuthStatus({
          state: 'signed-out',
          message: 'DeepSeek 登录页请求被限制，请稍后再试',
        })
        return
      }
      if (!isDeepSeekSignInNavigation(loginWindow.webContents.getURL())) {
        setTimeout(() => { void this.validateAuth() }, 500)
      }
    })
    loginWindow.on('closed', () => {
      if (this.loginWindow !== loginWindow) return
      this.loginWindow = undefined
      if (this.authStatus.state === 'checking') {
        this.updateAuthStatus({ state: 'signed-out', message: '登录窗口已关闭' })
      }
    })
    this.loginWindow = loginWindow
    return loginWindow
  }

  private installRequestCapture(): void {
    this.browserSession.webRequest.onBeforeSendHeaders(
      { urls: [`${DEEPSEEK_API_BASE}/*`] },
      (details, callback) => {
        let authorizationChanged = false
        for (const [name, value] of Object.entries(details.requestHeaders)) {
          const normalized = name.toLowerCase()
          if (!AUTH_HEADER_NAMES.has(normalized) || value === undefined) continue
          if (this.authHeaders[normalized] === value) continue
          this.authHeaders[normalized] = value
          if (normalized === 'authorization') authorizationChanged = true
        }
        callback({ requestHeaders: details.requestHeaders })
        if (authorizationChanged && this.authStatus.state !== 'signed-in') {
          this.authRevision += 1
          queueMicrotask(() => { void this.validateAuth() })
        }
      },
    )
  }

  private async bootstrapAuth(): Promise<void> {
    const loginWindow = this.ensureLoginWindow(false)
    try {
      await loginWindow.loadURL(DEEPSEEK_SIGN_IN_URL)
      if (loginWindow.isDestroyed()) return
      if (isDeepSeekSignInNavigation(loginWindow.webContents.getURL())) {
        if (this.authStatus.state === 'checking') {
          this.updateAuthStatus({ state: 'signed-out' })
        }
        return
      }
      await this.validateAuth()
      if (this.authStatus.state === 'checking') {
        this.updateAuthStatus({ state: 'signed-out' })
      }
    } catch {
      if (!loginWindow.isDestroyed() && this.authStatus.state === 'checking') {
        this.updateAuthStatus({ state: 'signed-out', message: '暂时无法连接 DeepSeek' })
      }
    }
  }

  private async validateAuth(): Promise<void> {
    if (this.validation !== undefined) {
      await this.validation
      if (this.authStatus.state === 'checking') await this.validateAuth()
      return
    }
    const revision = this.authRevision
    const validation = (async () => {
      try {
        await this.withAccountPermit(() => this.adapter.validateAuth())
        if (revision !== this.authRevision) return
        this.updateAuthStatus({ state: 'signed-in' })
        const loginWindow = this.loginWindow
        if (loginWindow !== undefined
          && !loginWindow.isDestroyed()
          && !isDeepSeekSignInNavigation(loginWindow.webContents.getURL())) {
          loginWindow.hide()
        }
      } catch (error) {
        if (revision !== this.authRevision) return
        if (error instanceof DeepSeekProtocolError) {
          this.updateAuthStatus({ state: 'incompatible', message: error.message })
        } else if (error instanceof DeepSeekAuthError
          || (error instanceof DeepSeekRequestError && (error.status === 401 || error.status === 403))) {
          this.updateAuthStatus({ state: 'signed-out' })
        } else {
          this.updateAuthStatus({ state: 'signed-out', message: '暂时无法连接 DeepSeek' })
        }
      }
    })()
    this.validation = validation
    await validation.finally(() => {
      if (this.validation === validation) this.validation = undefined
      if (revision !== this.authRevision && this.authHeaders.authorization !== undefined) {
        queueMicrotask(() => { void this.validateAuth() })
      }
    })
  }

  private async requireSignedIn(): Promise<void> {
    if (this.authStatus.state === 'checking') await this.validateAuth()
    if (this.authStatus.state === 'incompatible') throw new Error(this.authStatus.message)
    if (this.authStatus.state !== 'signed-in') throw new DeepSeekAuthError('请先登录 DeepSeek')
  }

  private async runRequest<T>(request: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    try {
      return await this.withAccountPermit(request, signal)
    } catch (error) {
      if (error instanceof DeepSeekAuthError) this.updateAuthStatus({ state: 'signed-out' })
      throw error
    }
  }

  private async withAccountPermit<T>(request: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const lease = await this.accountConcurrency.acquire(CURRENT_ACCOUNT_KEY, signal)
    try {
      return await request()
    } finally {
      lease.release()
    }
  }

  private async runGeneration(
    requestId: string,
    retry: RetryRecord,
    messageId: string,
    signal: AbortSignal,
  ): Promise<void> {
    let done = false
    const emit = (payload: ChatStreamEventPayload): void => {
      const generation = this.activeByRequest.get(requestId)
      if (generation === undefined) return
      generation.snapshot.sequence += 1
      const event: ChatStreamEvent = { ...payload, sequence: generation.snapshot.sequence }
      this.options.publish({ type: 'stream', event })
    }
    const onDelta = (delta: CompletionDelta): void => {
      if (delta.type === 'content') {
        const snapshot = this.activeByRequest.get(requestId)?.snapshot
        if (snapshot !== undefined) snapshot.content += delta.delta
        emit({
          type: 'content-delta', requestId, conversationId: retry.conversationId,
          messageId, delta: delta.delta,
        })
      } else if (delta.type === 'reasoning') {
        const snapshot = this.activeByRequest.get(requestId)?.snapshot
        if (snapshot !== undefined) snapshot.reasoning = `${snapshot.reasoning ?? ''}${delta.delta}`
        emit({
          type: 'reasoning-delta', requestId, conversationId: retry.conversationId,
          messageId, delta: delta.delta,
        })
      } else if (delta.type === 'reasoning-duration') {
        const snapshot = this.activeByRequest.get(requestId)?.snapshot
        if (snapshot !== undefined) snapshot.reasoningDurationSeconds = delta.seconds
        emit({
          type: 'reasoning-duration', requestId, conversationId: retry.conversationId,
          messageId, seconds: delta.seconds,
        })
      } else if (delta.type === 'sources') {
        const snapshot = this.activeByRequest.get(requestId)?.snapshot
        if (snapshot !== undefined) snapshot.sources = delta.sources.map(source => ({ ...source }))
        emit({
          type: 'sources', requestId, conversationId: retry.conversationId,
          messageId, sources: delta.sources,
        })
      } else if (!done) {
        done = true
        const generation = this.activeByRequest.get(requestId)
        if (generation !== undefined) generation.terminal = true
        this.clearRetry(requestId, retry.conversationId)
        emit({ type: 'done', requestId, conversationId: retry.conversationId, messageId })
      }
    }

    try {
      if (retry.kind === 'completion') {
        await this.runRequest(() => this.adapter.complete(
          retry.conversationId,
          retry.parentMessageId,
          retry.prompt,
          retry.options,
          retry.mode,
          retry.refFileIds,
          signal,
          onDelta,
        ), signal)
      } else if (retry.kind === 'edit') {
        await this.runRequest(() => this.adapter.editMessage(
          retry.conversationId,
          retry.messageId,
          retry.prompt,
          retry.options,
          retry.refFileIds,
          signal,
          onDelta,
        ), signal)
      } else {
        await this.runRequest(() => this.adapter.regenerateMessage(
          retry.conversationId,
          retry.messageId,
          retry.options,
          signal,
          onDelta,
        ), signal)
      }
      if (!done) throw new DeepSeekStreamError('DeepSeek 回复流缺少结束标记，请重试')
      this.options.publish({ type: 'conversations-changed' })
    } catch (error) {
      const generation = this.activeByRequest.get(requestId)
      if (generation !== undefined) generation.terminal = true
      if (signal.aborted) {
        emit({ type: 'stopped', requestId, conversationId: retry.conversationId, messageId })
      } else {
        const failure = this.generationFailure(error)
        if (!failure.retryable) this.clearRetry(requestId, retry.conversationId)
        emit({
          type: 'error', requestId, conversationId: retry.conversationId, messageId,
          ...failure,
        })
      }
    } finally {
      this.activeByRequest.delete(requestId)
      if (this.activeByConversation.get(retry.conversationId) === requestId) {
        this.activeByConversation.delete(retry.conversationId)
      }
    }
  }

  private generationFailure(error: unknown): Pick<Extract<ChatStreamEvent, { type: 'error' }>, 'code' | 'message' | 'retryable'> {
    if (error instanceof DeepSeekAuthError) {
      this.updateAuthStatus({ state: 'signed-out' })
      return { code: 'auth', message: error.message, retryable: false }
    }
    if (error instanceof DeepSeekRateLimitError) {
      return { code: 'rate-limit', message: error.message, retryable: true }
    }
    if (error instanceof AccountConcurrencyQueueFullError) {
      return { code: 'rate-limit', message: '当前账号请求过多，请稍后重试', retryable: true }
    }
    if (error instanceof DeepSeekProtocolError) {
      return { code: 'incompatible', message: error.message, retryable: false }
    }
    if (error instanceof DeepSeekStreamError) {
      return { code: 'network', message: error.message, retryable: true }
    }
    if (error instanceof DeepSeekRequestError) {
      return { code: 'request', message: error.message, retryable: error.status >= 500 }
    }
    return { code: 'network', message: '网络连接中断，请重试', retryable: true }
  }

  private clearRetry(requestId: string, conversationId: string): void {
    this.retries.delete(requestId)
    if (this.latestRetryByConversation.get(conversationId) === requestId) {
      this.latestRetryByConversation.delete(conversationId)
    }
  }

  private updateAuthStatus(status: AuthStatus): void {
    if (JSON.stringify(status) === JSON.stringify(this.authStatus)) return
    this.authStatus = status
    for (const listener of this.authListeners) listener({ ...status })
    this.options.publish({ type: 'auth-changed', status: { ...status } })
  }

  private loadUiState(): DesktopChatUiState {
    try {
      return parseUiState(JSON.parse(readFileSync(this.options.statePath, 'utf8')))
    } catch {
      return defaultUiState()
    }
  }
}

export type DeepSeekChatServiceApi = Pick<DeepSeekChatService,
  | 'getAuthStatus'
  | 'openLogin'
  | 'logout'
  | 'listConversations'
  | 'getConversation'
  | 'createConversation'
  | 'setMessageFeedback'
  | 'getAttachmentPreview'
  | 'uploadAttachment'
  | 'cancelAttachmentUpload'
  | 'sendMessage'
  | 'editMessage'
  | 'regenerateMessage'
  | 'stopGeneration'
  | 'retryMessage'
  | 'renameConversation'
  | 'deleteConversation'
  | 'getRuntimeState'
  | 'getUiState'
  | 'setUiState'
>
