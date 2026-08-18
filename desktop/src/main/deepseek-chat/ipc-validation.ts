import type {
  ChatOptions,
  DesktopChatUiState,
  EditMessageRequest,
  SendMessageRequest,
} from '../../shared/deepseek-chat'

const ID_PATTERN = /^[A-Za-z0-9_-]{1,160}$/
const MAX_CURSOR_LENGTH = 512
const MAX_PROMPT_LENGTH = 100_000
const MAX_TITLE_LENGTH = 200
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/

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
    prompt,
    options: validateOptions(candidate.options),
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
