import { randomUUID } from 'node:crypto'
import type { Session } from 'electron'
import {
  projectChatMessages,
  type AttachmentPreviewData,
  type ChatAttachment,
  type ChatMessage,
  type ChatOptions,
  type ChatSource,
  type ConversationDetail,
  type ConversationMode,
  type ConversationPage,
  type ConversationSummary,
  type MessageFeedback,
  type UploadAttachmentRequest,
  type UploadedAttachment,
} from '../../shared/deepseek-chat'

export const DEEPSEEK_CHAT_ORIGIN = 'https://chat.deepseek.com'
export const DEEPSEEK_SIGN_IN_URL = `${DEEPSEEK_CHAT_ORIGIN}/sign_in`
export const DEEPSEEK_API_BASE = `${DEEPSEEK_CHAT_ORIGIN}/api/v0`
const DEEPSEEK_FILE_ORIGIN = 'https://files.deepseeksvc.com'
export const DEEPSEEK_PROTOCOL_REVISION = 'web-v0-2026-08-18.26'

export class DeepSeekAuthError extends Error {}
export class DeepSeekRateLimitError extends Error {}
export class DeepSeekProtocolError extends Error {}
export class DeepSeekStreamError extends Error {}
export class DeepSeekRequestError extends Error {
  public constructor(message: string, public readonly status: number) {
    super(message)
  }
}

interface ApiEnvelope {
  code: number
  msg?: string
  data?: { biz_data?: unknown }
}

export type CompletionDelta =
  | { type: 'content'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'reasoning-duration'; seconds: number }
  | { type: 'sources'; sources: ChatSource[] }
  | { type: 'done' }

export type AuthHeaders = Readonly<Record<string, string>>
export type WireMessageId = string | number

export interface DeepSeekPowChallenge {
  algorithm: 'DeepSeekHashV1'
  challenge: string
  salt: string
  signature: string
  difficulty: number
  expireAt: number
  targetPath: '/api/v0/chat/completion' | '/api/v0/chat/edit_message' | '/api/v0/file/upload_file'
}

export type SolveDeepSeekPow = (
  challenge: DeepSeekPowChallenge,
  signal: AbortSignal,
) => Promise<number>

export interface FetchedConversation {
  detail: ConversationDetail
  lastMessageId: WireMessageId | null
}

export interface DeepSeekWebModelConfig {
  modelType: string
  inputCharacterLimit?: number | undefined
  outputTokenLimit?: number | undefined
  thinking: boolean
  search: boolean
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new DeepSeekProtocolError(`${label} is not an object (${DEEPSEEK_PROTOCOL_REVISION})`)
  }
  return value as Record<string, unknown>
}

function string(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new DeepSeekProtocolError(`${label} is not a string (${DEEPSEEK_PROTOCOL_REVISION})`)
  }
  return value
}

function messageId(value: unknown, label: string): WireMessageId {
  if (typeof value === 'string' && value.trim() !== '') return value
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value
  throw new DeepSeekProtocolError(
    `${label} is not a non-empty string or safe integer (${DEEPSEEK_PROTOCOL_REVISION})`,
  )
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function messageFeedback(value: unknown, index: number): MessageFeedback | undefined {
  if (value === undefined || value === null) return undefined
  if (value === 'GOOD' || value === 'BAD') return value
  throw new DeepSeekProtocolError(
    `message[${index}].feedback_type is unsupported (${DEEPSEEK_PROTOCOL_REVISION})`,
  )
}

async function httpErrorDetail(response: Response): Promise<string | undefined> {
  if (!(response.headers.get('content-type')?.toLowerCase().includes('application/json') ?? false)) {
    return undefined
  }
  try {
    const value: unknown = await response.json()
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
    const message = (value as Record<string, unknown>).msg
    if (typeof message !== 'string') return undefined
    const normalized = message.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
    return normalized === '' ? undefined : normalized.slice(0, 240)
  } catch {
    return undefined
  }
}

function number(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new DeepSeekProtocolError(`${label} is not a number (${DEEPSEEK_PROTOCOL_REVISION})`)
  }
  return value
}

function optionalDurationSeconds(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined
  const seconds = typeof value === 'string' && value.trim() !== ''
    ? Number(value)
    : value
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0
    ? seconds
    : undefined
}

function envelope(value: unknown): ApiEnvelope {
  const candidate = record(value, 'response')
  const code = number(candidate.code, 'response.code')
  if (code !== 0) {
    const message = optionalString(candidate.msg) ?? `DeepSeek request failed (${code})`
    if (code === 401) throw new DeepSeekAuthError(message)
    if (code === 429) throw new DeepSeekRateLimitError(message)
    throw new DeepSeekRequestError(message, code)
  }
  return candidate as unknown as ApiEnvelope
}

function bizData(value: unknown): Record<string, unknown> {
  const parsed = envelope(value)
  const data = record(parsed.data, 'response.data')
  if (data.biz_data === null || typeof data.biz_data !== 'object' || Array.isArray(data.biz_data)) {
    const rawCode = data.biz_code
    const code = typeof rawCode === 'string' || typeof rawCode === 'number'
      ? String(rawCode).replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 80)
      : undefined
    const message = optionalString(data.biz_msg)
      ?.replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .trim()
      .slice(0, 240)
    const detail = [code === undefined ? undefined : `code ${code}`, message]
      .filter(item => item !== undefined && item !== '')
      .join(': ')
    throw new DeepSeekProtocolError(
      `DeepSeek business data is unavailable${detail === '' ? '' : ` (${detail})`} (${DEEPSEEK_PROTOCOL_REVISION})`,
    )
  }
  return data.biz_data as Record<string, unknown>
}

function powChallenge(
  value: unknown,
  expectedTargetPath: DeepSeekPowChallenge['targetPath'],
): DeepSeekPowChallenge {
  const candidate = record(value, 'pow challenge')
  const algorithm = string(candidate.algorithm, 'pow challenge.algorithm')
  if (algorithm !== 'DeepSeekHashV1') {
    throw new DeepSeekProtocolError(
      `unsupported PoW algorithm ${JSON.stringify(algorithm)} (${DEEPSEEK_PROTOCOL_REVISION})`,
    )
  }
  const difficulty = number(candidate.difficulty, 'pow challenge.difficulty')
  const expireAt = number(candidate.expire_at, 'pow challenge.expire_at')
  const targetPath = string(candidate.target_path, 'pow challenge.target_path')
  if (!Number.isSafeInteger(difficulty) || difficulty <= 0) {
    throw new DeepSeekProtocolError(
      `pow challenge.difficulty is invalid (${DEEPSEEK_PROTOCOL_REVISION})`,
    )
  }
  if (!Number.isSafeInteger(expireAt) || expireAt <= 0) {
    throw new DeepSeekProtocolError(
      `pow challenge.expire_at is invalid (${DEEPSEEK_PROTOCOL_REVISION})`,
    )
  }
  if (targetPath !== expectedTargetPath) {
    throw new DeepSeekProtocolError(
      `unsupported PoW target ${JSON.stringify(targetPath)} (${DEEPSEEK_PROTOCOL_REVISION})`,
    )
  }
  return {
    algorithm,
    challenge: string(candidate.challenge, 'pow challenge.challenge'),
    salt: string(candidate.salt, 'pow challenge.salt'),
    signature: string(candidate.signature, 'pow challenge.signature'),
    difficulty,
    expireAt,
    targetPath: expectedTargetPath,
  }
}

