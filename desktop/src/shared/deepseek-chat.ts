export const DEEPSEEK_CHAT_IPC = {
  authStatus: 'deepseek-chat:auth-status',
  openLogin: 'deepseek-chat:open-login',
  logout: 'deepseek-chat:logout',
  listConversations: 'deepseek-chat:list-conversations',
  getConversation: 'deepseek-chat:get-conversation',
  createConversation: 'deepseek-chat:create-conversation',
  setMessageFeedback: 'deepseek-chat:set-message-feedback',
  getAttachmentPreview: 'deepseek-chat:get-attachment-preview',
  uploadAttachment: 'deepseek-chat:upload-attachment',
  cancelAttachmentUpload: 'deepseek-chat:cancel-attachment-upload',
  sendMessage: 'deepseek-chat:send-message',
  editMessage: 'deepseek-chat:edit-message',
  regenerateMessage: 'deepseek-chat:regenerate-message',
  stopGeneration: 'deepseek-chat:stop-generation',
  retryMessage: 'deepseek-chat:retry-message',
  renameConversation: 'deepseek-chat:rename-conversation',
  deleteConversation: 'deepseek-chat:delete-conversation',
  getRuntimeState: 'deepseek-chat:get-runtime-state',
  getUiState: 'deepseek-chat:get-ui-state',
  setUiState: 'deepseek-chat:set-ui-state',
  event: 'deepseek-chat:event',
} as const

export type AuthStatus =
  | { state: 'checking' }
  | { state: 'signed-out'; message?: string | undefined }
  | { state: 'signed-in' }
  | { state: 'incompatible'; message: string }

export interface ConversationSummary {
  id: string
  title: string
  updatedAt: number
}

export interface ChatSource {
  title: string
  url: string
  snippet?: string | undefined
}

export interface ChatAttachment {
  id: string
  fileId?: string | undefined
  name: string
  mimeType: string
  size: number
  kind: 'file' | 'image'
  previewUrl?: string | undefined
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  parentId?: string | null | undefined
  content: string
  reasoning?: string | undefined
  reasoningDurationSeconds?: number | undefined
  sources?: ChatSource[] | undefined
  attachments?: ChatAttachment[] | undefined
  status?: 'complete' | 'streaming' | 'stopped' | 'error' | undefined
  error?: string | undefined
  branchIndex?: number | undefined
  branchCount?: number | undefined
  feedback?: MessageFeedback | undefined
}

export type MessageFeedback = 'GOOD' | 'BAD'

export interface SetMessageFeedbackRequest {
  conversationId: string
  messageId: string
  feedbackType: MessageFeedback | null
  feedbackTag?: string | undefined
  description?: string | undefined
}

export interface ConversationDetail {
  id: string
  title: string
  mode?: ConversationMode | undefined
  messages: ChatMessage[]
  messageTree?: ChatMessage[] | undefined
}

export interface ChatOptions {
  thinkingEnabled: boolean
  searchEnabled: boolean
}

export type ConversationMode = 'quick' | 'expert' | 'vision'

export interface UploadAttachmentRequest {
  uploadId: string
  name: string
  mimeType: string
  bytes: ArrayBuffer
  mode: ConversationMode
}

export interface UploadedAttachment {
  fileId: string
  name: string
  mimeType: string
  size: number
  kind: 'file' | 'image'
}

export interface AttachmentPreviewData {
  bytes: ArrayBuffer
  mimeType: string
}

export interface ConversationPage {
  items: ConversationSummary[]
  nextCursor?: string | undefined
}

export interface SendMessageRequest {
  conversationId?: string | undefined
  parentMessageId?: string | undefined
  prompt: string
  options: ChatOptions
  mode: ConversationMode
  refFileIds: string[]
}

