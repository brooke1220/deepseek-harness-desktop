import type {
  ChatOptions,
  ConversationMode,
  DesktopChatUiState,
  EditMessageRequest,
  RegenerateMessageRequest,
  SendMessageRequest,
  SetMessageFeedbackRequest,
  UploadAttachmentRequest,
} from '../../shared/deepseek-chat'

const ID_PATTERN = /^[A-Za-z0-9_-]{1,160}$/
const MAX_CURSOR_LENGTH = 512
const MAX_PROMPT_LENGTH = 100_000
const MAX_TITLE_LENGTH = 200
const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024
const MAX_ATTACHMENT_NAME_LENGTH = 255
const MAX_ATTACHMENT_COUNT = 50
const MAX_FEEDBACK_DESCRIPTION_LENGTH = 2_000
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/
const MIME_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i
const FEEDBACK_TAG_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/

export function assertHarnessOrigin(senderUrl: string, harnessUrl: string | undefined): void {
  if (harnessUrl === undefined) throw new Error('Harness 尚未就绪')
  try {
    if (new URL(senderUrl).origin !== new URL(harnessUrl).origin) throw new Error()
  } catch {
    throw new Error('拒绝来自非 Harness 页面调用')
  }
}

export function validateId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) throw new Error(`${label} 无效`)
  return value
}

export function validateCursor(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_CURSOR_LENGTH
    || CONTROL_CHARACTERS.test(value)) {
    throw new Error('分页游标无效')
  }
  return value
}

export function validateTitle(value: unknown): string {
  if (typeof value !== 'string') throw new Error('标题无效')
  const normalized = value.trim()
  if (normalized === '' || normalized.length > MAX_TITLE_LENGTH) throw new Error('标题长度无效')
  return normalized
}

export function validateOptions(value: unknown): ChatOptions {
  if (value === null || typeof value !== 'object') throw new Error('聊天选项无效')
  const candidate = value as Record<string, unknown>
  if (typeof candidate.thinkingEnabled !== 'boolean' || typeof candidate.searchEnabled !== 'boolean') {
    throw new Error('聊天选项无效')
  }
  return {
    thinkingEnabled: candidate.thinkingEnabled,
    searchEnabled: candidate.searchEnabled,
  }
}

export function validateConversationMode(value: unknown): ConversationMode {
  if (value !== 'quick' && value !== 'expert' && value !== 'vision') {
    throw new Error('对话模式无效')
  }
  return value
}

function validateRefFileIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_ATTACHMENT_COUNT) throw new Error('附件列表无效')
  return value.map(fileId => validateId(fileId, '文件 ID'))
}

export function validateUploadAttachmentRequest(value: unknown): UploadAttachmentRequest {
  if (value === null || typeof value !== 'object') throw new Error('文件上传请求无效')
  const candidate = value as Record<string, unknown>
  const uploadId = validateId(candidate.uploadId, '上传 ID')
  if (typeof candidate.name !== 'string') throw new Error('文件名无效')
  const name = candidate.name.trim()
  if (name === ''
    || name.length > MAX_ATTACHMENT_NAME_LENGTH
    || CONTROL_CHARACTERS.test(name)
    || /[\\/]/.test(name)) {
    throw new Error('文件名无效')
  }
  const rawMimeType = candidate.mimeType
  if (typeof rawMimeType !== 'string' || rawMimeType.length > 120 || CONTROL_CHARACTERS.test(rawMimeType)) {
    throw new Error('文件类型无效')
  }
  const mimeType = rawMimeType === '' ? 'application/octet-stream' : rawMimeType.toLowerCase()
  if (!MIME_TYPE_PATTERN.test(mimeType)) throw new Error('文件类型无效')
  const rawBytes = candidate.bytes
  let bytes: ArrayBuffer
  if (rawBytes instanceof ArrayBuffer) {
    bytes = rawBytes
  } else if (ArrayBuffer.isView(rawBytes) && rawBytes.buffer instanceof ArrayBuffer) {
    bytes = rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength)
  } else {
    throw new Error('文件内容无效')
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new Error('单个文件大小必须在 100 MB 以内')
  }
  return { uploadId, name, mimeType, bytes, mode: validateConversationMode(candidate.mode) }
}