function powHeader(challenge: DeepSeekPowChallenge, answer: number): string {
  if (!Number.isSafeInteger(answer) || answer < 0) {
    throw new DeepSeekProtocolError(`PoW answer is invalid (${DEEPSEEK_PROTOCOL_REVISION})`)
  }
  return Buffer.from(JSON.stringify({
    algorithm: challenge.algorithm,
    challenge: challenge.challenge,
    salt: challenge.salt,
    answer,
    signature: challenge.signature,
    target_path: challenge.targetPath,
  }), 'utf8').toString('base64')
}

function modelType(mode: ConversationMode): 'default' | 'expert' | 'vision' {
  return mode === 'quick' ? 'default' : mode
}

function attachmentProcessingStatus(value: unknown): 'ready' | 'empty' | 'failed' | 'pending' {
  const status = optionalString(value)?.toUpperCase()
  if (status === 'SUCCESS'
    || status === 'COMPLETED'
    || status === 'READY'
    || status === 'FINISHED') return 'ready'
  if (status === 'CONTENT_EMPTY') return 'empty'
  if (status === 'FAILED' || status === 'ERROR' || status === 'PARSE_FAILED') return 'failed'
  return 'pending'
}

function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, milliseconds)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function timestamp(value: unknown): number {
  const raw = typeof value === 'number' ? value : Date.parse(String(value))
  if (!Number.isFinite(raw)) return Date.now()
  return raw < 10_000_000_000 ? raw * 1_000 : raw
}

function source(value: unknown): ChatSource {
  const item = record(value, 'search source')
  const url = optionalString(item.url) ?? optionalString(item.link)
  const title = optionalString(item.title) ?? optionalString(item.name)
  if (url === undefined || title === undefined) {
    throw new DeepSeekProtocolError(`search source is missing title or url (${DEEPSEEK_PROTOCOL_REVISION})`)
  }
  return {
    title,
    url,
    ...(optionalString(item.snippet) === undefined ? {} : { snippet: optionalString(item.snippet) }),
  }
}

function attachmentMimeType(name: string, value: unknown, image: boolean): string {
  const explicit = optionalString(value)
  if (explicit !== undefined) return explicit
  const extension = name.toLowerCase().split('.').at(-1)
  if (image) {
    if (extension === 'jpg' || extension === 'jpeg') return 'image/jpeg'
    if (extension === 'gif') return 'image/gif'
    if (extension === 'webp') return 'image/webp'
    return 'image/png'
  }
  if (extension === 'pdf') return 'application/pdf'
  if (extension === 'json') return 'application/json'
  if (extension === 'md') return 'text/markdown'
  if (extension === 'txt' || extension === 'csv') return 'text/plain'
  return 'application/octet-stream'
}

const IMAGE_EXTENSIONS = new Set(['avif', 'bmp', 'gif', 'heic', 'heif', 'jpeg', 'jpg', 'png', 'webp'])
const ATTACHMENT_PREVIEW_KEYS = new Set([
  'content_url', 'download_url', 'file_url', 'image_url', 'object_url', 'preview_url',
  'raw_url', 'signed_path', 'signed_url', 'src', 'thumbnail_url', 'url',
])

function isImageFileName(name: string): boolean {
  return IMAGE_EXTENSIONS.has(name.toLowerCase().split('.').at(-1) ?? '')
}

function normalizedAttachmentPreviewUrl(value: string): string | undefined {
  if (value.startsWith('data:image/')) return value
  try {
    const parsed = new URL(value, DEEPSEEK_CHAT_ORIGIN)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : undefined
  } catch {
    return undefined
  }
}

function deepSeekSignedPathPreviewUrl(value: string, defaultType: 'p' | 'r'): string | undefined {
  try {
    const candidate = value.startsWith('/')
      ? new URL(value.startsWith('/api/') ? value : `/api${value}`, DEEPSEEK_FILE_ORIGIN)
      : new URL(value)
    if (candidate.origin !== DEEPSEEK_FILE_ORIGIN || candidate.pathname !== '/api/file') {
      return undefined
    }
    if (optionalString(candidate.searchParams.get('file_id')) === undefined
      || optionalString(candidate.searchParams.get('state')) === undefined) {
      return undefined
    }
    if (optionalString(candidate.searchParams.get('ty')) === undefined) {
      candidate.searchParams.set('ty', defaultType)
    }
    return candidate.toString()
  } catch {
    return undefined
  }
}

function attachmentPreviewUrl(value: unknown, defaultType: 'p' | 'r', depth = 0): string | undefined {
  if (depth >= 5 || value === null || value === undefined) return undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const candidate = attachmentPreviewUrl(item, defaultType, depth + 1)
      if (candidate !== undefined) return candidate
    }
    return undefined
  }
  if (typeof value !== 'object') return undefined
  const item = value as Record<string, unknown>
  for (const [key, raw] of Object.entries(item)) {
    const normalizedKey = key.toLowerCase()
    if (!ATTACHMENT_PREVIEW_KEYS.has(normalizedKey) || typeof raw !== 'string') continue
    const candidate = normalizedKey === 'signed_path'
      ? deepSeekSignedPathPreviewUrl(raw, defaultType)
      : normalizedAttachmentPreviewUrl(raw)
    if (candidate !== undefined) return candidate
  }
  for (const raw of Object.values(item)) {
    if (typeof raw !== 'object' || raw === null) continue
    const candidate = attachmentPreviewUrl(raw, defaultType, depth + 1)
    if (candidate !== undefined) return candidate
  }
  return undefined
}

function deepSeekImagePreviewUrl(
  item: Readonly<Record<string, unknown>>,
  fileId: string | undefined,
): string | undefined {
  if (fileId === undefined) return undefined
  const state = optionalString(item.state)
    ?? optionalString(item.file_state)
    ?? optionalString(item.preview_state)
  if (state === undefined) return undefined
  const url = new URL('/api/file', DEEPSEEK_FILE_ORIGIN)
  url.searchParams.set('file_id', fileId)
  url.searchParams.set('state', state)
  url.searchParams.set('ty', 'p')
  return url.toString()
}

function chatAttachment(value: unknown, index: number): ChatAttachment | undefined {
  const item = record(value, `message attachment[${index}]`)
  const fileId = optionalString(item.id) ?? optionalString(item.file_id)
  const name = optionalString(item.file_name) ?? optionalString(item.name)
  if (name === undefined) return undefined
  const rawSize = item.file_size ?? item.size
  const size = typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize >= 0 ? rawSize : 0
  const image = item.is_image === true
    || optionalString(item.model_kind)?.toUpperCase() === 'VISION'
    || optionalString(item.mime_type)?.startsWith('image/') === true
    || optionalString(item.content_type)?.startsWith('image/') === true
    || isImageFileName(name)
  const previewUrl = attachmentPreviewUrl(item, image ? 'p' : 'r')
    ?? (image ? deepSeekImagePreviewUrl(item, fileId) : undefined)
  return {
    id: fileId ?? `history-file-${index}-${name}`,
    ...(fileId === undefined ? {} : { fileId }),
    name,
    mimeType: attachmentMimeType(name, item.mime_type ?? item.content_type, image),
    size,
    kind: image ? 'image' : 'file',
    ...(previewUrl === undefined ? {} : { previewUrl }),
  }
}