export function projectChatMessages(
  messageTree: readonly ChatMessage[],
  selectedMessageIds: ReadonlySet<string> = new Set(),
): ChatMessage[] {
  const children = new Map<string | null, ChatMessage[]>()
  for (const message of messageTree) {
    if (message.parentId === undefined) return [...messageTree]
    const siblings = children.get(message.parentId) ?? []
    siblings.push(message)
    children.set(message.parentId, siblings)
  }

  const projected: ChatMessage[] = []
  const visited = new Set<string>()
  let parentId: string | null = null
  while (projected.length < messageTree.length) {
    const siblings = children.get(parentId)
    if (siblings === undefined || siblings.length === 0) break
    const selected = siblings.find(message => selectedMessageIds.has(message.id)) ?? siblings.at(-1)
    if (selected === undefined || visited.has(selected.id)) break
    visited.add(selected.id)
    projected.push({
      ...selected,
      branchIndex: siblings.indexOf(selected) + 1,
      branchCount: siblings.length,
    })
    parentId = selected.id
  }
  return projected
}

export interface EditMessageRequest {
  conversationId: string
  messageId: string
  prompt: string
  options: ChatOptions
  refFileIds?: string[] | undefined
}

export interface RegenerateMessageRequest {
  conversationId: string
  messageId: string
  options: ChatOptions
}

export interface SendMessageReceipt {
  requestId: string
  conversationId: string
  userMessageId: string
  assistantMessageId: string
}

export interface ActiveChatGeneration extends SendMessageReceipt {
  content: string
  parentMessageId: string | number | null
  prompt: string
  reasoning?: string | undefined
  reasoningDurationSeconds?: number | undefined
  sequence: number
  sources?: ChatSource[] | undefined
}

export interface DesktopChatRuntimeState {
  activeGenerations: ActiveChatGeneration[]
}

export interface DesktopChatUiState {
  mode: 'project' | 'chat'
  conversationId?: string | undefined
}

interface ChatStreamIdentity {
  requestId: string
  conversationId: string
  messageId: string
}

export type ChatStreamEventPayload = ChatStreamIdentity & (
  | {
    type: 'content-delta'
    delta: string
  }
  | {
    type: 'reasoning-delta'
    delta: string
  }
  | {
    type: 'reasoning-duration'
    seconds: number
  }
  | {
    type: 'sources'
    sources: ChatSource[]
  }
  | {
    type: 'done'
  }
  | {
    type: 'stopped'
  }
  | {
    type: 'error'
    code: 'auth' | 'rate-limit' | 'network' | 'incompatible' | 'request'
    message: string
    retryable: boolean
  }
)

export type ChatStreamEvent = ChatStreamEventPayload & {
  sequence: number
}

export type DesktopChatEvent =
  | { type: 'auth-changed'; status: AuthStatus }
  | { type: 'conversation-renamed'; conversationId: string; title: string; updatedAt: number }
  | { type: 'conversations-changed' }
  | { type: 'stream'; event: ChatStreamEvent }

export interface DeepSeekChatBridge {
  getAuthStatus: () => Promise<AuthStatus>
  openLogin: () => Promise<void>
  logout: () => Promise<void>
  listConversations: (cursor?: string) => Promise<ConversationPage>
  getConversation: (conversationId: string) => Promise<ConversationDetail>
  createConversation: () => Promise<ConversationSummary>
  setMessageFeedback: (request: SetMessageFeedbackRequest) => Promise<void>
  getAttachmentPreview: (fileId: string) => Promise<AttachmentPreviewData>
  uploadAttachment: (request: UploadAttachmentRequest) => Promise<UploadedAttachment>
  cancelAttachmentUpload: (uploadId: string) => Promise<void>
  sendMessage: (request: SendMessageRequest) => Promise<SendMessageReceipt>
  editMessage: (request: EditMessageRequest) => Promise<SendMessageReceipt>
  regenerateMessage: (request: RegenerateMessageRequest) => Promise<SendMessageReceipt>
  stopGeneration: (requestId: string) => Promise<void>
  retryMessage: (requestId: string) => Promise<SendMessageReceipt>
  renameConversation: (conversationId: string, title: string) => Promise<number>
  deleteConversation: (conversationId: string) => Promise<void>
  getRuntimeState: () => Promise<DesktopChatRuntimeState>
  getUiState: () => Promise<DesktopChatUiState>
  setUiState: (state: DesktopChatUiState) => Promise<void>
  onEvent: (listener: (event: DesktopChatEvent) => void) => () => void
}
