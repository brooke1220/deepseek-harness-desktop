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
export const DEEPSEEK_PROTOCOL_REVISION = 'web-v0-2026-08-18.12'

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
  targetPath: '/api/v0/chat/completion' | '/api/v0/chat/edit_message'
}

export type SolveDeepSeekPow = (
  challenge: DeepSeekPowChallenge,
  signal: AbortSignal,
) => Promise<number>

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
  return record(record(parsed.data, 'response.data').biz_data, 'response.data.biz_data')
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
    if (frame.event === 'ready'
      || frame.event === 'update_session'
      || frame.event === 'title'
      || frame.event === 'close') return []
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
      throw new DeepSeekProtocolError(`completion packet is missing v (${DEEPSEEK_PROTOCOL_REVISION})`)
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
    await this.streamCompletion('/chat/completion', {
      chat_session_id: conversationId,
      parent_message_id: parentMessageId,
      model_type: parentMessageId === null ? 'default' : null,
      prompt,
      ref_file_ids: [],
      thinking_enabled: options.thinkingEnabled,
      search_enabled: options.searchEnabled,
      action: null,
      preempt: false,
    }, signal, onDelta)
  }

  public async editMessage(
    conversationId: string,
    messageId: WireMessageId,
    prompt: string,
    options: ChatOptions,
    signal: AbortSignal,
    onDelta: (event: CompletionDelta) => void,
  ): Promise<void> {
    await this.streamCompletion('/chat/edit_message', {
      chat_session_id: conversationId,
      message_id: messageId,
      prompt,
      search_enabled: options.searchEnabled,
      thinking_enabled: options.thinkingEnabled,
    }, signal, onDelta)
  }

  private async streamCompletion(
    path: '/chat/completion' | '/chat/edit_message',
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