function structuredText(value: unknown, depth = 0): string | undefined {
  if (typeof value === 'string') return value
  if (depth >= 8 || value === null || value === undefined) return undefined
  if (Array.isArray(value)) {
    const parts = value.flatMap(item => {
      const text = structuredText(item, depth + 1)
      return text === undefined ? [] : [text]
    })
    return parts.length === 0 ? undefined : parts.join('')
  }
  if (typeof value !== 'object') return undefined
  const item = value as Record<string, unknown>
  for (const key of ['text', 'content', 'value'] as const) {
    const text = structuredText(item[key], depth + 1)
    if (text !== undefined) return text
  }
  return undefined
}

function nestedChatAttachments(value: unknown): ChatAttachment[] {
  const attachments: ChatAttachment[] = []
  const keys = new Set([
    'files', 'file', 'ref_files', 'ref_file', 'attachments', 'attachment',
    'reference_files', 'content', 'parts', 'items',
  ])
  const visit = (candidate: unknown, depth: number): void => {
    if (depth >= 8 || candidate === null || candidate === undefined) return
    if (Array.isArray(candidate)) {
      candidate.forEach(item => { visit(item, depth + 1) })
      return
    }
    if (typeof candidate !== 'object') return
    const item = candidate as Record<string, unknown>
    if (optionalString(item.type)?.toUpperCase() === 'FILE'
      && item.content !== null
      && typeof item.content === 'object'
      && !Array.isArray(item.content)) {
      const parsed = chatAttachment({ ...item, ...(item.content as Record<string, unknown>) }, attachments.length)
      if (parsed !== undefined && !attachments.some(existing => existing.id === parsed.id)) {
        attachments.push(parsed)
      }
    }
    const name = optionalString(item.file_name) ?? optionalString(item.name)
    const fileId = optionalString(item.id) ?? optionalString(item.file_id)
    const mimeType = optionalString(item.mime_type) ?? optionalString(item.content_type)
    if (name !== undefined && (fileId !== undefined || mimeType !== undefined || item.is_image === true)) {
      const parsed = chatAttachment(item, attachments.length)
      if (parsed !== undefined && !attachments.some(existing => existing.id === parsed.id)) {
        attachments.push(parsed)
      }
    }
    for (const [key, child] of Object.entries(item)) {
      if (keys.has(key)) visit(child, depth + 1)
    }
  }
  visit(value, 0)
  return attachments
}

interface ParsedMessageFragments {
  content?: string | undefined
  reasoning?: string | undefined
  reasoningDurationSeconds?: number | undefined
  sources?: ChatSource[] | undefined
}

function messageFragments(
  value: unknown,
  index: number,
  role: 'user' | 'assistant',
): ParsedMessageFragments {
  if (value === undefined) return {}
  if (!Array.isArray(value)) {
    throw new DeepSeekProtocolError(
      `message[${index}].fragments is not an array (${DEEPSEEK_PROTOCOL_REVISION})`,
    )
  }
  const content: string[] = []
  const reasoning: string[] = []
  const sources: ChatSource[] = []
  let reasoningDurationSeconds: number | undefined
  value.forEach((candidate, fragmentIndex) => {
    const fragment = record(candidate, `message[${index}].fragments[${fragmentIndex}]`)
    const type = string(
      fragment.type,
      `message[${index}].fragments[${fragmentIndex}].type`,
    )
    if (type === 'TIP' || type === 'FILE') return
    if (type === 'SEARCH' && role === 'assistant') {
      const results = fragment.results ?? fragment.search_results ?? fragment.sources
      if (results !== undefined) {
        if (!Array.isArray(results)) {
          throw new DeepSeekProtocolError(
            `message[${index}].fragments[${fragmentIndex}] search results are not an array (${DEEPSEEK_PROTOCOL_REVISION})`,
          )
        }
        for (const candidate of results) {
          const parsed = source(candidate)
          if (!sources.some(existing => existing.url === parsed.url)) sources.push(parsed)
        }
      }
      if (fragment.result !== undefined) {
        const parsed = source(fragment.result)
        if (!sources.some(existing => existing.url === parsed.url)) sources.push(parsed)
      }
      return
    }
    const text = structuredText(fragment.content) ?? ''
    if (type === 'REQUEST' && role === 'user') {
      content.push(text)
      return
    }
    if ((type === 'RESPONSE' || type === 'TEMPLATE_RESPONSE') && role === 'assistant') {
      content.push(text)
      return
    }
    if (type === 'THINK' && role === 'assistant') {
      reasoning.push(text)
      const duration = optionalDurationSeconds(fragment.elapsed_secs)
      if (duration !== undefined) reasoningDurationSeconds = duration
      return
    }
    throw new DeepSeekProtocolError(
      `message[${index}] has unsupported ${JSON.stringify(type)} fragment (${DEEPSEEK_PROTOCOL_REVISION})`,
    )
  })
  const joinedContent = content.join('')
  const joinedReasoning = reasoning.join('')
  return {
    ...(joinedContent === '' ? {} : { content: joinedContent }),
    ...(joinedReasoning === '' ? {} : { reasoning: joinedReasoning }),
    ...(reasoningDurationSeconds === undefined ? {} : { reasoningDurationSeconds }),
    ...(sources.length === 0 ? {} : { sources }),
  }
}

function message(
  value: unknown,
  index: number,
): { detail: ChatMessage; hasParentId: boolean; wireId: WireMessageId } {
  const item = record(value, `message[${index}]`)
  const rawRole = string(item.role, `message[${index}].role`)
  const role = rawRole.toLowerCase()
  if (role !== 'user' && role !== 'assistant') {
    throw new DeepSeekProtocolError(
      `message[${index}].role ${JSON.stringify(rawRole)} is unsupported (${DEEPSEEK_PROTOCOL_REVISION})`,
    )
  }
  const sourcesValue = item.search_results ?? item.sources
  const directSources = Array.isArray(sourcesValue) ? sourcesValue.map(source) : []
  const attachmentsValue = item.files ?? item.ref_files ?? item.attachments ?? item.reference_files
  const directAttachments = Array.isArray(attachmentsValue)
    ? attachmentsValue.flatMap((value, attachmentIndex) => {
      const parsed = chatAttachment(value, attachmentIndex)
      return parsed === undefined ? [] : [parsed]
    })
    : []
  const attachments = [...directAttachments, ...nestedChatAttachments(item.fragments)]
    .filter((attachment, attachmentIndex, all) => (
      all.findIndex(candidate => candidate.id === attachment.id) === attachmentIndex
    ))
  const wireId = messageId(item.message_id ?? item.id, `message[${index}].message_id`)
  const hasParentId = Object.hasOwn(item, 'parent_id') || Object.hasOwn(item, 'parent_message_id')
  const rawParentId = Object.hasOwn(item, 'parent_id') ? item.parent_id : item.parent_message_id
  const parentId = rawParentId === null
    ? null
    : hasParentId
      ? String(messageId(rawParentId, `message[${index}].parent_id`))
      : undefined
  const fragments = messageFragments(item.fragments, index, role)
  const sources = [...directSources, ...(fragments.sources ?? [])]
    .filter((candidate, sourceIndex, all) => (
      all.findIndex(existing => existing.url === candidate.url) === sourceIndex
    ))
  const content = structuredText(item.content) ?? fragments.content ?? ''
  const reasoning = optionalString(item.thinking_content) ?? fragments.reasoning
  const feedback = messageFeedback(item.feedback_type, index)
  if (role === 'user' && content === '' && attachments.length === 0) {
    throw new DeepSeekProtocolError(
      `message[${index}] user content is missing (${DEEPSEEK_PROTOCOL_REVISION})`,
    )
  }
  return {
    wireId,
    hasParentId,
    detail: {
      id: String(wireId),
      role,
      ...(parentId === undefined ? {} : { parentId }),
      content,
      ...(reasoning === undefined ? {} : { reasoning }),
      ...(fragments.reasoningDurationSeconds === undefined
        ? {}
        : { reasoningDurationSeconds: fragments.reasoningDurationSeconds }),
      ...(sources.length === 0 ? {} : { sources }),
      ...(attachments.length === 0 ? {} : { attachments }),
      ...(feedback === undefined ? {} : { feedback }),
      status: 'complete',
    },
  }
}