export function validateSendRequest(value: unknown): SendMessageRequest {
  if (value === null || typeof value !== 'object') throw new Error('消息请求无效')
  const candidate = value as Record<string, unknown>
  if (typeof candidate.prompt !== 'string') throw new Error('消息内容无效')
  const prompt = candidate.prompt.trim()
  if (prompt === '' || prompt.length > MAX_PROMPT_LENGTH) throw new Error('消息长度无效')
  return {
    ...(candidate.conversationId === undefined
      ? {}
      : { conversationId: validateId(candidate.conversationId, '对话 ID') }),
    ...(candidate.parentMessageId === undefined
      ? {}
      : { parentMessageId: validateId(candidate.parentMessageId, '父消息 ID') }),
    prompt,
    options: validateOptions(candidate.options),
    mode: validateConversationMode(candidate.mode),
    refFileIds: validateRefFileIds(candidate.refFileIds),
  }
}

export function validateEditMessageRequest(value: unknown): EditMessageRequest {
  if (value === null || typeof value !== 'object') throw new Error('编辑请求无效')
  const candidate = value as Record<string, unknown>
  if (typeof candidate.prompt !== 'string') throw new Error('消息内容无效')
  const prompt = candidate.prompt.trim()
  if (prompt === '' || prompt.length > MAX_PROMPT_LENGTH) throw new Error('消息长度无效')
  return {
    conversationId: validateId(candidate.conversationId, '对话 ID'),
    messageId: validateId(candidate.messageId, '消息 ID'),
    prompt,
    options: validateOptions(candidate.options),
    ...(candidate.refFileIds === undefined ? {} : { refFileIds: validateRefFileIds(candidate.refFileIds) }),
  }
}

export function validateRegenerateMessageRequest(value: unknown): RegenerateMessageRequest {
  if (value === null || typeof value !== 'object') throw new Error('重新生成请求无效')
  const candidate = value as Record<string, unknown>
  return {
    conversationId: validateId(candidate.conversationId, '对话 ID'),
    messageId: validateId(candidate.messageId, '消息 ID'),
    options: validateOptions(candidate.options),
  }
}

export function validateSetMessageFeedbackRequest(value: unknown): SetMessageFeedbackRequest {
  if (value === null || typeof value !== 'object') throw new Error('消息反馈请求无效')
  const candidate = value as Record<string, unknown>
  const feedbackType = candidate.feedbackType
  if (feedbackType !== 'GOOD' && feedbackType !== 'BAD' && feedbackType !== null) {
    throw new Error('消息反馈类型无效')
  }
  if (feedbackType !== 'BAD'
    && (candidate.feedbackTag !== undefined || candidate.description !== undefined)) {
    throw new Error('只有不喜欢反馈可以包含原因')
  }
  let feedbackTag: string | undefined
  if (candidate.feedbackTag !== undefined) {
    if (typeof candidate.feedbackTag !== 'string' || !FEEDBACK_TAG_PATTERN.test(candidate.feedbackTag)) {
      throw new Error('消息反馈标签无效')
    }
    feedbackTag = candidate.feedbackTag
  }
  let description: string | undefined
  if (candidate.description !== undefined) {
    if (typeof candidate.description !== 'string') throw new Error('消息反馈描述无效')
    const normalized = candidate.description.trim()
    if (normalized.length > MAX_FEEDBACK_DESCRIPTION_LENGTH) throw new Error('消息反馈描述过长')
    if (normalized !== '') description = normalized
  }
  return {
    conversationId: validateId(candidate.conversationId, '对话 ID'),
    messageId: validateId(candidate.messageId, '消息 ID'),
    feedbackType,
    ...(feedbackTag === undefined ? {} : { feedbackTag }),
    ...(description === undefined ? {} : { description }),
  }
}

export function validateUiState(value: unknown): DesktopChatUiState {
  if (value === null || typeof value !== 'object') throw new Error('界面状态无效')
  const candidate = value as Record<string, unknown>
  if (candidate.mode !== 'project' && candidate.mode !== 'chat') throw new Error('界面模式无效')
  return {
    mode: candidate.mode,
    ...(candidate.conversationId === undefined
      ? {}
      : { conversationId: validateId(candidate.conversationId, '对话 ID') }),
  }
}
