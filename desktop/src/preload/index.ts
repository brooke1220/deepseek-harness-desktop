import { contextBridge, ipcRenderer } from 'electron'
import type {
  AttachmentPreviewData,
  AuthStatus,
  ConversationDetail,
  ConversationPage,
  ConversationSummary,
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
} from '../shared/deepseek-chat'
import { DEEPSEEK_CHAT_IPC } from '../shared/deepseek-chat'
import type { OpenAIGatewayBridge, OpenAIGatewayStatus } from '../shared/openai-gateway'
import { OPENAI_GATEWAY_IPC } from '../shared/openai-gateway'

interface HarnessStatus {
  state: 'starting' | 'ready' | 'stopped' | 'error'
  url?: string
  harnessDir: string
  homeDir: string
  workspaceDir: string
  error?: string
}

const chat: DeepSeekChatBridge = {
  getAuthStatus: (): Promise<AuthStatus> => ipcRenderer.invoke(DEEPSEEK_CHAT_IPC.authStatus),
  openLogin: (): Promise<void> => ipcRenderer.invoke(DEEPSEEK_CHAT_IPC.openLogin),
  logout: (): Promise<void> => ipcRenderer.invoke(DEEPSEEK_CHAT_IPC.logout),
  listConversations: (cursor?: string): Promise<ConversationPage> => (
    ipcRenderer.invoke(DEEPSEEK_CHAT_IPC.listConversations, cursor)
  ),
  getConversation: (conversationId: string): Promise<ConversationDetail> => (
    ipcRenderer.invoke(DEEPSEEK_CHAT_IPC.getConversation, conversationId)
  ),
  createConversation: (): Promise<ConversationSummary> => (
    ipcRenderer.invoke(DEEPSEEK_CHAT_IPC.createConversation)
  ),
  setMessageFeedback: (request: SetMessageFeedbackRequest): Promise<void> => (
    ipcRenderer.invoke(DEEPSEEK_CHAT_IPC.setMessageFeedback, request)
  ),
  getAttachmentPreview: (fileId: string): Promise<AttachmentPreviewData> => (
    ipcRenderer.invoke(DEEPSEEK_CHAT_IPC.getAttachmentPreview, fileId)
  ),
  uploadAttachment: (request: UploadAttachmentRequest): Promise<UploadedAttachment> => (
    ipcRenderer.invoke(DEEPSEEK_CHAT_IPC.uploadAttachment, request)
  ),
  cancelAttachmentUpload: (uploadId: string): Promise<void> => (
    ipcRenderer.invoke(DEEPSEEK_CHAT_IPC.cancelAttachmentUpload, uploadId)
  ),
  sendMessage: (request: SendMessageRequest): Promise<SendMessageReceipt> => (
    ipcRenderer.invoke(DEEPSEEK_CHAT_IPC.sendMessage, request)
  ),
  editMessage: (request: EditMessageRequest): Promise<SendMessageReceipt> => (
    ipcRenderer.invoke(DEEPSEEK_CHAT_IPC.editMessage, request)
  ),
  regenerateMessage: (request: RegenerateMessageRequest): Promise<SendMessageReceipt> => (
    ipcRenderer.invoke(DEEPSEEK_CHAT_IPC.regenerateMessage, request)
  ),
  stopGeneration: (requestId: string): Promise<void> => (
    ipcRenderer.invoke(DEEPSEEK_CHAT_IPC.stopGeneration, requestId)
  ),
  retryMessage: (requestId: string): Promise<SendMessageReceipt> => (
    ipcRenderer.invoke(DEEPSEEK_CHAT_IPC.retryMessage, requestId)
  ),
  renameConversation: (conversationId: string, title: string): Promise<number> => (
    ipcRenderer.invoke(DEEPSEEK_CHAT_IPC.renameConversation, conversationId, title)
  ),
  deleteConversation: (conversationId: string): Promise<void> => (
    ipcRenderer.invoke(DEEPSEEK_CHAT_IPC.deleteConversation, conversationId)
  ),
  getRuntimeState: (): Promise<DesktopChatRuntimeState> => (
    ipcRenderer.invoke(DEEPSEEK_CHAT_IPC.getRuntimeState)
  ),
  getUiState: (): Promise<DesktopChatUiState> => ipcRenderer.invoke(DEEPSEEK_CHAT_IPC.getUiState),
  setUiState: (state: DesktopChatUiState): Promise<void> => (
    ipcRenderer.invoke(DEEPSEEK_CHAT_IPC.setUiState, state)
  ),
  onEvent: (listener: (event: DesktopChatEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: DesktopChatEvent): void => listener(payload)
    ipcRenderer.on(DEEPSEEK_CHAT_IPC.event, handler)
    return () => ipcRenderer.removeListener(DEEPSEEK_CHAT_IPC.event, handler)
  },
}

const gateway: OpenAIGatewayBridge = {
  getStatus: (): Promise<OpenAIGatewayStatus> => ipcRenderer.invoke(OPENAI_GATEWAY_IPC.getStatus),
  setEnabled: (enabled: boolean): Promise<OpenAIGatewayStatus> => (
    ipcRenderer.invoke(OPENAI_GATEWAY_IPC.setEnabled, enabled)
  ),
  setPort: (port: number): Promise<OpenAIGatewayStatus> => (
    ipcRenderer.invoke(OPENAI_GATEWAY_IPC.setPort, port)
  ),
  regenerateKey: (): Promise<OpenAIGatewayStatus> => (
    ipcRenderer.invoke(OPENAI_GATEWAY_IPC.regenerateKey)
  ),
  copyBaseUrl: (): Promise<void> => ipcRenderer.invoke(OPENAI_GATEWAY_IPC.copyBaseUrl),
  copyApiKey: (): Promise<void> => ipcRenderer.invoke(OPENAI_GATEWAY_IPC.copyApiKey),
  openSettings: (): Promise<void> => ipcRenderer.invoke(OPENAI_GATEWAY_IPC.openSettings),
  onStatus: (listener: (status: OpenAIGatewayStatus) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, status: OpenAIGatewayStatus): void => listener(status)
    ipcRenderer.on(OPENAI_GATEWAY_IPC.event, handler)
    return () => ipcRenderer.removeListener(OPENAI_GATEWAY_IPC.event, handler)
  },
}

contextBridge.exposeInMainWorld('desktop', {
  getHarnessStatus: (): Promise<HarnessStatus | undefined> => ipcRenderer.invoke('harness:status'),
  onHarnessStatus: (listener: (status: HarnessStatus) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, status: HarnessStatus): void => listener(status)
    ipcRenderer.on('harness:status', handler)
    return () => ipcRenderer.removeListener('harness:status', handler)
  },
  chat,
  gateway,
})