function validateMessageTree(messages: readonly ChatMessage[]): void {
  const byId = new Map<string, ChatMessage>()
  for (const item of messages) {
    if (byId.has(item.id)) {
      throw new DeepSeekProtocolError(
        `chat_messages contains duplicate id ${JSON.stringify(item.id)} (${DEEPSEEK_PROTOCOL_REVISION})`,
      )
    }
    byId.set(item.id, item)
  }

  for (const item of messages) {
    if (item.parentId === undefined) {
      throw new DeepSeekProtocolError(
        `chat_messages has incomplete parent ids (${DEEPSEEK_PROTOCOL_REVISION})`,
      )
    }
    if (item.parentId === item.id) {
      throw new DeepSeekProtocolError(
        `chat_messages contains self-parent ${JSON.stringify(item.id)} (${DEEPSEEK_PROTOCOL_REVISION})`,
      )
    }
    if (item.parentId !== null && !byId.has(item.parentId)) {
      throw new DeepSeekProtocolError(
        `chat_messages references missing parent ${JSON.stringify(item.parentId)} (${DEEPSEEK_PROTOCOL_REVISION})`,
      )
    }
  }

  const resolved = new Set<string>()
  for (const item of messages) {
    const path: string[] = []
    const visiting = new Set<string>()
    let current = item
    while (!resolved.has(current.id)) {
      if (visiting.has(current.id)) {
        throw new DeepSeekProtocolError(
          `chat_messages contains a parent cycle (${DEEPSEEK_PROTOCOL_REVISION})`,
        )
      }
      visiting.add(current.id)
      path.push(current.id)
      if (current.parentId === null) break
      if (current.parentId === undefined) {
        throw new DeepSeekProtocolError(
          `chat_messages has incomplete parent ids (${DEEPSEEK_PROTOCOL_REVISION})`,
        )
      }
      const parent = byId.get(current.parentId)
      if (parent === undefined) {
        throw new DeepSeekProtocolError(
          `chat_messages references missing parent ${JSON.stringify(current.parentId)} (${DEEPSEEK_PROTOCOL_REVISION})`,
        )
      }
      current = parent
    }
    for (const id of path) resolved.add(id)
  }
}

function summary(value: unknown, index: number): ConversationSummary {
  const item = record(value, `chat_session[${index}]`)
  return {
    id: string(item.id, `chat_session[${index}].id`),
    title: optionalString(item.title) ?? '新对话',
    updatedAt: timestamp(item.updated_at ?? item.updatedAt ?? Date.now()),
  }
}

export interface SseFrame {
  event?: string
  data: string
}

export class SseDecoder {
  private buffer = ''

  public push(chunk: string): SseFrame[] {
    this.buffer = `${this.buffer}${chunk}`.replaceAll('\r\n', '\n')
    const frames: SseFrame[] = []
    while (true) {
      const boundary = this.buffer.indexOf('\n\n')
      if (boundary < 0) break
      const frame = this.buffer.slice(0, boundary)
      this.buffer = this.buffer.slice(boundary + 2)
      const lines = frame.split('\n')
      const event = lines
        .find(line => line.startsWith('event:'))
        ?.slice(6)
        .trim()
      const data = lines
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart())
        .join('\n')
      if (data !== '') frames.push({ ...(event === undefined ? {} : { event }), data })
    }
    return frames
  }

  public finish(): SseFrame[] {
    if (this.buffer.trim() === '') return []
    const frames = this.push('\n\n')
    this.buffer = ''
    return frames
  }
}

interface CompletionFragment {
  type: string
  content: string
}

const COMPLETION_OPERATIONS = new Set(['SET', 'APPEND', 'REPLACE', 'PATCH', 'BATCH'])
const COMPLETION_METADATA_PATHS = new Set([
  'response/message_id',
  'response/parent_id',
  'response/role',
  'response/thinking_enabled',
  'response/search_enabled',
  'response/conversation_mode',
  'response/has_pending_fragment',
  'response/search_status',
  'response/accumulated_token_usage',
  'response/quasi_status',
])

function normalizedPath(path: string): string {
  return path.replace(/^\/+|\/+$/g, '')
}

function joinedPath(parent: string, child: string): string {
  const normalizedParent = normalizedPath(parent)
  const normalizedChild = normalizedPath(child)
  if (normalizedParent === '') return normalizedChild
  if (normalizedChild === '') return normalizedParent
  return `${normalizedParent}/${normalizedChild}`
}

export class CompletionDecoder {
  private currentPath: string | undefined
  private currentOperation = 'SET'
  private readonly fragments: CompletionFragment[] = []
  private readonly sourcesByUrl = new Map<string, ChatSource>()
  private complete = false

  public push(frame: SseFrame): CompletionDelta[] {
    if (this.complete) return []
    if (frame.event === 'hint') return this.hint(frame.data)
    if (frame.event === 'close') return this.finish()
    if (frame.event === 'ready'
      || frame.event === 'update_session'
      || frame.event === 'title') return []
    if (frame.data === '[DONE]') return this.finish()

    const packet = this.jsonRecord(frame.data)
    if (packet.p !== undefined) {
      this.currentPath = string(packet.p, 'completion packet.p')
    }
    if (packet.o !== undefined) {
      this.currentOperation = string(packet.o, 'completion packet.o')
      if (!COMPLETION_OPERATIONS.has(this.currentOperation)) {
        throw new DeepSeekProtocolError(
          `unsupported completion operation ${JSON.stringify(this.currentOperation)} (${DEEPSEEK_PROTOCOL_REVISION})`,
        )
      }
    }
    if (!Object.hasOwn(packet, 'v')) {
      return []
    }

    if (this.currentPath === undefined) {
      const snapshot = packet.v
      if (snapshot !== null && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
        const response = (snapshot as Record<string, unknown>).response
        if (response !== undefined) return this.snapshot(response)
      }
      throw new DeepSeekProtocolError(
        `completion packet has no patch path (${DEEPSEEK_PROTOCOL_REVISION})`,
      )
    }

    const path = normalizedPath(this.currentPath)
    if (this.currentOperation === 'BATCH') return this.batch(path, packet.v)
    return this.apply(path, this.currentOperation, packet.v)
  }

