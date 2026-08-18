import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { DEEPSEEK_CHAT_IPC } from '../../shared/deepseek-chat'
import type { DeepSeekChatServiceApi } from './service'
import {
  assertHarnessOrigin,
  validateCursor,
  validateEditMessageRequest,
  validateId,
  validateRegenerateMessageRequest,
  validateSendRequest,
  validateSetMessageFeedbackRequest,
  validateTitle,
  validateUiState,
  validateUploadAttachmentRequest,
} from './ipc-validation'

function assertHarnessSender(event: IpcMainInvokeEvent, harnessUrl: string | undefined): void {
  const senderUrl = event.senderFrame?.url ?? event.sender.getURL()
  assertHarnessOrigin(senderUrl, harnessUrl)
}

export function registerDeepSeekChatIpc(
  service: DeepSeekChatServiceApi,
  getHarnessUrl: () => string | undefined,
): void {
  const handle = <Args extends unknown[], Result>(
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: Args) => Result | Promise<Result>,
  ): void => {
    ipcMain.handle(channel, (event, ...args: Args) => {
      assertHarnessSender(event, getHarnessUrl())
      return listener(event, ...args)
    })
  }

  handle(DEEPSEEK_CHAT_IPC.authStatus, () => service.getAuthStatus())
  handle(DEEPSEEK_CHAT_IPC.openLogin, () => service.openLogin())
  handle(DEEPSEEK_CHAT_IPC.logout, () => service.logout())
  handle(DEEPSEEK_CHAT_IPC.listConversations, (_event, value?: unknown) => (
    service.listConversations(validateCursor(value))
  ))
  handle(DEEPSEEK_CHAT_IPC.getConversation, (_event, value: unknown) => (
    service.getConversation(validateId(value, '对话 ID'))
  ))
  handle(DEEPSEEK_CHAT_IPC.createConversation, () => service.createConversation())
  handle(DEEPSEEK_CHAT_IPC.setMessageFeedback, (_event, value: unknown) => (
    service.setMessageFeedback(validateSetMessageFeedbackRequest(value))
  ))
  handle(DEEPSEEK_CHAT_IPC.getAttachmentPreview, (_event, value: unknown) => (
    service.getAttachmentPreview(validateId(value, '文件 ID'))
  ))
  handle(DEEPSEEK_CHAT_IPC.uploadAttachment, (_event, value: unknown) => (
    service.uploadAttachment(validateUploadAttachmentRequest(value))
  ))
  handle(DEEPSEEK_CHAT_IPC.cancelAttachmentUpload, (_event, value: unknown) => (
    service.cancelAttachmentUpload(validateId(value, '上传 ID'))
  ))
  handle(DEEPSEEK_CHAT_IPC.sendMessage, (_event, value: unknown) => (
    service.sendMessage(validateSendRequest(value))
  ))
  handle(DEEPSEEK_CHAT_IPC.editMessage, (_event, value: unknown) => (
    service.editMessage(validateEditMessageRequest(value))
  ))
  handle(DEEPSEEK_CHAT_IPC.regenerateMessage, (_event, value: unknown) => (
    service.regenerateMessage(validateRegenerateMessageRequest(value))
  ))
  handle(DEEPSEEK_CHAT_IPC.stopGeneration, (_event, value: unknown) => (
    service.stopGeneration(validateId(value, '请求 ID'))
  ))
  handle(DEEPSEEK_CHAT_IPC.retryMessage, (_event, value: unknown) => (
    service.retryMessage(validateId(value, '请求 ID'))
  ))
  handle(DEEPSEEK_CHAT_IPC.renameConversation, (_event, conversationId: unknown, value: unknown) => (
    service.renameConversation(validateId(conversationId, '对话 ID'), validateTitle(value))
  ))
  handle(DEEPSEEK_CHAT_IPC.deleteConversation, (_event, value: unknown) => (
    service.deleteConversation(validateId(value, '对话 ID'))
  ))
  handle(DEEPSEEK_CHAT_IPC.getRuntimeState, () => service.getRuntimeState())
  handle(DEEPSEEK_CHAT_IPC.getUiState, () => service.getUiState())
  handle(DEEPSEEK_CHAT_IPC.setUiState, (_event, value: unknown) => service.setUiState(validateUiState(value)))
}
