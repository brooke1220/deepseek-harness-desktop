export const DEEPSEEK_CHAT_IPC = {
  authStatus: 'deepseek-chat:auth-status',
  openLogin: 'deepseek-chat:open-login',
  logout: 'deepseek-chat:logout',
  listConversations: 'deepseek-chat:list-conversations',
  getConversation: 'deepseek-chat:get-conversation',
  createConversation: 'deepseek-chat:create-conversation',
  sendMessage: 'deepseek-chat:send-message',
  editMessage: 'deepseek-chat:edit-message',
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

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  reasoning?: string | undefined
  reasoningDurationSeconds?: number | undefined
  sources?: ChatSource[] | undefined
  status?: 'complete' | 'streaming' | 'stopped' | 'error' | undefined
  error?: string | undefined
}

export interface ConversationDetail {
  id: string
  title: string
  messages: ChatMessage[]
}

export interface ChatOptions {
  thinkingEnabled: boolean
  searchEnabled: boolean
}

export type ConversationMode = 'quick' | 'expert' | 'vision'

export interface ConversationPage {
  items: ConversationSummary[]
  nextCursor?: string | undefined
}

export interface SendMessageRequest {
  conversationId?: string | undefined
  prompt: string
  options: ChatOptions
}

export interface EditMessageRequest {
  conversationId: string
  messageId: string
  prompt: string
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
  sendMessage: (request: SendMessageRequest) => Promise<SendMessageReceipt>
  editMessage: (request: EditMessageRequest) => Promise<SendMessageReceipt>
  stopGeneration: (requestId: string) => Promise<void>
  retryMessage: (requestId: string) => Promise<SendMessageReceipt>
  renameConversation: (conversationId: string, title: string) => Promise<number>
  deleteConversation: (conversationId: string) => Promise<void>
  getRuntimeState: () => Promise<DesktopChatRuntimeState>
  getUiState: () => Promise<DesktopChatUiState>
  setUiState: (state: DesktopChatUiState) => Promise<void>
  onEvent: (listener: (event: DesktopChatEvent) => void) => () => void
}