  private jsonRecord(data: string): Record<string, unknown> {
    try {
      return record(JSON.parse(data), 'completion packet')
    } catch (error) {
      if (error instanceof DeepSeekProtocolError) throw error
      throw new DeepSeekProtocolError(
        `completion stream contains invalid JSON (${DEEPSEEK_PROTOCOL_REVISION})`,
      )
    }
  }

  private hint(data: string): CompletionDelta[] {
    const hint = this.jsonRecord(data)
    if (hint.type !== 'error') return []
    const detail = optionalString(hint.content) ?? 'DeepSeek 返回了生成错误'
    if (hint.finish_reason === 'rate_limit_reached') throw new DeepSeekRateLimitError(detail)
    if (hint.finish_reason === 'input_exceeds_limit') throw new DeepSeekRequestError(detail, 400)
    throw new DeepSeekStreamError(detail)
  }

  private snapshot(value: unknown): CompletionDelta[] {
    const response = record(value, 'completion snapshot.response')
    const events: CompletionDelta[] = []
    if (response.fragments !== undefined) {
      if (!Array.isArray(response.fragments)) {
        throw new DeepSeekProtocolError(
          `completion snapshot.fragments is not an array (${DEEPSEEK_PROTOCOL_REVISION})`,
        )
      }
      this.fragments.length = 0
      events.push(...this.appendFragments(response.fragments))
    }
    if (response.status !== undefined) events.push(...this.status(response.status))
    return events
  }

  private batch(parentPath: string, value: unknown): CompletionDelta[] {
    if (!Array.isArray(value)) {
      return this.apply(parentPath, 'BATCH', value)
    }
    const events: CompletionDelta[] = []
    let childPath = ''
    let childOperation = 'SET'
    for (const candidate of value) {
      const item = record(candidate, 'completion batch item')
      if (item.p !== undefined) childPath = string(item.p, 'completion batch item.p')
      if (item.o !== undefined) {
        childOperation = string(item.o, 'completion batch item.o')
        if (!COMPLETION_OPERATIONS.has(childOperation)) {
          throw new DeepSeekProtocolError(
            `unsupported completion batch operation ${JSON.stringify(childOperation)} (${DEEPSEEK_PROTOCOL_REVISION})`,
          )
        }
      }
      if (!Object.hasOwn(item, 'v')) continue
      const path = joinedPath(parentPath, childPath)
      events.push(...(childOperation === 'BATCH'
        ? this.batch(path, item.v)
        : this.apply(path, childOperation, item.v)))
    }
    return events
  }

  private apply(path: string, operation: string, value: unknown): CompletionDelta[] {
    if (path === 'response/content') {
      return [{ type: 'content', delta: string(value, 'completion content') }]
    }
    if (path === 'response/thinking_content') {
      return [{ type: 'reasoning', delta: string(value, 'completion reasoning') }]
    }
    if (path === 'response/search_results' || path === 'response/sources') {
      return this.sources(value)
    }
    if (path === 'response/status') return this.status(value)
    if (path === 'response' && operation === 'PATCH') {
      const patch = record(value, 'completion response patch')
      if (patch.status !== undefined) return this.status(patch.status)
      if (patch.finish_reason === 'stop') return this.finish()
      return []
    }
    if (path === 'response/fragments') {
      if (operation === 'SET' || operation === 'REPLACE') this.fragments.length = 0
      return this.appendFragments(Array.isArray(value) ? value : [value])
    }

    const fragmentMatch = /^response\/fragments\/(-?\d+)\/(.+)$/.exec(path)
    if (fragmentMatch !== null) {
      return this.fragmentPatch(Number(fragmentMatch[1]), fragmentMatch[2] ?? '', operation, value)
    }
    if (COMPLETION_METADATA_PATHS.has(path) || path.startsWith('response/search_')) return []
    throw new DeepSeekProtocolError(
      `unsupported completion event ${path}/${operation} (${DEEPSEEK_PROTOCOL_REVISION})`,
    )
  }

  private appendFragments(values: unknown[]): CompletionDelta[] {
    const events: CompletionDelta[] = []
    for (const value of values) {
      const fragment = record(value, 'completion fragment')
      const type = string(fragment.type, 'completion fragment.type')
      const content = fragment.content === null || fragment.content === undefined
        ? ''
        : string(fragment.content, 'completion fragment.content')
      this.fragments.push({ type, content })
      if (content !== '') events.push(...this.fragmentContent(type, content))
      if (type === 'THINK') {
        const duration = this.reasoningDuration(fragment.elapsed_secs)
        if (duration !== undefined) events.push(duration)
      }
      if (fragment.results !== undefined) events.push(...this.sources(fragment.results))
      if (fragment.result !== undefined) events.push(...this.sources([fragment.result]))
    }
    return events
  }

  private fragmentPatch(
    rawIndex: number,
    field: string,
    operation: string,
    value: unknown,
  ): CompletionDelta[] {
    const index = rawIndex < 0 ? this.fragments.length + rawIndex : rawIndex
    const fragment = this.fragments[index]
    if (fragment === undefined) return []
    if (field === 'content') {
      const content = string(value, 'completion fragment content')
      if (operation === 'APPEND') {
        fragment.content += content
        return this.fragmentContent(fragment.type, content)
      }
      if (content.startsWith(fragment.content)) {
        const delta = content.slice(fragment.content.length)
        fragment.content = content
        return delta === '' ? [] : this.fragmentContent(fragment.type, delta)
      }
      throw new DeepSeekProtocolError(
        `completion replaced previously streamed content (${DEEPSEEK_PROTOCOL_REVISION})`,
      )
    }
    if (field === 'type') {
      fragment.type = string(value, 'completion fragment type')
      return []
    }
    if (field === 'elapsed_secs' && fragment.type === 'THINK') {
      const duration = this.reasoningDuration(value)
      return duration === undefined ? [] : [duration]
    }
    if (field === 'results') return this.sources(value)
    if (field === 'result') return this.sources([value])
    return []
  }

  private fragmentContent(type: string, content: string): CompletionDelta[] {
    if (type === 'THINK') return [{ type: 'reasoning', delta: content }]
    if (type === 'RESPONSE' || type === 'TEMPLATE_RESPONSE') {
      return [{ type: 'content', delta: content }]
    }
    return []
  }

  private reasoningDuration(
    value: unknown,
  ): Extract<CompletionDelta, { type: 'reasoning-duration' }> | undefined {
    const seconds = optionalDurationSeconds(value)
    return seconds === undefined ? undefined : { type: 'reasoning-duration', seconds }
  }

