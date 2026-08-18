import type {
  AuthStatus,
  ChatOptions,
  ConversationMode,
  UploadAttachmentRequest,
  UploadedAttachment,
} from '../../shared/deepseek-chat'
import type { CompletionDelta } from '../deepseek-chat/protocol'

export interface DiscoveredDeepSeekModel {
  modelType: string
  inputCharacterLimit?: number | undefined
  outputTokenLimit?: number | undefined
  thinking: boolean
  search: boolean
}

export interface OpenAIGatewayUpstream {
  getAuthStatus: () => AuthStatus
  subscribeAuthStatus: (listener: (status: AuthStatus) => void) => () => void
  discoverModels: (signal?: AbortSignal) => Promise<DiscoveredDeepSeekModel[]>
  createConversation: (signal?: AbortSignal) => Promise<string>
  deleteConversation: (conversationId: string, signal?: AbortSignal) => Promise<void>
  uploadAttachment: (
    request: UploadAttachmentRequest,
    signal: AbortSignal,
  ) => Promise<UploadedAttachment>
  complete: (
    conversationId: string,
    prompt: string,
    options: ChatOptions,
    modelType: string,
    refFileIds: readonly string[],
    signal: AbortSignal,
    onDelta: (event: CompletionDelta) => void,
  ) => Promise<void>
}

export interface GatewayModel {
  id: string
  modelType: string
  mode: ConversationMode
  thinkingEnabled: boolean
  searchEnabled: boolean
  vision: boolean
  contextWindow: number
  maxOutputTokens: number
}

export interface GatewayTool {
  name: string
  description?: string | undefined
  parameters: Record<string, unknown>
}

export interface GatewayToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
  argumentsJson: string
}

export interface GatewayAttachmentInput {
  name: string
  mimeType?: string | undefined
  url?: string | undefined
  data?: string | undefined
  image: boolean
}

export interface NormalizedGatewayRequest {
  model: string
  transcript: Array<Record<string, unknown>>
  prompt: string
  tools: GatewayTool[]
  toolChoice: 'auto' | 'none' | 'required' | { name: string }
  parallelToolCalls: boolean
  attachments: GatewayAttachmentInput[]
  structuredSchema?: Record<string, unknown> | undefined
  maxOutputTokens?: number | undefined
  stop: string[]
  store: boolean
  stream: boolean
  background: boolean
  metadata: Record<string, string>
  inputItems: Array<Record<string, unknown>>
  previousResponseId?: string | undefined
}

export interface GatewayExecutionResult {
  text: string
  reasoning: string
  toolCalls: GatewayToolCall[]
  finishReason: 'stop' | 'tool_calls' | 'length'
  inputTokens: number
  outputTokens: number
}

export interface StoredGatewayResponse {
  record: Record<string, unknown>
  events: Array<Record<string, unknown>>
  input: Array<Record<string, unknown>>
}
