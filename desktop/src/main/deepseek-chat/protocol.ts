import type { Session } from 'electron'
import type {
  ChatMessage,
  ChatOptions,
  ChatSource,
  ConversationDetail,
  ConversationPage,
  ConversationSummary,
} from '../../shared/deepseek-chat'

export const DEEPSEEK_CHAT_ORIGIN = 'https://chat.deepseek.com'
export const DEEPSEEK_SIGN_IN_URL = `${DEEPSEEK_CHAT_ORIGIN}/sign_in`
export const DEEPSEEK_API_BASE = `${DEEPSEEK_CHAT_ORIGIN}/api/v0`
export const DEEPSEEK_PROTOCOL_REVISION = 'web-v0-2026-08-17.7'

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

interface StreamPacket {
  p: string
  o: string
  v: unknown
}

export type CompletionDelta =
  | { type: 'content'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'sources'; sources: ChatSource[] }
  | { type: 'done' }

export type AuthHeaders = Readonly<Record<string, string>>
export type WireMessageId = string | number

export interface FetchedConversation {
  detail: ConversationDetail
  lastMessageId: WireMessageId | null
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
  return record(record(parsed.data, 'response.data').biz_data, 'response.data.biz_data')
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

interface ParsedMessageFragments {
  content?: string | undefined
  reasoning?: string | undefined
  reasoningDurationSeconds?: number | undefined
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
  let reasoningDurationSeconds: number | undefined
  value.forEach((candidate, fragmentIndex) => {
    const fragment = record(candidate, `message[${index}].fragments[${fragmentIndex}]`)
    const type = string(
      fragment.type,
      `message[${index}].fragments[${fragmentIndex}].type`,
    )
    const text = string(
      fragment.content,
      `message[${index}].fragments[${fragmentIndex}].content`,
    )
    if (type === 'TIP') return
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
      if (fragment.elapsed_secs !== undefined) {
        reasoningDurationSeconds = number(
          fragment.elapsed_secs,
          `message[${index}].fragments[${fragmentIndex}].elapsed_secs`,
        )
      }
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
  }
}

function message(value: unknown, index: number): { detail: ChatMessage; wireId: WireMessageId } {
  const item = record(value, `message[${index}]`)
  const rawRole = string(item.role, `message[${index}].role`)
  const role = rawRole.toLowerCase()
  if (role !== 'user' && role !== 'assistant') {
    throw new DeepSeekProtocolError(
      `message[${index}].role ${JSON.stringify(rawRole)} is unsupported (${DEEPSEEK_PROTOCOL_REVISION})`,
    )
  }
  const sourcesValue = item.search_results ?? item.sources
  const sources = Array.isArray(sourcesValue) ? sourcesValue.map(source) : undefined
  const wireId = messageId(item.message_id ?? item.id, `message[${index}].message_id`)
  const fragments = messageFragments(item.fragments, index, role)
  const content = optionalString(item.content) ?? fragments.content ?? ''
  const reasoning = optionalString(item.thinking_content) ?? fragments.reasoning
  if (role === 'user' && content === '') {
    throw new DeepSeekProtocolError(
      `message[${index}] user content is missing (${DEEPSEEK_PROTOCOL_REVISION})`,
    )
  }
  return {
    wireId,
    detail: {
      id: String(wireId),
      role,
      content,
      ...(reasoning === undefined ? {} : { reasoning }),
      ...(fragments.reasoningDurationSeconds === undefined
        ? {}
        : { reasoningDurationSeconds: fragments.reasoningDurationSeconds }),
      ...(sources === undefined || sources.length === 0 ? {} : { sources }),
      status: 'complete',
    },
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

export class SseDecoder {
  private buffer = ''

  public push(chunk: string): string[] {
    this.buffer = `${this.buffer}${chunk}`.replaceAll('\r\n', '\n')
    const frames: string[] = []
    while (true) {
      const boundary = this.buffer.indexOf('\n\n')
      if (boundary < 0) break
      const frame = this.buffer.slice(0, boundary)
      this.buffer = this.buffer.slice(boundary + 2)
      const data = frame
        .split('\n')
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart())
        .join('\n')
      if (data !== '') frames.push(data)
    }
    return frames
  }

  public finish(): string[] {
    if (this.buffer.trim() === '') return []
    const frames = this.push('\n\n')
    this.buffer = ''
    return frames
  }
}

export function decodeCompletionFrame(data: string): CompletionDelta[] {
  if (data === '[DONE]') return [{ type: 'done' }]
  let parsed: unknown
  try {
    parsed = JSON.parse(data)
  } catch {
    throw new DeepSeekProtocolError(`completion stream contains invalid JSON (${DEEPSEEK_PROTOCOL_REVISION})`)
  }
  const packet = record(parsed, 'completion packet') as unknown as StreamPacket
  if (typeof packet.p !== 'string' || typeof packet.o !== 'string') {
    throw new DeepSeekProtocolError(`completion packet is missing p/o (${DEEPSEEK_PROTOCOL_REVISION})`)
  }
  if (packet.p === 'response/content' && packet.o === 'APPEND') {
    return [{ type: 'content', delta: string(packet.v, 'completion content') }]
  }
  if (packet.p === 'response/thinking_content' && packet.o === 'APPEND') {
    return [{ type: 'reasoning', delta: string(packet.v, 'completion reasoning') }]
  }
  if ((packet.p === 'response/search_results' || packet.p === 'response/sources')
    && (packet.o === 'SET' || packet.o === 'REPLACE')) {
    if (!Array.isArray(packet.v)) {
      throw new DeepSeekProtocolError(`completion sources are not an array (${DEEPSEEK_PROTOCOL_REVISION})`)
    }
    return [{ type: 'sources', sources: packet.v.map(source) }]
  }
  if (packet.p === 'response/status' && packet.o === 'SET') {
    const status = string(packet.v, 'completion status')
    if (status === 'FINISHED') return [{ type: 'done' }]
    if (status === 'WIP' || status === 'PENDING' || status === 'RUNNING') return []
    if (status === 'FAILED' || status === 'ERROR' || status === 'CANCELLED') {
      throw new DeepSeekStreamError(`DeepSeek completion ended with status ${status}`)
    }
    throw new DeepSeekProtocolError(
      `unsupported completion status ${JSON.stringify(status)} (${DEEPSEEK_PROTOCOL_REVISION})`,
    )
  }
  if (packet.p === 'response' && packet.o === 'PATCH') {
    const value = record(packet.v, 'completion response patch')
    if (value.status === 'FINISHED' || value.finish_reason === 'stop') return [{ type: 'done' }]
  }
  if (packet.p.startsWith('response/search_')) return []
  if (packet.o === 'SET' && (
    packet.p === 'response/message_id'
    || packet.p === 'response/parent_id'
    || packet.p === 'response/role'
    || packet.p === 'response/thinking_enabled'
    || packet.p === 'response/search_enabled'
  )) return []
  throw new DeepSeekProtocolError(
    `unsupported completion event ${packet.p}/${packet.o} (${DEEPSEEK_PROTOCOL_REVISION})`,
  )
}

export class DeepSeekWebAdapter {
  public constructor(
    private readonly browserSession: Session,
    private readonly getAuthHeaders: () => AuthHeaders,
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
    return {
      detail: {
        id: optionalString(chatSession.id) ?? conversationId,
        title: optionalString(chatSession.title) ?? '新对话',
        messages: parsedMessages.map(item => item.detail),
      },
      lastMessageId: parsedMessages.at(-1)?.wireId ?? null,
    }
  }

  public async createConversation(): Promise<ConversationSummary> {
    const data = bizData(await this.json('/chat_session/create', {
      method: 'POST',
      body: JSON.stringify({ character_id: null }),
    }))
    const chatSession = record(data.chat_session, 'created chat_session')
    return {
      id: string(chatSession.id, 'created chat_session.id'),
      title: optionalString(chatSession.title) ?? '新对话',
      updatedAt: Date.now(),
    }
  }

  public async renameConversation(conversationId: string, title: string): Promise<void> {
    await this.json('/chat_session/update_title', {
      method: 'POST',
      body: JSON.stringify({ chat_session_id: conversationId, title }),
    })
  }

  public async deleteConversation(conversationId: string): Promise<void> {
    await this.json('/chat_session/delete', {
      method: 'POST',
      body: JSON.stringify({ chat_session_id: conversationId }),
    })
  }

  public async complete(
    conversationId: string,
    parentMessageId: WireMessageId | null,
    prompt: string,
    options: ChatOptions,
    signal: AbortSignal,
    onDelta: (event: CompletionDelta) => void,
  ): Promise<void> {
    const response = await this.request('/chat/completion', {
      method: 'POST',
      body: JSON.stringify({
        chat_session_id: conversationId,
        parent_message_id: parentMessageId,
        prompt,
        ref_file_ids: [],
        thinking_enabled: options.thinkingEnabled,
        search_enabled: options.searchEnabled,
      }),
      signal,
    }, 'text/event-stream')
    const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
    if (!contentType.includes('text/event-stream')) {
      throw new DeepSeekProtocolError(`completion response is not SSE (${DEEPSEEK_PROTOCOL_REVISION})`)
    }
    if (response.body === null) {
      throw new DeepSeekProtocolError(`completion response has no body (${DEEPSEEK_PROTOCOL_REVISION})`)
    }
    const decoder = new SseDecoder()
    const textDecoder = new TextDecoder()
    const reader = response.body.getReader()
    try {
      while (true) {
        const part = await reader.read()
        if (part.done) break
        const frames = decoder.push(textDecoder.decode(part.value, { stream: true }))
        for (const frame of frames) {
          for (const event of decodeCompletionFrame(frame)) {
            onDelta(event)
            if (event.type === 'done') {
              await reader.cancel().catch(() => {})
              return
            }
          }
        }
      }
      for (const frame of decoder.push(textDecoder.decode())) {
        for (const event of decodeCompletionFrame(frame)) {
          onDelta(event)
          if (event.type === 'done') {
            await reader.cancel().catch(() => {})
            return
          }
        }
      }
      for (const frame of decoder.finish()) {
        for (const event of decodeCompletionFrame(frame)) {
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
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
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