  private sources(value: unknown): CompletionDelta[] {
    if (!Array.isArray(value)) {
      throw new DeepSeekProtocolError(`completion sources are not an array (${DEEPSEEK_PROTOCOL_REVISION})`)
    }
    for (const item of value) {
      const parsed = source(item)
      this.sourcesByUrl.set(parsed.url, parsed)
    }
    return this.sourcesByUrl.size === 0
      ? []
      : [{ type: 'sources', sources: [...this.sourcesByUrl.values()] }]
  }

  private status(value: unknown): CompletionDelta[] {
    const status = string(value, 'completion status')
    if (status === 'FINISHED' || status === 'INCOMPLETE') return this.finish()
    if (status === 'WIP' || status === 'PENDING' || status === 'RUNNING') return []
    if (status === 'FAILED' || status === 'ERROR' || status === 'CANCELLED') {
      throw new DeepSeekStreamError(`DeepSeek completion ended with status ${status}`)
    }
    throw new DeepSeekProtocolError(
      `unsupported completion status ${JSON.stringify(status)} (${DEEPSEEK_PROTOCOL_REVISION})`,
    )
  }

  private finish(): CompletionDelta[] {
    if (this.complete) return []
    this.complete = true
    return [{ type: 'done' }]
  }
}

export function decodeCompletionFrame(data: string): CompletionDelta[] {
  return new CompletionDecoder().push({ data })
}

export class DeepSeekWebAdapter {
  private readonly attachmentPreviewSources = new Map<string, string>()
  private readonly fallbackDeviceId = randomUUID()

  public constructor(
    private readonly browserSession: Session,
    private readonly getAuthHeaders: () => AuthHeaders,
    private readonly solvePow: SolveDeepSeekPow,
  ) {}

  public async validateAuth(): Promise<void> {
    const data = bizData(await this.json('/users/current'))
    string(data.id, 'current user.id')
  }

  public async listConversations(cursor?: string): Promise<ConversationPage> {
    const query = new URLSearchParams({ count: '50' })
    if (cursor !== undefined) query.set('cursor', cursor)
    const data = bizData(await this.json(`/chat_session/fetch_page?${query.toString()}`))
    const sessions = data.chat_sessions
    if (!Array.isArray(sessions)) {
      throw new DeepSeekProtocolError(`chat_sessions is not an array (${DEEPSEEK_PROTOCOL_REVISION})`)
    }
    const nextCursor = optionalString(data.next_cursor)
      ?? (data.has_more === true ? optionalString(data.cursor) : undefined)
    return {
      items: sessions.map(summary).sort((left, right) => right.updatedAt - left.updatedAt),
      ...(nextCursor === undefined ? {} : { nextCursor }),
    }
  }

  public async getConversation(conversationId: string): Promise<FetchedConversation> {
    const query = new URLSearchParams({ chat_session_id: conversationId })
    const data = bizData(await this.json(`/chat/history_messages?${query.toString()}`))
    const messages = data.chat_messages
    if (!Array.isArray(messages)) {
      throw new DeepSeekProtocolError(`chat_messages is not an array (${DEEPSEEK_PROTOCOL_REVISION})`)
    }
    const chatSession = record(data.chat_session, 'chat_session')
    const parsedMessages = messages.map(message)
    const messagesWithParents = parsedMessages.filter(item => item.hasParentId).length
    if (messagesWithParents !== 0 && messagesWithParents !== parsedMessages.length) {
      throw new DeepSeekProtocolError(
        `chat_messages has incomplete parent ids (${DEEPSEEK_PROTOCOL_REVISION})`,
      )
    }
    const messageTree = parsedMessages.map(item => item.detail)
    for (const item of messageTree) {
      for (const attachment of item.attachments ?? []) {
        if (attachment.fileId !== undefined && attachment.previewUrl !== undefined) {
          this.attachmentPreviewSources.set(attachment.fileId, attachment.previewUrl)
        }
      }
    }
    if (messagesWithParents === parsedMessages.length && messageTree.length > 0) {
      validateMessageTree(messageTree)
    }
    const projectedMessages = messagesWithParents === parsedMessages.length
      ? projectChatMessages(messageTree)
      : messageTree
    const lastMessage = projectedMessages.at(-1)
    const lastWireId = lastMessage === undefined
      ? null
      : parsedMessages.find(item => item.detail.id === lastMessage.id)?.wireId ?? null
    return {
      detail: {
        id: optionalString(chatSession.id) ?? conversationId,
        title: optionalString(chatSession.title) ?? '新对话',
        mode: (() => {
          const value = optionalString(chatSession.model_type)
          return value === 'expert' || value === 'vision' ? value : 'quick'
        })(),
        messages: projectedMessages,
        ...(messagesWithParents === parsedMessages.length && messageTree.length > 0
          ? { messageTree }
          : {}),
      },
      lastMessageId: lastWireId,
    }
  }

  public async listEnabledModels(signal?: AbortSignal): Promise<DeepSeekWebModelConfig[]> {
    const capturedDeviceId = optionalString(this.getAuthHeaders()['x-device-id'])
    const query = new URLSearchParams({
      did: capturedDeviceId ?? this.fallbackDeviceId,
      scope: 'model',
    })
    const data = bizData(await this.json(`/client/settings?${query.toString()}`, { signal }))
    const settings = record(data.settings, 'model settings')
    const modelConfigs = record(settings.model_configs, 'model settings.model_configs').value
    if (!Array.isArray(modelConfigs)) {
      throw new DeepSeekProtocolError(`model_configs is not an array (${DEEPSEEK_PROTOCOL_REVISION})`)
    }
    const result: DeepSeekWebModelConfig[] = []
    for (let index = 0; index < modelConfigs.length; index += 1) {
      const config = record(modelConfigs[index], `model_configs[${index}]`)
      if (config.enabled !== true) continue
      const modelTypeValue = optionalString(config.model_type)
      if (modelTypeValue === undefined) continue
      const inputCharacterLimit = typeof config.input_character_limit === 'number'
        && Number.isFinite(config.input_character_limit)
        && config.input_character_limit > 0
        ? Math.floor(config.input_character_limit)
        : undefined
      const rawOutputLimit = config.output_token_limit ?? config.max_output_tokens
      const outputTokenLimit = typeof rawOutputLimit === 'number'
        && Number.isFinite(rawOutputLimit)
        && rawOutputLimit > 0
        ? Math.floor(rawOutputLimit)
        : undefined
      result.push({
        modelType: modelTypeValue,
        ...(inputCharacterLimit === undefined ? {} : { inputCharacterLimit }),
        ...(outputTokenLimit === undefined ? {} : { outputTokenLimit }),
        thinking: config.think_feature !== undefined && config.think_feature !== null,
        search: config.search_feature !== undefined && config.search_feature !== null,
      })
    }
    if (result.length === 0) {
      throw new DeepSeekProtocolError(`no enabled models were returned (${DEEPSEEK_PROTOCOL_REVISION})`)
    }
    return result
  }

  public async createConversation(signal?: AbortSignal): Promise<ConversationSummary> {
    const data = bizData(await this.json('/chat_session/create', {
      method: 'POST',
      body: JSON.stringify({ character_id: null }),
      signal,
    }))
    const chatSession = record(data.chat_session, 'created chat_session')
    return {
      id: string(chatSession.id, 'created chat_session.id'),
      title: optionalString(chatSession.title) ?? '新对话',
      updatedAt: Date.now(),
    }
  }

