import {
  projectChatMessages,
  type ActiveChatGeneration,
  type AuthStatus,
  type ChatAttachment,
  type ChatMessage,
  type ChatOptions,
  type ChatStreamEvent,
  type ConversationDetail,
  type ConversationMode,
  type ConversationSummary,
  type DeepSeekChatBridge,
  type DesktopChatEvent,
  type MessageFeedback,
  type SendMessageReceipt,
  type UploadedAttachment,
} from '../../../../src/shared/deepseek-chat'
import type { OpenAIGatewayBridge } from '../../../../src/shared/openai-gateway'

declare global {
  interface Window {
    desktop: {
      chat: DeepSeekChatBridge
      gateway: OpenAIGatewayBridge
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
  attachments: DraftAttachment[]
  draft: string
  options: ChatOptions
  activeRequestId?: string | undefined
  failedRequestId?: string | undefined
  sendPending: boolean
}

export interface DraftAttachment extends ChatAttachment {
  status: 'uploading' | 'ready' | 'error'
  error?: string | undefined
}

interface FailedRequest {
  requestId: string
  messageId: string
}

interface LoadedAttachmentPreview {
  url: string
  mimeType: string
}

const EMPTY_SNAPSHOT: ChatControllerSnapshot = {
  auth: { state: 'checking' },
  conversations: [],
  listPhase: 'pending',
  mode: 'project',
  conversationPhase: 'idle',
  conversationMode: 'quick',
  attachments: [],
  draft: '',
  options: { thinkingEnabled: false, searchEnabled: true },
  sendPending: false,
}

export function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  return error.message.replace(/^Error invoking remote method '[^']+': Error: /, '')
}

const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024
const MAX_DRAFT_ATTACHMENT_BYTES = 500 * 1024 * 1024
const MAX_ATTACHMENT_COUNT = 50

function isImageFile(file: File): boolean {
  return file.type.startsWith('image/') || /\.(?:avif|bmp|gif|jpe?g|png|webp)$/i.test(file.name)
}

function attachmentMimeType(file: File): string {
  if (file.type !== '') return file.type
  const extension = file.name.toLowerCase().split('.').at(-1)
  if (extension === 'png') return 'image/png'
  if (extension === 'jpg' || extension === 'jpeg') return 'image/jpeg'
  if (extension === 'avif') return 'image/avif'
  if (extension === 'bmp') return 'image/bmp'
  if (extension === 'gif') return 'image/gif'
  if (extension === 'webp') return 'image/webp'
  if (extension === 'pdf') return 'application/pdf'
  if (extension === 'txt' || extension === 'md') return 'text/plain'
  return 'application/octet-stream'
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

function updateMessageFeedback(
  detail: ConversationDetail,
  messageId: string,
  feedbackType: MessageFeedback | null,
): ConversationDetail {
  const update = (messages: ChatMessage[]): ChatMessage[] => messages.map(message => {
    if (message.id !== messageId) return message
    const { feedback: _feedback, ...withoutFeedback } = message
    return feedbackType === null ? withoutFeedback : { ...withoutFeedback, feedback: feedbackType }
  })
  return {
    ...detail,
    messages: update(detail.messages),
    ...(detail.messageTree === undefined ? {} : { messageTree: update(detail.messageTree) }),
  }
}

export class DesktopChatController {
  private snapshot: ChatControllerSnapshot = EMPTY_SNAPSHOT
  private readonly listeners = new Set<() => void>()
  private readonly details = new Map<string, ConversationDetail>()
  private readonly drafts = new Map<string, string>()
  private readonly draftAttachments = new Map<string, DraftAttachment[]>()
  private readonly attachmentFiles = new Map<string, File>()
  private readonly retainedAttachmentPreviewUrls = new Set<string>()
  private readonly attachmentPreviewLoads = new Map<string, Promise<LoadedAttachmentPreview | undefined>>()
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
  private readonly pendingFeedback = new Set<string>()
  private readonly branchSelections = new Map<string, Map<string | null, string>>()
  private readonly branchRefreshRequests = new Set<string>()
  private uploadQueue: Promise<void> = Promise.resolve()
  private disposed = false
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
    this.disposed = true
    this.eventDisposer?.()
    this.eventDisposer = undefined
    if (this.frameRequest !== 0) cancelAnimationFrame(this.frameRequest)
    this.frameRequest = 0
    this.cancelUploadingAttachments()
    this.revokeAllAttachmentPreviews()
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
      conversationMode: cached?.mode ?? 'quick',
      attachments: this.draftAttachments.get(key) ?? [],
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
    } else if (conversationId !== undefined && cached !== undefined) {
      this.hydrateConversationPreviews(conversationId)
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

  public async addAttachments(files: readonly File[]): Promise<void> {
    if (files.length === 0 || this.snapshot.auth.state !== 'signed-in') return
    if (this.snapshot.sendPending || this.snapshot.activeRequestId !== undefined) return
    if (this.snapshot.conversationMode === 'expert') return
    const invalidFile = files.find(file => file.size === 0 || file.size > MAX_ATTACHMENT_BYTES)
    if (invalidFile !== undefined) {
      this.patch({ conversationError: `${invalidFile.name || '文件'} 大小必须在 100 MB 以内` })
      return
    }
    const current = this.snapshot.attachments
    if (current.length + files.length > MAX_ATTACHMENT_COUNT) {
      this.patch({ conversationError: '每次最多上传 50 个文件' })
      return
    }
    const totalBytes = [...current, ...files]
      .reduce((total, attachment) => total + attachment.size, 0)
    if (totalBytes > MAX_DRAFT_ATTACHMENT_BYTES) {
      this.patch({ conversationError: '单次对话的附件总大小不能超过 500 MB' })
      return
    }
    const mode = this.snapshot.conversationMode
    this.patch({ conversationError: undefined })

    const key = this.activeKey()
    const pending = files.map(file => {
      const id = crypto.randomUUID()
      const isImage = isImageFile(file)
      const previewUrl = typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(file)
        : undefined
      const attachment: DraftAttachment = {
        id,
        name: file.name.trim() === '' ? `粘贴的图片-${Date.now()}.png` : file.name,
        mimeType: attachmentMimeType(file),
        size: file.size,
        kind: isImage ? 'image' : 'file',
        status: 'uploading',
        ...(previewUrl === undefined ? {} : { previewUrl }),
      }
      this.attachmentFiles.set(id, file)
      return { id, file, attachment }
    })
    this.updateAttachments(items => [...items, ...pending.map(item => item.attachment)], key)
    await Promise.all(pending.map(item => this.enqueueAttachmentUpload(item.id, item.file, mode)))
  }

  public async uploadEditAttachments(
    files: readonly File[],
    existingAttachments: readonly ChatAttachment[],
    onProgress: (attachments: readonly DraftAttachment[]) => void = () => {},
  ): Promise<DraftAttachment[]> {
    if (files.length === 0) return []
    if (this.snapshot.auth.state !== 'signed-in') throw new Error('请先登录 DeepSeek')
    if (this.snapshot.conversationMode === 'expert') throw new Error('专家模式暂不支持文件上传')
    const invalidFile = files.find(file => file.size === 0 || file.size > MAX_ATTACHMENT_BYTES)
    if (invalidFile !== undefined) {
      throw new Error(`${invalidFile.name || '文件'} 大小必须在 100 MB 以内`)
    }
    if (existingAttachments.length + files.length > MAX_ATTACHMENT_COUNT) {
      throw new Error('每次最多上传 50 个文件')
    }
    const totalBytes = [...existingAttachments, ...files]
      .reduce((total, attachment) => total + attachment.size, 0)
    if (totalBytes > MAX_DRAFT_ATTACHMENT_BYTES) {
      throw new Error('单次对话的附件总大小不能超过 500 MB')
    }

    const mode = this.snapshot.conversationMode
    const uploadedAttachments: DraftAttachment[] = files.map((file, index) => {
      const name = file.name.trim() === '' ? `粘贴的图片-${Date.now() + index}.png` : file.name
      const mimeType = attachmentMimeType(file)
      const previewUrl = typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : undefined
      return {
        id: crypto.randomUUID(),
        name,
        mimeType,
        size: file.size,
        kind: isImageFile(file) ? 'image' : 'file',
        status: 'uploading',
        ...(previewUrl === undefined ? {} : { previewUrl }),
      }
    })
    onProgress([...uploadedAttachments])
    for (const [index, file] of files.entries()) {
      const pending = uploadedAttachments[index]
      if (pending === undefined) continue
      try {
        const queued = this.uploadQueue.then(async () => {
          const uploaded = await this.bridge.uploadAttachment({
            uploadId: pending.id,
            name: pending.name,
            mimeType: pending.mimeType,
            bytes: await file.arrayBuffer(),
            mode,
          })
          return {
            ...pending,
            fileId: uploaded.fileId,
            name: uploaded.name,
            mimeType: uploaded.mimeType,
            size: uploaded.size,
            kind: uploaded.kind,
            status: 'ready' as const,
            error: undefined,
          } satisfies DraftAttachment
        })
        this.uploadQueue = queued.then(() => {}, () => {})
        uploadedAttachments[index] = await queued
      } catch (error) {
        uploadedAttachments[index] = {
          ...pending,
          status: 'error',
          error: errorMessage(error),
        }
      }
      onProgress([...uploadedAttachments])
    }
    return uploadedAttachments
  }

  public retainAttachmentPreviews(attachments: readonly ChatAttachment[]): void {
    for (const attachment of attachments) {
      if (attachment.previewUrl?.startsWith('blob:') === true) {
        this.retainedAttachmentPreviewUrls.add(attachment.previewUrl)
      }
    }
  }

  public cancelEditAttachmentUpload(uploadId: string): void {
    void this.bridge.cancelAttachmentUpload(uploadId).catch(() => {})
  }

  public releaseAttachmentPreviews(attachments: readonly ChatAttachment[]): void {
    for (const attachment of attachments) {
      if (attachment.previewUrl?.startsWith('blob:') !== true) continue
      URL.revokeObjectURL(attachment.previewUrl)
      this.retainedAttachmentPreviewUrls.delete(attachment.previewUrl)
    }
  }

  public removeAttachment(id: string): void {
    const existing = this.snapshot.attachments.find(attachment => attachment.id === id)
    if (existing?.status === 'uploading') {
      void this.bridge.cancelAttachmentUpload(id).catch(() => {})
    }
    if (existing?.previewUrl !== undefined) URL.revokeObjectURL(existing.previewUrl)
    this.attachmentFiles.delete(id)
    this.updateAttachments(items => items.filter(attachment => attachment.id !== id))
  }

  public async retryAttachment(id: string): Promise<void> {
    const file = this.attachmentFiles.get(id)
    const attachment = this.snapshot.attachments.find(candidate => candidate.id === id)
    if (file === undefined || attachment?.status !== 'error') return
    this.updateAttachments(items => items.map(candidate => candidate.id === id
      ? { ...candidate, status: 'uploading', error: undefined }
      : candidate))
    this.patch({ conversationError: undefined })
    await this.uploadAttachment(id, file, this.snapshot.conversationMode)
  }

  public selectMessageBranch(messageId: string, direction: -1 | 1): void {
    const conversationId = this.snapshot.activeConversationId
    if (conversationId === undefined || this.snapshot.activeRequestId !== undefined) return
    const detail = this.details.get(conversationId)
    const messageTree = detail?.messageTree
    const message = messageTree?.find(candidate => candidate.id === messageId)
    if (detail === undefined || messageTree === undefined || message?.parentId === undefined) return
    const siblings = messageTree.filter(candidate => candidate.parentId === message.parentId)
    const currentIndex = siblings.findIndex(candidate => candidate.id === messageId)
    const selected = siblings[currentIndex + direction]
    if (selected === undefined) return
    const selections = this.branchSelections.get(conversationId) ?? new Map<string | null, string>()
    selections.set(message.parentId, selected.id)
    this.branchSelections.set(conversationId, selections)
    const projected = this.projectDetail(detail)
    this.details.set(conversationId, projected)
    if (this.snapshot.activeConversationId === conversationId) {
      this.patch({ conversation: projected })
    }
  }

  public setConversationMode(conversationMode: ConversationMode): void {
    if ((this.snapshot.conversation?.messages.length ?? 0) > 0
      || this.snapshot.activeRequestId !== undefined
      || this.snapshot.sendPending
      || this.snapshot.attachments.length > 0) return
    this.patch({
      conversationMode,
      conversationError: undefined,
      options: {
        ...this.snapshot.options,
        searchEnabled: conversationMode === 'quick',
      },
    })
  }

  public async send(): Promise<void> {
    const prompt = this.snapshot.draft.trim()
    if (prompt === '' || this.snapshot.auth.state !== 'signed-in') return
    if (this.snapshot.attachments.some(attachment => attachment.status !== 'ready')) {
      this.patch({ conversationError: '请等待文件上传完成，或移除上传失败的文件' })
      return
    }
    const currentId = this.snapshot.activeConversationId
    const key = currentId ?? 'draft'
    if (this.pendingSends.has(key)) return
    if (currentId !== undefined && this.requests.has(currentId)) return
    const sourceDetail = currentId === undefined ? this.snapshot.conversation : this.details.get(currentId)
    const selectedParentId = sourceDetail?.messageTree === undefined
      ? undefined
      : sourceDetail.messages.at(-1)?.id
    const selectionRevision = this.selectionRevision
    const accountRevision = this.accountRevision
    const attachments = [...this.snapshot.attachments]
    const sentAttachments: ChatAttachment[] = attachments.map(attachment => ({
      id: attachment.id,
      ...(attachment.fileId === undefined ? {} : { fileId: attachment.fileId }),
      name: attachment.name,
      mimeType: attachment.mimeType,
      size: attachment.size,
      kind: attachment.kind,
      ...(attachment.previewUrl === undefined ? {} : { previewUrl: attachment.previewUrl }),
    }))
    const conversationMode = this.snapshot.conversationMode
    this.pendingSends.add(key)
    this.patch({ conversationError: undefined, sendPending: true })
    try {
      const receipt = await this.bridge.sendMessage({
        ...(currentId === undefined ? {} : { conversationId: currentId }),
        ...(selectedParentId === undefined ? {} : { parentMessageId: selectedParentId }),
        prompt,
        options: { ...this.snapshot.options },
        mode: conversationMode,
        refFileIds: attachments.flatMap(attachment => attachment.fileId === undefined ? [] : [attachment.fileId]),
      })
      if (accountRevision !== this.accountRevision) return
      this.clearAttachments(key, true)
      this.adoptReceipt(
        receipt,
        prompt,
        currentId,
        sourceDetail,
        selectionRevision,
        conversationMode,
        sentAttachments,
      )
    } catch (error) {
      if (accountRevision === this.accountRevision && this.isSelected(currentId, selectionRevision)) {
        this.patch({ conversationError: errorMessage(error) })
      }
    } finally {
      this.pendingSends.delete(key)
      if (this.activeKey() === key) this.patch({ sendPending: false })
    }
  }

  public async editMessage(
    messageId: string,
    prompt: string,
    attachments?: readonly ChatAttachment[],
  ): Promise<void> {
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
      const remoteMessages = remote.messageTree ?? remote.messages
      const sameId = remoteMessages.find(message => message.id === edited.id && message.role === 'user')
      const indexed = remote.messages[messageIndex]
      const sameIndex = indexed?.role === 'user' && indexed.content === edited.content
        ? indexed
        : undefined
      const sameContent = remoteMessages.findLast(message => (
        message.role === 'user' && message.content === edited.content
      ))
      const remoteMessage = sameId ?? sameIndex ?? sameContent
      if (remoteMessage === undefined) throw new Error('找不到要编辑的消息，请刷新对话后重试')
      const originalAttachments = edited.attachments ?? []
      const submittedAttachments = attachments ?? originalAttachments
      const persistedAttachments = attachments?.map(attachment => ({
        id: attachment.id,
        ...(attachment.fileId === undefined ? {} : { fileId: attachment.fileId }),
        name: attachment.name,
        mimeType: attachment.mimeType,
        size: attachment.size,
        kind: attachment.kind,
        ...(attachment.previewUrl === undefined ? {} : { previewUrl: attachment.previewUrl }),
      } satisfies ChatAttachment))
      const attachmentsChanged = attachments !== undefined && (
        submittedAttachments.length !== originalAttachments.length
        || submittedAttachments.some((attachment, index) => attachment.id !== originalAttachments[index]?.id)
      )
      const receipt = await editMessage({
        conversationId,
        messageId: remoteMessage.id,
        prompt: normalized,
        options: { ...this.snapshot.options },
        ...(attachmentsChanged ? {
          refFileIds: submittedAttachments
            .flatMap(attachment => attachment.fileId === undefined ? [] : [attachment.fileId]),
        } : {}),
      })
      if (accountRevision !== this.accountRevision) return
      this.branchSelections.get(conversationId)?.delete(edited.parentId ?? null)
      this.adoptEditedReceipt(
        receipt,
        normalized,
        messageId,
        source,
        selectionRevision,
        persistedAttachments,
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
    const conversationId = this.snapshot.activeConversationId
    if (conversationId === undefined
      || this.snapshot.auth.state !== 'signed-in'
      || this.requests.has(conversationId)
      || this.pendingSends.has(conversationId)) return
    const source = this.details.get(conversationId)
    const assistantIndex = source?.messages.findIndex(message => message.id === messageId) ?? -1
    const regenerated = source?.messages[assistantIndex]
    if (source === undefined || regenerated?.role !== 'assistant') return

    const accountRevision = this.accountRevision
    const selectionRevision = this.selectionRevision
    this.pendingSends.add(conversationId)
    this.patch({ conversationError: undefined, sendPending: true })
    try {
      const regenerateMessage = this.bridge.regenerateMessage
      if (typeof regenerateMessage !== 'function') {
        throw new Error('应用组件已更新，请完全退出并重新打开 DeepSeek Harness 后重试')
      }
      const remote = await this.bridge.getConversation(conversationId)
      if (accountRevision !== this.accountRevision) return
      const remoteMessages = remote.messageTree ?? remote.messages
      const sameId = remoteMessages.find(message => (
        message.id === regenerated.id && message.role === 'assistant'
      ))
      const indexed = remote.messages[assistantIndex]
      const sameIndex = indexed?.role === 'assistant' && indexed.content === regenerated.content
        ? indexed
        : undefined
      const sameContent = remoteMessages.findLast(message => (
        message.role === 'assistant' && message.content === regenerated.content
      ))
      const remoteMessage = sameId ?? sameIndex ?? sameContent
      if (remoteMessage === undefined) throw new Error('找不到要重新生成的消息，请刷新对话后重试')
      const receipt = await regenerateMessage({
        conversationId,
        messageId: remoteMessage.id,
        options: { ...this.snapshot.options },
      })
      if (accountRevision !== this.accountRevision) return
      this.branchSelections.get(conversationId)?.delete(regenerated.parentId ?? null)
      this.adoptRegeneratedReceipt(receipt, messageId, source, selectionRevision)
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

  public async setMessageFeedback(
    messageId: string,
    feedbackType: MessageFeedback | null,
    feedbackTag?: string,
    description?: string,
  ): Promise<void> {
    const conversationId = this.snapshot.activeConversationId
    if (conversationId === undefined || this.snapshot.auth.state !== 'signed-in') return
    const source = this.details.get(conversationId)
    const assistantIndex = source?.messages.findIndex(message => message.id === messageId) ?? -1
    const assistant = source?.messages[assistantIndex]
    if (source === undefined || assistant?.role !== 'assistant') return
    const pendingKey = `${conversationId}\u0000${messageId}`
    if (this.pendingFeedback.has(pendingKey)) return

    const accountRevision = this.accountRevision
    this.pendingFeedback.add(pendingKey)
    this.patch({ conversationError: undefined })
    try {
      const setMessageFeedback = this.bridge.setMessageFeedback
      if (typeof setMessageFeedback !== 'function') {
        throw new Error('应用组件已更新，请完全退出并重新打开 DeepSeek Harness 后重试')
      }
      const remote = await this.bridge.getConversation(conversationId)
      if (accountRevision !== this.accountRevision) return
      const remoteMessages = remote.messageTree ?? remote.messages
      const sameId = remoteMessages.find(message => (
        message.id === assistant.id && message.role === 'assistant'
      ))
      const indexed = remote.messages[assistantIndex]
      const sameIndex = indexed?.role === 'assistant' && indexed.content === assistant.content
        ? indexed
        : undefined
      const sameContent = remoteMessages.findLast(message => (
        message.role === 'assistant' && message.content === assistant.content
      ))
      const remoteMessage = sameId ?? sameIndex ?? sameContent
      if (remoteMessage === undefined) throw new Error('找不到要反馈的消息，请刷新对话后重试')
      await setMessageFeedback({
        conversationId,
        messageId: remoteMessage.id,
        feedbackType,
        ...(feedbackType === 'BAD' && feedbackTag !== undefined ? { feedbackTag } : {}),
        ...(feedbackType === 'BAD' && description !== undefined ? { description } : {}),
      })
      if (accountRevision !== this.accountRevision) return
      const latest = this.details.get(conversationId)
      if (latest === undefined) return
      this.details.set(conversationId, updateMessageFeedback(latest, messageId, feedbackType))
      this.syncActiveDetail(conversationId)
    } catch (error) {
      if (accountRevision === this.accountRevision && this.snapshot.activeConversationId === conversationId) {
        this.patch({ conversationError: errorMessage(error) })
      }
      throw error
    } finally {
      this.pendingFeedback.delete(pendingKey)
    }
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
      if (this.branchRefreshRequests.delete(failed.requestId)) {
        this.branchRefreshRequests.add(receipt.requestId)
      }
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
    this.clearAttachments(conversationId)
    this.requests.delete(conversationId)
    this.failed.delete(conversationId)
    this.recoveredGenerations.delete(conversationId)
    this.pendingSends.delete(conversationId)
    this.branchSelections.delete(conversationId)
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

  private projectDetail(detail: ConversationDetail): ConversationDetail {
    if (detail.messageTree === undefined) return detail
    const selections = this.branchSelections.get(detail.id)
    return {
      ...detail,
      messages: projectChatMessages(
        detail.messageTree,
        new Set(selections?.values() ?? []),
      ),
    }
  }

  private hydrateConversationPreviews(conversationId: string): void {
    const detail = this.details.get(conversationId)
    if (detail === undefined) return
    const messages = detail.messageTree ?? detail.messages
    const fileIds = new Set(messages.flatMap(message => (
      message.attachments ?? []
    )).flatMap(attachment => (
      attachment.fileId === undefined
        ? []
        : [attachment.fileId]
    )))
    for (const fileId of fileIds) {
      void this.loadAttachmentPreview(fileId).then(preview => {
        if (preview === undefined) return
        const current = this.details.get(conversationId)
        if (current === undefined) return
        const updateMessages = (items: ChatMessage[]): ChatMessage[] => items.map(message => {
          if (!message.attachments?.some(attachment => attachment.fileId === fileId)) return message
          return {
            ...message,
            attachments: message.attachments.map(attachment => attachment.fileId === fileId
              ? {
                  ...attachment,
                  mimeType: preview.mimeType,
                  kind: preview.mimeType.startsWith('image/') ? 'image' : attachment.kind,
                  previewUrl: preview.url,
                }
              : attachment),
          }
        })
        const updated: ConversationDetail = {
          ...current,
          messages: updateMessages(current.messages),
          ...(current.messageTree === undefined ? {} : { messageTree: updateMessages(current.messageTree) }),
        }
        this.details.set(conversationId, updated)
        this.syncActiveDetail(conversationId)
      })
    }
  }

  private loadAttachmentPreview(fileId: string): Promise<LoadedAttachmentPreview | undefined> {
    const existing = this.attachmentPreviewLoads.get(fileId)
    if (existing !== undefined) return existing
    const getAttachmentPreview = this.bridge.getAttachmentPreview
    if (typeof getAttachmentPreview !== 'function') return Promise.resolve(undefined)
    const accountRevision = this.accountRevision
    const load = getAttachmentPreview(fileId)
      .then(preview => {
        if (this.disposed || accountRevision !== this.accountRevision) return undefined
        const url = URL.createObjectURL(new Blob([preview.bytes], { type: preview.mimeType }))
        this.retainedAttachmentPreviewUrls.add(url)
        return { url, mimeType: preview.mimeType }
      })
      .catch(() => {
        this.attachmentPreviewLoads.delete(fileId)
        return undefined
      })
    this.attachmentPreviewLoads.set(fileId, load)
    return load
  }

  private async loadConversation(conversationId: string): Promise<void> {
    const generation = (this.conversationLoads.get(conversationId) ?? 0) + 1
    this.conversationLoads.set(conversationId, generation)
    const recovery = this.recoveredGenerations.get(conversationId)
    try {
      const detail = await this.bridge.getConversation(conversationId)
      if (generation !== this.conversationLoads.get(conversationId)) return
      const request = this.requests.get(conversationId)
      if (recovery !== undefined && request?.requestId === recovery.requestId) {
        this.details.set(conversationId, this.mergeRecoveredGeneration(
          detail,
          recovery,
          this.details.get(conversationId),
        ))
      } else if (request === undefined) {
        this.recoveredGenerations.delete(conversationId)
        this.details.set(conversationId, this.projectDetail(detail))
      } else {
        return
      }
      this.hydrateConversationPreviews(conversationId)
      if (this.snapshot.activeConversationId === conversationId) {
        this.patch({
          conversation: this.details.get(conversationId),
          conversationPhase: 'ready',
          conversationError: undefined,
          conversationMode: detail.mode ?? 'quick',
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
    mode: ConversationMode,
    attachments: ChatAttachment[],
  ): void {
    const latestSource = sourceConversationId === undefined
      ? sourceDetail
      : this.details.get(sourceConversationId) ?? sourceDetail
    const base: ConversationDetail = latestSource ?? {
      id: receipt.conversationId,
      title: '新对话',
      mode,
      messages: [],
    }
    const messages = [
      ...base.messages,
      {
        id: receipt.userMessageId,
        role: 'user' as const,
        content: prompt,
        ...(attachments.length === 0 ? {} : { attachments }),
        status: 'complete' as const,
      },
      { id: receipt.assistantMessageId, role: 'assistant' as const, content: '', status: 'streaming' as const },
    ]
    const detail = {
      ...base,
      id: receipt.conversationId,
      mode: base.mode ?? mode,
      messages,
      messageTree: undefined,
    }
    if (base.messageTree !== undefined) this.branchRefreshRequests.add(receipt.requestId)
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
        conversationMode: mode,
        attachments: [],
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
    attachments?: readonly ChatAttachment[],
  ): void {
    const latest = this.details.get(receipt.conversationId) ?? sourceDetail
    const messageIndex = latest.messages.findIndex(message => message.id === editedMessageId)
    if (messageIndex < 0) throw new Error('要编辑的消息已发生变化，请重试')
    const detail: ConversationDetail = {
      ...latest,
      messageTree: undefined,
      messages: [
        ...latest.messages.slice(0, messageIndex),
        {
          id: receipt.userMessageId,
          role: 'user',
          content: prompt,
          ...((attachments ?? latest.messages[messageIndex]?.attachments) === undefined
            ? {}
            : { attachments: [...(attachments ?? latest.messages[messageIndex]?.attachments ?? [])] }),
          status: 'complete',
        },
        { id: receipt.assistantMessageId, role: 'assistant', content: '', status: 'streaming' },
      ],
    }
    this.branchRefreshRequests.add(receipt.requestId)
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

  private adoptRegeneratedReceipt(
    receipt: SendMessageReceipt,
    regeneratedMessageId: string,
    sourceDetail: ConversationDetail,
    selectionRevision: number,
  ): void {
    const latest = this.details.get(receipt.conversationId) ?? sourceDetail
    const messageIndex = latest.messages.findIndex(message => message.id === regeneratedMessageId)
    if (messageIndex < 0) throw new Error('要重新生成的消息已发生变化，请重试')
    const detail: ConversationDetail = {
      ...latest,
      messageTree: undefined,
      messages: [
        ...latest.messages.slice(0, messageIndex),
        { id: receipt.assistantMessageId, role: 'assistant', content: '', status: 'streaming' },
      ],
    }
    this.branchRefreshRequests.add(receipt.requestId)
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
      const refreshBranches = this.branchRefreshRequests.delete(stream.requestId)
      if (detail !== undefined) {
        this.details.set(conversationId, updateMessage(detail, stream.messageId, message => ({
          ...message,
          status: 'complete',
        })))
      }
      this.requests.delete(conversationId)
      this.failed.delete(conversationId)
      this.syncActiveDetail(conversationId)
      if (refreshBranches) void this.loadConversation(conversationId)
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
        this.branchRefreshRequests.delete(stream.requestId)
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

  private updateAttachments(
    update: (attachments: DraftAttachment[]) => DraftAttachment[],
    key = this.activeKey(),
  ): void {
    const attachments = update(this.draftAttachments.get(key) ?? this.snapshot.attachments)
    this.draftAttachments.set(key, attachments)
    if (this.activeKey() === key) this.patch({ attachments })
  }

  private async uploadAttachment(id: string, file: File, mode: ConversationMode): Promise<void> {
    const accountRevision = this.accountRevision
    try {
      const attachment = [...this.draftAttachments.values()]
        .flat()
        .find(candidate => candidate.id === id)
      if (attachment === undefined || this.disposed) return
      const bytes = await file.arrayBuffer()
      const stillPending = [...this.draftAttachments.values()]
        .flat()
        .some(candidate => candidate.id === id && candidate.status === 'uploading')
      if (!stillPending || this.disposed || accountRevision !== this.accountRevision) return
      const uploaded: UploadedAttachment = await this.bridge.uploadAttachment({
        uploadId: id,
        name: attachment.name,
        mimeType: attachment.mimeType,
        bytes,
        mode,
      })
      if (accountRevision !== this.accountRevision) return
      this.replaceAttachment(id, attachment => ({
        ...attachment,
        fileId: uploaded.fileId,
        mimeType: uploaded.mimeType,
        size: uploaded.size,
        kind: uploaded.kind,
        status: 'ready',
        error: undefined,
      }))
    } catch (error) {
      if (accountRevision !== this.accountRevision) return
      const message = errorMessage(error)
      this.replaceAttachment(id, attachment => ({ ...attachment, status: 'error', error: message }))
      if (message !== '未提取到文字'
        && this.snapshot.attachments.some(attachment => attachment.id === id)) {
        this.patch({ conversationError: message })
      }
    }
  }

  private enqueueAttachmentUpload(id: string, file: File, mode: ConversationMode): Promise<void> {
    const queued = this.uploadQueue.then(async () => {
      await this.uploadAttachment(id, file, mode)
    })
    this.uploadQueue = queued.catch(() => {})
    return queued
  }

  private cancelUploadingAttachments(): void {
    for (const attachments of this.draftAttachments.values()) {
      for (const attachment of attachments) {
        if (attachment.status === 'uploading') {
          void this.bridge.cancelAttachmentUpload(attachment.id).catch(() => {})
        }
      }
    }
  }

  private replaceAttachment(id: string, update: (attachment: DraftAttachment) => DraftAttachment): void {
    for (const [key, attachments] of this.draftAttachments) {
      if (!attachments.some(attachment => attachment.id === id)) continue
      const next = attachments.map(attachment => attachment.id === id ? update(attachment) : attachment)
      this.draftAttachments.set(key, next)
      if (this.activeKey() === key) this.patch({ attachments: next })
      return
    }
  }

  private clearAttachments(key: string, preservePreviews = false): void {
    const attachments = this.draftAttachments.get(key) ?? []
    for (const attachment of attachments) {
      if (attachment.status === 'uploading') {
        void this.bridge.cancelAttachmentUpload(attachment.id).catch(() => {})
      }
      if (attachment.previewUrl !== undefined) {
        if (preservePreviews) {
          this.retainedAttachmentPreviewUrls.add(attachment.previewUrl)
        } else {
          URL.revokeObjectURL(attachment.previewUrl)
        }
      }
      this.attachmentFiles.delete(attachment.id)
    }
    this.draftAttachments.delete(key)
    if (this.activeKey() === key) this.patch({ attachments: [] })
  }

  private revokeAllAttachmentPreviews(): void {
    for (const attachments of this.draftAttachments.values()) {
      for (const attachment of attachments) {
        if (attachment.previewUrl !== undefined) URL.revokeObjectURL(attachment.previewUrl)
      }
    }
    for (const previewUrl of this.retainedAttachmentPreviewUrls) URL.revokeObjectURL(previewUrl)
    this.retainedAttachmentPreviewUrls.clear()
    this.attachmentPreviewLoads.clear()
  }

  private isSelected(conversationId: string | undefined, revision: number): boolean {
    return this.snapshot.mode === 'chat'
      && this.snapshot.activeConversationId === conversationId
      && (conversationId !== undefined || this.selectionRevision === revision)
  }

  private clearAccountState(status: AuthStatus, mode: 'project' | 'chat'): void {
    this.accountRevision += 1
    this.selectionRevision += 1
    this.cancelUploadingAttachments()
    this.conversationLoads.clear()
    this.listLoad += 1
    this.details.clear()
    this.branchSelections.clear()
    this.branchRefreshRequests.clear()
    this.drafts.clear()
    this.revokeAllAttachmentPreviews()
    this.draftAttachments.clear()
    this.attachmentFiles.clear()
    this.requests.clear()
    this.failed.clear()
    this.recoveredGenerations.clear()
    this.pendingSends.clear()
    this.pendingFeedback.clear()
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
      attachments: [],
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