  public async setMessageFeedback(
    conversationId: string,
    messageId: WireMessageId,
    feedbackType: MessageFeedback | null,
    feedbackTag?: string,
    description?: string,
  ): Promise<void> {
    await this.json('/chat/message_feedback', {
      method: 'POST',
      body: JSON.stringify({
        chat_session_id: conversationId,
        message_id: messageId,
        feedback_type: feedbackType,
        ...(feedbackType === 'BAD' && feedbackTag !== undefined
          ? { feedback_tag: feedbackTag }
          : {}),
        ...(feedbackType === 'BAD' && description !== undefined
          ? { description }
          : {}),
      }),
    })
  }

  public async getAttachmentPreview(
    fileId: string,
    signal?: AbortSignal,
  ): Promise<AttachmentPreviewData> {
    let sourceUrl = this.attachmentPreviewSources.get(fileId)
    let mimeType: string | undefined
    if (sourceUrl === undefined) {
      const query = new URLSearchParams({ file_ids: fileId })
      const fetched = bizData(await this.json(`/file/fetch_files?${query.toString()}`, { signal }))
      if (!Array.isArray(fetched.files)) {
        throw new DeepSeekProtocolError(`preview files is not an array (${DEEPSEEK_PROTOCOL_REVISION})`)
      }
      const rawFile = fetched.files
        .map((value, index) => record(value, `preview files[${index}]`))
        .find(value => value.id === fileId || value.file_id === fileId)
      if (rawFile === undefined) throw new DeepSeekRequestError('找不到这个附件', 404)
      const parsed = chatAttachment(rawFile, 0)
      sourceUrl = parsed?.previewUrl ?? attachmentPreviewUrl(rawFile, parsed?.kind === 'image' ? 'p' : 'r')
      mimeType = parsed?.mimeType
      if (sourceUrl !== undefined) this.attachmentPreviewSources.set(fileId, sourceUrl)
    }
    if (sourceUrl === undefined) throw new DeepSeekRequestError('DeepSeek 未提供这个文件的预览地址', 404)

    const parsedUrl = normalizedAttachmentPreviewUrl(sourceUrl)
    if (parsedUrl === undefined) throw new DeepSeekRequestError('附件预览地址无效', 400)
    const url = new URL(parsedUrl)
    const deepSeekHost = url.hostname === 'deepseek.com' || url.hostname.endsWith('.deepseek.com')
    const response = await this.browserSession.fetch(parsedUrl, {
      credentials: deepSeekHost ? 'include' : 'omit',
      signal,
      headers: {
        accept: '*/*',
        referer: `${DEEPSEEK_CHAT_ORIGIN}/`,
        ...(deepSeekHost ? this.getAuthHeaders() : {}),
      },
    })
    if (!response.ok) {
      throw new DeepSeekRequestError(`附件预览加载失败（HTTP ${response.status}）`, response.status)
    }
    const declaredSize = Number(response.headers.get('content-length'))
    if (Number.isFinite(declaredSize) && declaredSize > 100 * 1024 * 1024) {
      throw new DeepSeekRequestError('附件预览超过 100 MB', 413)
    }
    const bytes = await response.arrayBuffer()
    if (bytes.byteLength > 100 * 1024 * 1024) {
      throw new DeepSeekRequestError('附件预览超过 100 MB', 413)
    }
    return {
      bytes,
      mimeType: response.headers.get('content-type')?.split(';', 1)[0]
        || mimeType
        || 'application/octet-stream',
    }
  }

  public async renameConversation(conversationId: string, title: string): Promise<void> {
    await this.json('/chat_session/update_title', {
      method: 'POST',
      body: JSON.stringify({ chat_session_id: conversationId, title }),
    })
  }

  public async deleteConversation(conversationId: string, signal?: AbortSignal): Promise<void> {
    await this.json('/chat_session/delete', {
      method: 'POST',
      body: JSON.stringify({ chat_session_id: conversationId }),
      signal,
    })
  }

  public async complete(
    conversationId: string,
    parentMessageId: WireMessageId | null,
    prompt: string,
    options: ChatOptions,
    mode: ConversationMode,
    refFileIds: readonly string[],
    signal: AbortSignal,
    onDelta: (event: CompletionDelta) => void,
  ): Promise<void> {
    await this.completeWithModelType(
      conversationId,
      parentMessageId,
      prompt,
      options,
      modelType(mode),
      refFileIds,
      signal,
      onDelta,
    )
  }

  public async completeWithModelType(
    conversationId: string,
    parentMessageId: WireMessageId | null,
    prompt: string,
    options: ChatOptions,
    selectedModelType: string,
    refFileIds: readonly string[],
    signal: AbortSignal,
    onDelta: (event: CompletionDelta) => void,
  ): Promise<void> {
    await this.streamCompletion('/chat/completion', {
      chat_session_id: conversationId,
      parent_message_id: parentMessageId,
      model_type: parentMessageId === null ? selectedModelType : null,
      prompt,
      ref_file_ids: [...refFileIds],
      thinking_enabled: options.thinkingEnabled,
      search_enabled: options.searchEnabled,
      action: null,
      preempt: false,
    }, signal, onDelta)
  }

  public async uploadAttachment(
    request: UploadAttachmentRequest,
    signal: AbortSignal,
  ): Promise<UploadedAttachment> {
    const isImage = request.mimeType.startsWith('image/')
    if (request.mode === 'expert') throw new Error('专家模式暂不支持文件上传')

    const targetPath = '/api/v0/file/upload_file' as const
    const challengeData = bizData(await this.json('/chat/create_pow_challenge', {
      method: 'POST',
      body: JSON.stringify({ target_path: targetPath }),
      signal,
    }))
    const challenge = powChallenge(challengeData.challenge, targetPath)
    const answer = await this.solvePow(challenge, signal)
    const form = new FormData()
    form.append('file', new Blob([request.bytes], { type: request.mimeType }), request.name)
    const uploaded = bizData(await this.json('/file/upload_file', {
      method: 'POST',
      body: form,
      headers: { 'x-ds-pow-response': powHeader(challenge, answer) },
      signal,
    }))
    let fileId = string(uploaded.id, 'uploaded file.id')
    let processingStatus = attachmentProcessingStatus(uploaded.status)
    if (processingStatus === 'failed') {
      throw new DeepSeekRequestError(`DeepSeek 无法解析文件 ${request.name}`, 422)
    }
    if (processingStatus === 'empty' && request.mode === 'quick') {
      throw new DeepSeekRequestError('未提取到文字', 422)
    }

    if (isImage && request.mode === 'vision') {
      const forked = bizData(await this.json('/file/fork_file_task', {
        method: 'POST',
        body: JSON.stringify({ file_id: fileId, to_model_type: 'vision' }),
        signal,
      }))
      const forkedId = optionalString(forked.id) ?? optionalString(forked.file_id)
      if (forkedId === undefined) {
        throw new DeepSeekProtocolError(`forked file is missing id (${DEEPSEEK_PROTOCOL_REVISION})`)
      }
      fileId = forkedId
      processingStatus = attachmentProcessingStatus(forked.status)
      if (processingStatus === 'failed') {
        throw new DeepSeekRequestError(`DeepSeek 无法解析文件 ${request.name}`, 422)
      }
    }

    const result = (): UploadedAttachment => ({
      fileId,
      name: request.name,
      mimeType: request.mimeType,
      size: request.bytes.byteLength,
      kind: isImage ? 'image' : 'file',
    })
    if (processingStatus === 'ready' || processingStatus === 'empty') return result()

    for (let attempt = 0; attempt < 45; attempt += 1) {
      const query = new URLSearchParams({ file_ids: fileId })
      const fetched = bizData(await this.json(`/file/fetch_files?${query.toString()}`, { signal }))
      if (!Array.isArray(fetched.files)) {
        throw new DeepSeekProtocolError(`uploaded files is not an array (${DEEPSEEK_PROTOCOL_REVISION})`)
      }
      const file = fetched.files
        .map((value, index) => record(value, `uploaded files[${index}]`))
        .find(value => value.id === fileId || value.file_id === fileId)
      const status = attachmentProcessingStatus(file?.status)
      if (status === 'ready') return result()
      if (status === 'empty') {
        if (request.mode === 'quick') throw new DeepSeekRequestError('未提取到文字', 422)
        return result()
      }
      if (status === 'failed') {
        throw new DeepSeekRequestError(`DeepSeek 无法解析文件 ${request.name}`, 422)
      }
      if (attempt < 44) await delay(Math.min(250 * (2 ** attempt), 1_000), signal)
    }
    throw new DeepSeekRequestError(`文件 ${request.name} 处理超时`, 408)
  }

  public async editMessage(
    conversationId: string,
    messageId: WireMessageId,
    prompt: string,
    options: ChatOptions,
    refFileIds: readonly string[] | undefined,
    signal: AbortSignal,
    onDelta: (event: CompletionDelta) => void,
  ): Promise<void> {
    await this.streamCompletion('/chat/edit_message', {
      chat_session_id: conversationId,
      message_id: messageId,
      prompt,
      ...(refFileIds === undefined ? {} : { ref_file_ids: [...refFileIds] }),
      search_enabled: options.searchEnabled,
      thinking_enabled: options.thinkingEnabled,
    }, signal, onDelta)
  }

  public async regenerateMessage(
    conversationId: string,
    childMessageId: WireMessageId,
    options: ChatOptions,
    signal: AbortSignal,
    onDelta: (event: CompletionDelta) => void,
  ): Promise<void> {
    await this.streamCompletion('/chat/regenerate', {
      chat_session_id: conversationId,
      child_message_id: childMessageId,
      search_enabled: options.searchEnabled,
      thinking_enabled: options.thinkingEnabled,
      user_options: null,
    }, signal, onDelta)
  }

  private async streamCompletion(
    path: '/chat/completion' | '/chat/edit_message' | '/chat/regenerate',
    body: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    onDelta: (event: CompletionDelta) => void,
  ): Promise<void> {
    const targetPath: DeepSeekPowChallenge['targetPath'] = path === '/chat/edit_message'
      ? '/api/v0/chat/edit_message'
      : '/api/v0/chat/completion'
    const challengeData = bizData(await this.json('/chat/create_pow_challenge', {
      method: 'POST',
      body: JSON.stringify({ target_path: targetPath }),
      signal,
    }))
    const challenge = powChallenge(challengeData.challenge, targetPath)
    const answer = await this.solvePow(challenge, signal)
    const response = await this.request(path, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'x-ds-pow-response': powHeader(challenge, answer) },
      signal,
    }, 'text/event-stream')
    const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
    if (contentType.includes('json')) {
      let value: unknown
      try {
        value = await response.json()
      } catch {
        throw new DeepSeekProtocolError(
          `completion response is not valid JSON (${DEEPSEEK_PROTOCOL_REVISION})`,
        )
      }
      envelope(value)
      throw new DeepSeekProtocolError(
        `completion response unexpectedly returned JSON (${DEEPSEEK_PROTOCOL_REVISION})`,
      )
    }
    if (contentType.includes('text/html')) {
      throw new DeepSeekProtocolError(
        `completion response unexpectedly returned HTML (${DEEPSEEK_PROTOCOL_REVISION})`,
      )
    }
    if (response.body === null) {
      throw new DeepSeekProtocolError(`completion response has no body (${DEEPSEEK_PROTOCOL_REVISION})`)
    }
    const decoder = new SseDecoder()
    const completionDecoder = new CompletionDecoder()
    const textDecoder = new TextDecoder()
    const reader = response.body.getReader()
    try {
      while (true) {
        const part = await reader.read()
        if (part.done) break
        const frames = decoder.push(textDecoder.decode(part.value, { stream: true }))
        for (const frame of frames) {
          for (const event of completionDecoder.push(frame)) {
            onDelta(event)
            if (event.type === 'done') {
              await reader.cancel().catch(() => {})
              return
            }
          }
        }
      }
      for (const frame of decoder.push(textDecoder.decode())) {
        for (const event of completionDecoder.push(frame)) {
          onDelta(event)
          if (event.type === 'done') {
            await reader.cancel().catch(() => {})
            return
          }
        }
      }
      for (const frame of decoder.finish()) {
        for (const event of completionDecoder.push(frame)) {
          onDelta(event)
          if (event.type === 'done') {
            await reader.cancel().catch(() => {})
            return
          }
        }
      }
      throw new DeepSeekStreamError('DeepSeek 回复流提前结束，请重试')
    } catch (error) {
      await reader.cancel().catch(() => {})
      throw error
    }
  }

  private async json(path: string, init: RequestInit = {}): Promise<unknown> {
    const response = await this.request(path, init)
    const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
    if (!contentType.includes('application/json')) {
      throw new DeepSeekProtocolError(`response is not JSON (${DEEPSEEK_PROTOCOL_REVISION})`)
    }
    let value: unknown
    try {
      value = await response.json()
    } catch {
      throw new DeepSeekProtocolError(`response is not JSON (${DEEPSEEK_PROTOCOL_REVISION})`)
    }
    envelope(value)
    return value
  }

  private async request(
    path: string,
    init: RequestInit,
    accept = 'application/json',
  ): Promise<Response> {
    const response = await this.browserSession.fetch(`${DEEPSEEK_API_BASE}${path}`, {
      ...init,
      credentials: 'include',
      headers: {
        accept,
        ...(typeof init.body === 'string' ? { 'content-type': 'application/json' } : {}),
        origin: DEEPSEEK_CHAT_ORIGIN,
        referer: `${DEEPSEEK_CHAT_ORIGIN}/`,
        ...this.getAuthHeaders(),
        ...init.headers,
      },
    })
    if (response.status === 401) throw new DeepSeekAuthError('DeepSeek 登录已失效')
    if (response.status === 429) throw new DeepSeekRateLimitError('请求过于频繁，请稍后再试')
    if (!response.ok) {
      const detail = await httpErrorDetail(response)
      const message = detail === undefined
        ? `DeepSeek 请求失败（HTTP ${response.status}）`
        : `DeepSeek 请求失败（HTTP ${response.status}：${detail}）`
      throw new DeepSeekRequestError(message, response.status)
    }
    return response
  }
}
