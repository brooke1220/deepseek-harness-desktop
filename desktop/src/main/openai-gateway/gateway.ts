import { randomUUID, timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import type { Socket } from 'node:net'
import type { ConversationMode, UploadAttachmentRequest } from '../../shared/deepseek-chat'
import type { OpenAIGatewayStatus } from '../../shared/openai-gateway'
import { AccountConcurrencyQueueFullError } from '../deepseek-chat/concurrency'
import {
  DeepSeekAuthError,
  DeepSeekProtocolError,
  DeepSeekRateLimitError,
  DeepSeekRequestError,
  DeepSeekStreamError,
} from '../deepseek-chat/protocol'
import {
  buildModelCatalog,
  estimateTokens,
  normalizeChatRequest,
  normalizeResponsesRequest,
  openAIModelObject,
  OpenAIRequestError,
  parseToolCalls,
  TextLimiter,
  ToolMarkupSieve,
  validateStructuredOutput,
} from './codec'
import { OpenAIGatewaySettingsStore } from './settings'
import { OpenAIGatewayStore } from './store'
import type {
  GatewayAttachmentInput,
  GatewayExecutionResult,
  GatewayModel,
  GatewayToolCall,
  NormalizedGatewayRequest,
  OpenAIGatewayUpstream,
  StoredGatewayResponse,
} from './types'

const HOST = '127.0.0.1'
const MAX_BODY_BYTES = 32 * 1024 * 1024
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
const MAX_ATTACHMENTS = 16
const MODEL_CACHE_MS = 60 * 60 * 1_000
const MODEL_DISCOVERY_TIMEOUT_MS = 30_000
const EXECUTION_TIMEOUT_MS = 10 * 60 * 1_000

interface OpenAIGatewayOptions {
  upstream: OpenAIGatewayUpstream
  settings: OpenAIGatewaySettingsStore
  databasePath: string
  publish: (status: OpenAIGatewayStatus) => void
  executionTimeoutMs?: number | undefined
  modelDiscoveryTimeoutMs?: number | undefined
}

interface ActiveResponse {
  controller: AbortController
  finished: Promise<StoredGatewayResponse>
}

interface GatewayErrorShape {
  status: number
  body: {
    error: {
      message: string
      type: string
      param: string | null
      code: string | null
    }
  }
}

class GatewayQueueFullError extends Error {}
class GatewayTimeoutError extends Error {}
class GatewayOutputBoundaryError extends Error {}

class SingleConcurrencyQueue {
  private active = false
  private readonly waiters: Array<{
    resolve: (release: () => void) => void
    reject: (error: Error) => void
    signal: AbortSignal
    abort: () => void
  }> = []

  public async acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted()
    if (!this.active) {
      this.active = true
      return this.release
    }
    if (this.waiters.length >= 32) throw new GatewayQueueFullError('DeepSeek request queue is full')
    return await new Promise<() => void>((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        signal,
        abort: (): void => {},
      }
      waiter.abort = () => {
        const index = this.waiters.indexOf(waiter)
        if (index >= 0) this.waiters.splice(index, 1)
        reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'))
      }
      signal.addEventListener('abort', waiter.abort, { once: true })
      this.waiters.push(waiter)
    })
  }

  public cancelAll(): void {
    for (const waiter of this.waiters.splice(0)) {
      waiter.signal.removeEventListener('abort', waiter.abort)
      waiter.reject(new DOMException('Gateway stopped', 'AbortError'))
    }
  }

  private readonly release = (): void => {
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!
      waiter.signal.removeEventListener('abort', waiter.abort)
      if (waiter.signal.aborted) continue
      waiter.resolve(this.release)
      return
    }
    this.active = false
  }
}

function openAIError(error: unknown): GatewayErrorShape {
  if (error instanceof OpenAIRequestError) {
    return {
      status: error.status,
      body: { error: {
        message: error.message,
        type: error.type,
        param: error.param ?? null,
        code: error.code ?? null,
      } },
    }
  }
  if (error instanceof GatewayQueueFullError
    || error instanceof AccountConcurrencyQueueFullError
    || error instanceof DeepSeekRateLimitError) {
    return {
      status: 429,
      body: { error: {
        message: error.message,
        type: 'rate_limit_error',
        param: null,
        code: 'rate_limit_exceeded',
      } },
    }
  }
  if (error instanceof GatewayTimeoutError) {
    return {
      status: 504,
      body: { error: {
        message: error.message,
        type: 'server_error',
        param: null,
        code: 'gateway_timeout',
      } },
    }
  }
  if (error instanceof DeepSeekAuthError) {
    return {
      status: 503,
      body: { error: {
        message: 'Sign in to DeepSeek in the desktop app before using the local API',
        type: 'authentication_error',
        param: null,
        code: 'deepseek_sign_in_required',
      } },
    }
  }
  if (error instanceof DeepSeekRequestError) {
    return {
      status: error.status >= 400 && error.status < 600 ? error.status : 502,
      body: { error: {
        message: error.message,
        type: error.status === 429 ? 'rate_limit_error' : 'server_error',
        param: null,
        code: 'deepseek_request_failed',
      } },
    }
  }
  if (error instanceof DeepSeekProtocolError || error instanceof DeepSeekStreamError) {
    return {
      status: 502,
      body: { error: {
        message: error.message,
        type: 'server_error',
        param: null,
        code: 'deepseek_protocol_error',
      } },
    }
  }
  if (isAbortError(error)) {
    return {
      status: 499,
      body: { error: {
        message: 'Request was cancelled',
        type: 'server_error',
        param: null,
        code: 'cancelled',
      } },
    }
  }
  return {
    status: 500,
    body: { error: {
      message: error instanceof Error ? error.message : 'Internal server error',
      type: 'server_error',
      param: null,
      code: 'internal_error',
    } },
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
    || error instanceof Error && error.name === 'AbortError'
}

function abortScope(
  upstream: AbortSignal | undefined,
  timeoutMs: number,
  timeoutMessage: string,
): { controller: AbortController; dispose: () => void } {
  const controller = new AbortController()
  const onAbort = (): void => controller.abort(upstream?.reason)
  if (upstream?.aborted === true) onAbort()
  else upstream?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => {
    controller.abort(new GatewayTimeoutError(timeoutMessage))
  }, timeoutMs)
  timer.unref()
  return {
    controller,
    dispose: () => {
      clearTimeout(timer)
      upstream?.removeEventListener('abort', onAbort)
    },
  }
}

async function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  if (response.headersSent && !response.writableEnded) {
    response.end()
    return
  }
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  response.end(body)
}

function startSse(response: ServerResponse): void {
  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  response.flushHeaders()
}

function writeSse(response: ServerResponse, value: unknown): void {
  if (!response.writableEnded) response.write(`data: ${JSON.stringify(value)}\n\n`)
}

function endSse(response: ServerResponse): void {
  if (response.writableEnded) return
  response.write('data: [DONE]\n\n')
  response.end()
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const contentType = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
  if (contentType !== 'application/json') {
    throw new OpenAIRequestError('Content-Type must be application/json', 415, 'invalid_request_error')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const raw of request) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
    size += chunk.byteLength
    if (size > MAX_BODY_BYTES) {
      throw new OpenAIRequestError('Request body exceeds 32 MiB', 413, 'invalid_request_error')
    }
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    throw new OpenAIRequestError('Request body is not valid JSON', 400, 'invalid_request_error')
  }
}

function publicResponseRecord(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !key.startsWith('_')))
}

function modelResponseBase(
  id: string,
  createdAt: number,
  request: NormalizedGatewayRequest,
  status: string,
): Record<string, unknown> {
  return {
    id,
    object: 'response',
    created_at: createdAt,
    status,
    background: request.background,
    completed_at: null,
    error: null,
    incomplete_details: null,
    instructions: null,
    max_output_tokens: request.maxOutputTokens ?? null,
    metadata: request.metadata,
    model: request.model,
    output: [],
    output_text: '',
    parallel_tool_calls: request.parallelToolCalls,
    previous_response_id: request.previousResponseId ?? null,
    reasoning: null,
    store: request.store,
    temperature: 1,
    text: { format: { type: request.structuredSchema === undefined ? 'text' : 'json_schema' } },
    tool_choice: request.toolChoice,
    tools: request.tools.map(tool => ({ type: 'function', ...tool })),
    top_p: 1,
    usage: null,
  }
}

function assistantTranscript(result: GatewayExecutionResult): Record<string, unknown> {
  return {
    role: 'assistant',
    content: result.text,
    ...(result.reasoning === '' ? {} : { reasoning: result.reasoning }),
    ...(result.toolCalls.length === 0 ? {} : {
      tool_calls: result.toolCalls.map(call => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.argumentsJson },
      })),
    }),
  }
}

function responseOutput(result: GatewayExecutionResult): Array<Record<string, unknown>> {
  const output: Array<Record<string, unknown>> = []
  if (result.reasoning !== '') {
    output.push({
      id: `rs_${randomUUID().replace(/-/g, '')}`,
      type: 'reasoning',
      status: 'completed',
      summary: [{ type: 'summary_text', text: result.reasoning }],
    })
  }
  if (result.text !== '') {
    output.push({
      id: `msg_${randomUUID().replace(/-/g, '')}`,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: result.text, annotations: [] }],
    })
  }
  for (const call of result.toolCalls) {
    output.push({
      id: `fc_${randomUUID().replace(/-/g, '')}`,
      type: 'function_call',
      status: 'completed',
      call_id: call.id,
      name: call.name,
      arguments: call.argumentsJson,
    })
  }
  return output
}

function failedResponse(
  record: Record<string, unknown>,
  error: unknown,
  cancelled: boolean,
): Record<string, unknown> {
  const normalized = openAIError(error)
  return {
    ...record,
    status: cancelled ? 'cancelled' : 'failed',
    completed_at: Math.floor(Date.now() / 1000),
    error: cancelled ? null : normalized.body.error,
    incomplete_details: cancelled ? { reason: 'cancelled' } : null,
    _http_status: normalized.status,
  }
}

function requestBodyObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new OpenAIRequestError('body must be an object', 400, 'invalid_request_error', 'body')
  }
  return value as Record<string, unknown>
}

function isExplicitCancellation(signal: AbortSignal, error: unknown): boolean {
  if (!signal.aborted) return false
  if (signal.reason instanceof GatewayTimeoutError || error instanceof GatewayTimeoutError) return false
  return true
}

function isPrivateIpv4(address: string): boolean {
  const parts = address.split('.').map(Number)
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part))) return true
  const [a, b] = parts
  return a === 0 || a === 10 || a === 127 || a! >= 224
    || a === 169 && b === 254
    || a === 172 && b! >= 16 && b! <= 31
    || a === 192 && b === 168
    || a === 100 && b! >= 64 && b! <= 127
}

function ipv6Words(address: string): number[] | undefined {
  const source = address.split('%', 1)[0]!.toLowerCase()
  if (source === '' || source.split('::').length > 2) return undefined
  const expand = (part: string): number[] | undefined => {
    if (part === '') return []
    const result: number[] = []
    for (const token of part.split(':')) {
      if (token.includes('.')) {
        const bytes = token.split('.').map(Number)
        if (bytes.length !== 4 || bytes.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255)) {
          return undefined
        }
        result.push(bytes[0]! * 256 + bytes[1]!, bytes[2]! * 256 + bytes[3]!)
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return undefined
        result.push(Number.parseInt(token, 16))
      }
    }
    return result
  }
  const [leftSource, rightSource] = source.split('::')
  const left = expand(leftSource!)
  const right = expand(rightSource ?? '')
  if (left === undefined || right === undefined) return undefined
  if (rightSource === undefined) return left.length === 8 ? left : undefined
  const missing = 8 - left.length - right.length
  if (missing < 1) return undefined
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

function embeddedIpv4(words: readonly number[], offset: number): string {
  const high = words[offset]!
  const low = words[offset + 1]!
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`
}

function isPrivateIp(address: string): boolean {
  const version = isIP(address)
  if (version === 4) return isPrivateIpv4(address)
  if (version !== 6) return true
  const words = ipv6Words(address)
  if (words === undefined) return true
  if (words.every(word => word === 0) || words.slice(0, 7).every(word => word === 0) && words[7] === 1) return true
  if ((words[0]! & 0xfe00) === 0xfc00) return true
  if ((words[0]! & 0xffc0) === 0xfe80 || (words[0]! & 0xffc0) === 0xfec0) return true
  if ((words[0]! & 0xff00) === 0xff00) return true

  const mapped = words.slice(0, 5).every(word => word === 0) && words[5] === 0xffff
  const compatible = words.slice(0, 6).every(word => word === 0)
  if (mapped || compatible) return isPrivateIpv4(embeddedIpv4(words, 6))
  if (words[0] === 0x64 && words[1] === 0xff9b && words.slice(2, 6).every(word => word === 0)) {
    return isPrivateIpv4(embeddedIpv4(words, 6))
  }
  if (words[0] === 0x2002) return isPrivateIpv4(embeddedIpv4(words, 1))
  return false
}

interface PublicHttpsTarget {
  url: URL
  hostname: string
  address: string
}

interface AttachmentHttpResponse {
  status: number
  location?: string | undefined
  mimeType?: string | undefined
  bytes?: Buffer | undefined
}

async function publicHttpsTarget(rawUrl: string, signal: AbortSignal): Promise<PublicHttpsTarget> {
  const url = new URL(rawUrl)
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
    throw new OpenAIRequestError('Attachment URL must be public HTTPS', 400, 'invalid_request_error')
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
    throw new OpenAIRequestError('Attachment URL cannot target a private host', 400, 'invalid_request_error')
  }
  const addresses = isIP(hostname) === 0
    ? await awaitWithSignal(lookup(hostname, { all: true, verbatim: true }), signal)
    : [{ address: hostname, family: isIP(hostname) }]
  if (addresses.length === 0 || addresses.some(result => isPrivateIp(result.address))) {
    throw new OpenAIRequestError('Attachment URL cannot target a private address', 400, 'invalid_request_error')
  }
  return { url, hostname, address: addresses[0]!.address }
}

async function responseBytes(response: IncomingMessage): Promise<Buffer> {
  const declared = Number(response.headers['content-length'])
  if (Number.isFinite(declared) && declared > MAX_ATTACHMENT_BYTES) {
    response.destroy()
    throw new OpenAIRequestError('Attachment exceeds 20 MiB', 413, 'invalid_request_error')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const part of response) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part)
    size += chunk.byteLength
    if (size > MAX_ATTACHMENT_BYTES) {
      response.destroy()
      throw new OpenAIRequestError('Attachment exceeds 20 MiB', 413, 'invalid_request_error')
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function downloadAttachment(target: PublicHttpsTarget, signal: AbortSignal): Promise<AttachmentHttpResponse> {
  return await new Promise<AttachmentHttpResponse>((resolve, reject) => {
    const request = httpsRequest({
      protocol: 'https:',
      hostname: target.address,
      port: target.url.port === '' ? 443 : Number(target.url.port),
      method: 'GET',
      path: `${target.url.pathname}${target.url.search}`,
      headers: { accept: '*/*', host: target.url.host },
      ...(isIP(target.hostname) === 0 ? { servername: target.hostname } : {}),
      signal,
    }, response => {
      const status = response.statusCode ?? 0
      const location = Array.isArray(response.headers.location)
        ? response.headers.location[0]
        : response.headers.location
      const contentType = Array.isArray(response.headers['content-type'])
        ? response.headers['content-type'][0]
        : response.headers['content-type']
      if ([301, 302, 303, 307, 308].includes(status) || status < 200 || status >= 300) {
        response.destroy()
        resolve({ status, location, mimeType: contentType?.split(';', 1)[0]?.trim() })
        return
      }
      void responseBytes(response).then(
        bytes => resolve({ status, location, mimeType: contentType?.split(';', 1)[0]?.trim(), bytes }),
        reject,
      )
    })
    request.once('error', reject)
    request.end()
  })
}

async function loadAttachment(input: GatewayAttachmentInput, signal: AbortSignal): Promise<{ bytes: Buffer; mimeType: string }> {
  if (input.data !== undefined) {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(input.data.replace(/[\r\n]/g, ''))) {
      throw new OpenAIRequestError(`Attachment ${input.name} is not valid base64`, 400, 'invalid_request_error')
    }
    const bytes = Buffer.from(input.data, 'base64')
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) throw new OpenAIRequestError('Attachment exceeds 20 MiB', 413, 'invalid_request_error')
    return { bytes, mimeType: input.mimeType ?? (input.image ? 'image/png' : 'text/plain') }
  }
  if (input.url === undefined) throw new OpenAIRequestError(`Attachment ${input.name} has no data`, 400, 'invalid_request_error')
  let target = await publicHttpsTarget(input.url, signal)
  for (let redirect = 0; redirect <= 3; redirect += 1) {
    const response = await downloadAttachment(target, signal)
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (response.location === undefined || redirect === 3) {
        throw new OpenAIRequestError('Attachment redirected too many times', 400, 'invalid_request_error')
      }
      target = await publicHttpsTarget(new URL(response.location, target.url).href, signal)
      continue
    }
    if (response.status < 200 || response.status >= 300) {
      throw new OpenAIRequestError(`Attachment download failed with HTTP ${response.status}`, 422, 'invalid_request_error')
    }
    const mimeType = response.mimeType || input.mimeType || 'application/octet-stream'
    if (input.image && !mimeType.startsWith('image/')) {
      throw new OpenAIRequestError('Image attachment did not return an image content type', 422, 'invalid_request_error')
    }
    return { bytes: response.bytes ?? Buffer.alloc(0), mimeType }
  }
  throw new OpenAIRequestError('Attachment download failed', 422, 'invalid_request_error')
}

class ResponseEventCollector {
  public readonly events: Array<Record<string, unknown>> = []

  public constructor(private readonly response?: ServerResponse) {}

  public emit(value: Record<string, unknown>): void {
    const event = { ...value, sequence_number: this.events.length }
    this.events.push(event)
    if (this.response !== undefined) writeSse(this.response, event)
  }

  public finish(): void {
    if (this.response !== undefined) endSse(this.response)
  }
}

export class OpenAIGateway {
  private readonly store: OpenAIGatewayStore
  private readonly queue = new SingleConcurrencyQueue()
  private readonly activeControllers = new Set<AbortController>()
  private readonly activeExecutions = new Set<Promise<GatewayExecutionResult>>()
  private readonly activeResponses = new Map<string, ActiveResponse>()
  private readonly sockets = new Set<Socket>()
  private server: Server | undefined
  private state: OpenAIGatewayStatus['state'] = 'stopped'
  private lastError: string | undefined
  private modelError: string | undefined
  private modelCache: { fetchedAt: number; models: GatewayModel[] } | undefined
  private unsubscribeAuth: (() => void) | undefined
  private disposed = false

  public constructor(private readonly options: OpenAIGatewayOptions) {
    this.store = new OpenAIGatewayStore(options.databasePath)
  }

  public async initialize(): Promise<void> {
    this.unsubscribeAuth = this.options.upstream.subscribeAuthStatus(status => {
      if (status.state !== 'signed-in') {
        this.modelCache = undefined
        this.modelError = undefined
        for (const controller of this.activeControllers) controller.abort()
      } else {
        void this.cleanupOrphanConversations()
        void this.models(false).catch(() => {})
      }
    })
    if (this.options.settings.get().enabled) await this.start()
    else this.publish()
    if (this.options.upstream.getAuthStatus().state === 'signed-in') {
      void this.cleanupOrphanConversations()
      void this.models(false).catch(() => {})
    }
  }

  public getStatus(): OpenAIGatewayStatus {
    const preferences = this.options.settings.get()
    const preview = `${preferences.apiKey.slice(0, 4)}••••${preferences.apiKey.slice(-4)}`
    return {
      enabled: preferences.enabled,
      port: preferences.port,
      baseUrl: `http://${HOST}:${preferences.port}/v1`,
      state: this.state,
      apiKeyPreview: preview,
      ...(this.lastError === undefined ? {} : { error: this.lastError }),
      ...(this.modelError === undefined ? {} : { modelError: this.modelError }),
    }
  }

  public getApiKey(): string { return this.options.settings.get().apiKey }

  public async setEnabled(enabled: boolean): Promise<OpenAIGatewayStatus> {
    this.options.settings.setEnabled(enabled)
    if (enabled) await this.start()
    else await this.stop(false)
    return this.getStatus()
  }

  public async setPort(port: number): Promise<OpenAIGatewayStatus> {
    if (port === this.options.settings.get().port) return this.getStatus()
    if (!this.options.settings.get().enabled) {
      this.options.settings.setPort(port)
      this.publish()
      return this.getStatus()
    }
    let replacement: Server
    try {
      replacement = await this.bind(port)
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      this.publish()
      throw error
    }
    const previous = this.server
    this.server = replacement
    this.options.settings.setPort(port)
    this.state = 'running'
    this.lastError = undefined
    previous?.close()
    this.publish()
    return this.getStatus()
  }

  public regenerateKey(): OpenAIGatewayStatus {
    this.options.settings.regenerateKey()
    this.publish()
    return this.getStatus()
  }

  public async start(): Promise<void> {
    if (this.server !== undefined) return
    this.state = 'starting'
    this.lastError = undefined
    this.publish()
    try {
      this.server = await this.bind(this.options.settings.get().port)
      this.state = 'running'
    } catch (error) {
      this.state = 'error'
      this.lastError = error instanceof Error ? error.message : String(error)
      this.publish()
      throw error
    }
    this.publish()
  }

  public async stop(closeStore: boolean): Promise<void> {
    this.queue.cancelAll()
    for (const controller of this.activeControllers) controller.abort()
    const server = this.server
    this.server = undefined
    if (server !== undefined) {
      await new Promise<void>(resolve => {
        server.close(() => resolve())
        server.closeIdleConnections()
        setTimeout(() => {
          for (const socket of this.sockets) socket.destroy()
          resolve()
        }, 2_000).unref()
      })
    }
    await Promise.allSettled([
      ...this.activeExecutions,
      ...[...this.activeResponses.values()].map(item => item.finished),
    ])
    this.state = 'stopped'
    if (closeStore) this.store.close()
    this.publish()
  }

  public async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribeAuth?.()
    this.unsubscribeAuth = undefined
    await this.stop(true)
  }

  private async bind(port: number): Promise<Server> {
    const server = createServer((request, response) => {
      void this.handle(request, response)
    })
    server.on('connection', socket => {
      this.sockets.add(socket)
      socket.on('close', () => { this.sockets.delete(socket) })
    })
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => { server.off('listening', onListening); reject(error) }
      const onListening = (): void => { server.off('error', onError); resolve() }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, HOST)
    })
    return server
  }

  private publish(): void {
    this.options.publish(this.getStatus())
  }

  private authorized(request: IncomingMessage): boolean {
    const expected = Buffer.from(`Bearer ${this.options.settings.get().apiKey}`)
    const supplied = Buffer.from(request.headers.authorization ?? '')
    return expected.byteLength === supplied.byteLength && timingSafeEqual(expected, supplied)
  }

  private async models(force: boolean, signal?: AbortSignal): Promise<GatewayModel[]> {
    if (!force && this.modelCache !== undefined && Date.now() - this.modelCache.fetchedAt < MODEL_CACHE_MS) {
      return this.modelCache.models
    }
    const scope = abortScope(
      signal,
      this.options.modelDiscoveryTimeoutMs ?? MODEL_DISCOVERY_TIMEOUT_MS,
      'DeepSeek model discovery timed out',
    )
    try {
      const models = buildModelCatalog(await this.options.upstream.discoverModels(scope.controller.signal))
      if (this.options.upstream.getAuthStatus().state !== 'signed-in') {
        this.modelCache = undefined
        throw new DeepSeekAuthError('DeepSeek authentication changed during model discovery')
      }
      if (!models.some(model => model.id === 'deepseek-chat')) {
        throw new DeepSeekProtocolError('DeepSeek did not return an enabled default model')
      }
      this.modelCache = { fetchedAt: Date.now(), models }
      this.modelError = undefined
      this.publish()
      return models
    } catch (error) {
      const failure = scope.controller.signal.aborted
        ? scope.controller.signal.reason ?? error
        : error
      this.modelError = failure instanceof Error ? failure.message : String(failure)
      this.publish()
      if (!force && this.modelCache !== undefined) return this.modelCache.models
      throw failure
    } finally {
      scope.dispose()
    }
  }

  private async model(id: string, signal?: AbortSignal): Promise<GatewayModel> {
    const model = (await this.models(false, signal)).find(candidate => candidate.id === id)
    if (model === undefined) {
      throw new OpenAIRequestError(`Model ${id} does not exist`, 404, 'invalid_request_error', 'model', 'model_not_found')
    }
    return model
  }

  private async execute(
    request: NormalizedGatewayRequest,
    model: GatewayModel,
    signal: AbortSignal,
    callbacks: {
      onContent?: (delta: string) => void
      onReasoning?: (delta: string) => void
    } = {},
  ): Promise<GatewayExecutionResult> {
    const execution = this.executeUpstream(request, model, signal, callbacks)
    this.activeExecutions.add(execution)
    void execution.then(
      () => { this.activeExecutions.delete(execution) },
      () => { this.activeExecutions.delete(execution) },
    )
    return await execution
  }

  private async executeUpstream(
    request: NormalizedGatewayRequest,
    model: GatewayModel,
    signal: AbortSignal,
    callbacks: {
      onContent?: (delta: string) => void
      onReasoning?: (delta: string) => void
    },
  ): Promise<GatewayExecutionResult> {
    const scope = abortScope(
      signal,
      this.options.executionTimeoutMs ?? EXECUTION_TIMEOUT_MS,
      'DeepSeek request timed out',
    )
    const controller = scope.controller
    this.activeControllers.add(controller)
    let release: (() => void) | undefined
    let conversationId: string | undefined
    try {
      release = await this.queue.acquire(controller.signal)
      controller.signal.throwIfAborted()
      conversationId = await this.options.upstream.createConversation(controller.signal)
      this.store.addConversation(conversationId)
      if (request.attachments.length > MAX_ATTACHMENTS) {
        throw new OpenAIRequestError(`At most ${MAX_ATTACHMENTS} attachments are supported`, 400, 'invalid_request_error')
      }
      const refFileIds: string[] = []
      for (const attachment of request.attachments) {
        const loaded = await loadAttachment(attachment, controller.signal)
        const bytes = loaded.bytes.buffer.slice(
          loaded.bytes.byteOffset,
          loaded.bytes.byteOffset + loaded.bytes.byteLength,
        ) as ArrayBuffer
        const upload: UploadAttachmentRequest = {
          uploadId: randomUUID(),
          name: attachment.name,
          mimeType: loaded.mimeType,
          bytes,
          mode: model.mode,
        }
        refFileIds.push((await this.options.upstream.uploadAttachment(upload, controller.signal)).fileId)
      }

      const sieve = new ToolMarkupSieve(request.tools.length > 0)
      const tokenLimiter = new TextLimiter([], request.maxOutputTokens)
      const stopLimiter = new TextLimiter(request.stop)
      let reasoning = ''
      let visibleText = ''
      let outputBoundary: GatewayOutputBoundaryError | undefined
      const acceptContent = (delta: string): void => {
        if (delta === '') return
        visibleText += delta
        if (request.structuredSchema === undefined) callbacks.onContent?.(delta)
      }
      const stopGeneration = (message: string): void => {
        if (outputBoundary !== undefined) return
        outputBoundary = new GatewayOutputBoundaryError(message)
        controller.abort(outputBoundary)
      }
      try {
        await this.options.upstream.complete(
          conversationId,
          request.prompt,
          { thinkingEnabled: model.thinkingEnabled, searchEnabled: model.searchEnabled },
          model.modelType,
          refFileIds,
          controller.signal,
          event => {
            if (outputBoundary !== undefined) return
            if (event.type === 'reasoning') {
              const accepted = tokenLimiter.push(event.delta)
              reasoning += accepted
              if (accepted !== '') callbacks.onReasoning?.(accepted)
              if (tokenLimiter.boundaryReached) stopGeneration('Maximum output tokens reached')
            } else if (event.type === 'content') {
              const accepted = tokenLimiter.push(event.delta)
              const stopped = stopLimiter.push(accepted)
              const safe = sieve.push(stopped)
              acceptContent(safe)
              if (tokenLimiter.boundaryReached) stopGeneration('Maximum output tokens reached')
              else if (stopLimiter.boundaryReached) stopGeneration('Stop sequence reached')
            }
          },
        )
        if (controller.signal.aborted && outputBoundary === undefined) {
          throw controller.signal.reason ?? new DOMException('Aborted', 'AbortError')
        }
      } catch (error) {
        if (outputBoundary === undefined) {
          if (controller.signal.aborted) throw controller.signal.reason ?? error
          throw error
        }
      }
      const stoppedTail = stopLimiter.finish()
      if (stoppedTail !== '') {
        const safe = sieve.push(stoppedTail)
        acceptContent(safe)
      }
      const finished = sieve.finish()
      acceptContent(finished.delta)
      const parsed = outputBoundary === undefined
        ? parseToolCalls(finished.fullText, request.tools, request.parallelToolCalls)
        : { text: visibleText, calls: [] }
      if (request.structuredSchema !== undefined) {
        if (outputBoundary === undefined && parsed.calls.length === 0) {
          validateStructuredOutput(request.structuredSchema, parsed.text)
        }
        if (outputBoundary === undefined) visibleText = parsed.text
        if (visibleText !== '') callbacks.onContent?.(visibleText)
      }
      if (outputBoundary === undefined && request.toolChoice === 'required' && parsed.calls.length === 0) {
        throw new OpenAIRequestError('model did not produce the required tool call', 502, 'server_error')
      }
      if (outputBoundary === undefined && typeof request.toolChoice === 'object'
        && (parsed.calls.length !== 1 || parsed.calls[0]?.name !== request.toolChoice.name)) {
        throw new OpenAIRequestError(`model did not call the required tool ${request.toolChoice.name}`, 502, 'server_error')
      }
      if (request.toolChoice === 'none' && parsed.calls.length > 0) {
        throw new OpenAIRequestError('model produced a tool call while tool_choice=none', 502, 'server_error')
      }
      const text = visibleText
      const outputTokens = estimateTokens(`${reasoning}${text}${parsed.calls.map(call => call.argumentsJson).join('')}`)
      return {
        text,
        reasoning,
        toolCalls: parsed.calls,
        finishReason: tokenLimiter.finishReason === 'length'
          ? 'length'
          : parsed.calls.length > 0 ? 'tool_calls' : 'stop',
        inputTokens: estimateTokens(request.prompt),
        outputTokens,
      }
    } finally {
      try {
        if (conversationId !== undefined) await this.cleanupConversation(conversationId)
      } finally {
        release?.()
        this.activeControllers.delete(controller)
        scope.dispose()
      }
    }
  }

  private async cleanupConversation(conversationId: string): Promise<void> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 10_000)
    try {
      await this.options.upstream.deleteConversation(conversationId, controller.signal)
      this.store.removeConversation(conversationId)
    } catch {
      this.store.recordConversationCleanupFailure(conversationId)
    } finally {
      clearTimeout(timeout)
    }
  }

  private async cleanupOrphanConversations(): Promise<void> {
    for (const orphan of this.store.listConversations()) {
      if (this.disposed || this.options.upstream.getAuthStatus().state !== 'signed-in') return
      await this.cleanupConversation(orphan.id)
    }
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('x-content-type-options', 'nosniff')
    response.setHeader('referrer-policy', 'no-referrer')
    try {
      if (!this.authorized(request)) {
        response.setHeader('www-authenticate', 'Bearer realm="DeepSeek Desktop"')
        sendJson(response, 401, { error: {
          message: 'Invalid API key', type: 'authentication_error', param: null, code: 'invalid_api_key',
        } })
        return
      }
      const url = new URL(request.url ?? '/', `http://${HOST}`)
      if (request.method === 'GET' && url.pathname === '/v1/models') {
        sendJson(response, 200, { object: 'list', data: (await this.models(false)).map(openAIModelObject) })
        return
      }
      if (request.method === 'POST' && url.pathname === '/v1/models/refresh') {
        sendJson(response, 200, { object: 'list', data: (await this.models(true)).map(openAIModelObject) })
        return
      }
      if (request.method === 'GET' && url.pathname.startsWith('/v1/models/')) {
        sendJson(response, 200, openAIModelObject(await this.model(decodeURIComponent(url.pathname.slice('/v1/models/'.length)))))
        return
      }
      if (request.method === 'POST' && url.pathname === '/v1/chat/completions') {
        await this.handleChat(request, response)
        return
      }
      if (request.method === 'POST' && url.pathname === '/v1/responses/input_tokens') {
        await this.handleInputTokens(request, response)
        return
      }
      if (request.method === 'POST' && url.pathname === '/v1/responses/compact') {
        await this.handleCompact(request, response)
        return
      }
      if (request.method === 'POST' && url.pathname === '/v1/responses') {
        await this.handleResponses(request, response)
        return
      }
      const responseMatch = /^\/v1\/responses\/([^/]+)(?:\/(cancel|compact|input_items))?$/.exec(url.pathname)
      if (responseMatch !== null) {
        await this.handleStoredResponse(request, response, url, decodeURIComponent(responseMatch[1]!), responseMatch[2])
        return
      }
      throw new OpenAIRequestError('Endpoint not found', 404, 'invalid_request_error', undefined, 'not_found')
    } catch (error) {
      if (response.writableEnded) return
      const normalized = openAIError(error)
      if (normalized.status === 429) response.setHeader('retry-after', '1')
      sendJson(response, normalized.status, normalized.body)
    }
  }

  private async handleChat(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJson(request)
    const bodyObject = requestBodyObject(body)
    const model = await this.model(typeof bodyObject.model === 'string' ? bodyObject.model : '')
    const normalized = normalizeChatRequest(body, model)
    const id = `chatcmpl_${randomUUID().replace(/-/g, '')}`
    const created = Math.floor(Date.now() / 1000)
    const controller = new AbortController()
    request.on('aborted', () => controller.abort())
    response.on('close', () => { if (!response.writableEnded) controller.abort() })
    if (normalized.stream) {
      startSse(response)
      writeSse(response, {
        id, object: 'chat.completion.chunk', created, model: model.id,
        choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
      })
      try {
        const result = await this.execute(normalized, model, controller.signal, {
          onContent: delta => writeSse(response, {
            id, object: 'chat.completion.chunk', created, model: model.id,
            choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
          }),
          onReasoning: delta => writeSse(response, {
            id, object: 'chat.completion.chunk', created, model: model.id,
            choices: [{ index: 0, delta: { reasoning_content: delta }, finish_reason: null }],
          }),
        })
        if (result.toolCalls.length > 0) {
          writeSse(response, {
            id, object: 'chat.completion.chunk', created, model: model.id,
            choices: [{ index: 0, delta: {
              tool_calls: result.toolCalls.map((call, index) => ({
                index, id: call.id, type: 'function',
                function: { name: call.name, arguments: call.argumentsJson },
              })),
            }, finish_reason: null }],
          })
        }
        writeSse(response, {
          id, object: 'chat.completion.chunk', created, model: model.id,
          choices: [{ index: 0, delta: {}, finish_reason: result.finishReason }],
          usage: {
            prompt_tokens: result.inputTokens,
            completion_tokens: result.outputTokens,
            total_tokens: result.inputTokens + result.outputTokens,
          },
        })
      } catch (error) {
        writeSse(response, openAIError(error).body)
      } finally {
        endSse(response)
      }
      return
    }
    const result = await this.execute(normalized, model, controller.signal)
    sendJson(response, 200, {
      id,
      object: 'chat.completion',
      created,
      model: model.id,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: result.text || null,
          ...(result.reasoning === '' ? {} : { reasoning_content: result.reasoning }),
          ...(result.toolCalls.length === 0 ? {} : {
            tool_calls: result.toolCalls.map(call => ({
              id: call.id, type: 'function',
              function: { name: call.name, arguments: call.argumentsJson },
            })),
          }),
        },
        finish_reason: result.finishReason,
      }],
      usage: {
        prompt_tokens: result.inputTokens,
        completion_tokens: result.outputTokens,
        total_tokens: result.inputTokens + result.outputTokens,
      },
    })
  }

  private async handleResponses(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJson(request)
    const bodyObject = requestBodyObject(body)
    const model = await this.model(typeof bodyObject.model === 'string' ? bodyObject.model : '')
    let previousTranscript: Array<Record<string, unknown>> = []
    if (bodyObject.previous_response_id !== undefined) {
      const previousId = nonEmptyBodyString(bodyObject.previous_response_id, 'previous_response_id')
      const activePrevious = this.activeResponses.get(previousId)
      if (activePrevious !== undefined) await activePrevious.finished
      const previous = this.store.getResponse(previousId)
      if (previous === undefined) {
        throw new OpenAIRequestError(`Response ${previousId} was not found`, 404, 'invalid_request_error', 'previous_response_id')
      }
      const previousStatus = previous.record.status
      if (previousStatus !== 'completed' && previousStatus !== 'incomplete') {
        throw new OpenAIRequestError(
          `Response ${previousId} cannot be continued because its status is ${String(previousStatus)}`,
          409,
          'invalid_request_error',
          'previous_response_id',
          'previous_response_not_ready',
        )
      }
      if (!Array.isArray(previous.record._transcript)) {
        throw new OpenAIRequestError(
          `Response ${previousId} does not contain continuation history`,
          409,
          'invalid_request_error',
          'previous_response_id',
          'previous_response_not_ready',
        )
      }
      previousTranscript = previous.record._transcript as Array<Record<string, unknown>>
    }
    const normalized = normalizeResponsesRequest(body, model, previousTranscript)
    const responseId = `resp_${randomUUID().replace(/-/g, '')}`
    const createdAt = Math.floor(Date.now() / 1000)
    const controller = new AbortController()
    const initial = modelResponseBase(responseId, createdAt, normalized, normalized.background ? 'queued' : 'in_progress')
    if (normalized.background) {
      const queued: StoredGatewayResponse = { record: initial, events: [], input: normalized.inputItems }
      this.store.saveResponse(queued)
      const finished = this.runResponse(responseId, createdAt, normalized, model, controller, undefined)
      this.activeResponses.set(responseId, { controller, finished })
      void finished.then(
        () => { this.activeResponses.delete(responseId) },
        () => { this.activeResponses.delete(responseId) },
      )
      sendJson(response, 200, publicResponseRecord(initial))
      return
    }
    if (normalized.store) {
      this.store.saveResponse({ record: initial, events: [], input: normalized.inputItems })
    }
    request.on('aborted', () => controller.abort())
    response.on('close', () => { if (!response.writableEnded) controller.abort() })
    if (normalized.stream) startSse(response)
    const finished = this.runResponse(
      responseId,
      createdAt,
      normalized,
      model,
      controller,
      normalized.stream ? response : undefined,
    )
    this.activeResponses.set(responseId, { controller, finished })
    try {
      const stored = await finished
      if (!normalized.stream) {
        const savedStatus = stored.record._http_status
        const status = stored.record.status === 'failed' || stored.record.status === 'cancelled'
          ? typeof savedStatus === 'number' && savedStatus >= 400 && savedStatus < 600 ? savedStatus : 500
          : 200
        sendJson(response, status, publicResponseRecord(stored.record))
      }
    } finally {
      this.activeResponses.delete(responseId)
    }
  }

  private async runResponse(
    responseId: string,
    createdAt: number,
    request: NormalizedGatewayRequest,
    model: GatewayModel,
    controller: AbortController,
    streamResponse?: ServerResponse,
  ): Promise<StoredGatewayResponse> {
    const collector = new ResponseEventCollector(streamResponse)
    let record = modelResponseBase(responseId, createdAt, request, 'in_progress')
    collector.emit({ type: 'response.created', response: publicResponseRecord(record) })
    collector.emit({ type: 'response.in_progress', response: publicResponseRecord(record) })
    let reasoningIndex: number | undefined
    let reasoningId: string | undefined
    let textIndex: number | undefined
    let textId: string | undefined
    const outputSlots: Array<'reasoning' | 'text'> = []
    try {
      const result = await this.execute(request, model, controller.signal, {
        onReasoning: delta => {
          if (reasoningIndex === undefined) {
            reasoningIndex = outputSlots.length
            outputSlots.push('reasoning')
            reasoningId = `rs_${randomUUID().replace(/-/g, '')}`
            collector.emit({
              type: 'response.output_item.added', output_index: reasoningIndex,
              item: { id: reasoningId, type: 'reasoning', status: 'in_progress', summary: [] },
            })
          }
          collector.emit({
            type: 'response.reasoning_summary_text.delta', item_id: reasoningId,
            output_index: reasoningIndex, summary_index: 0, delta,
          })
        },
        onContent: delta => {
          if (textIndex === undefined) {
            textIndex = outputSlots.length
            outputSlots.push('text')
            textId = `msg_${randomUUID().replace(/-/g, '')}`
            collector.emit({
              type: 'response.output_item.added', output_index: textIndex,
              item: { id: textId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
            })
            collector.emit({
              type: 'response.content_part.added', item_id: textId, output_index: textIndex,
              content_index: 0, part: { type: 'output_text', text: '', annotations: [] },
            })
          }
          collector.emit({
            type: 'response.output_text.delta', item_id: textId,
            output_index: textIndex, content_index: 0, delta,
          })
        },
      })
      const output = responseOutput(result)
      const reasoningItem = output.find(candidate => candidate.type === 'reasoning')
      if (reasoningItem !== undefined && reasoningId !== undefined) reasoningItem.id = reasoningId
      const textItem = output.find(candidate => candidate.type === 'message')
      if (textItem !== undefined && textId !== undefined) textItem.id = textId
      if (reasoningIndex !== undefined) {
        const item = reasoningItem!
        collector.emit({
          type: 'response.reasoning_summary_text.done', item_id: reasoningId,
          output_index: reasoningIndex, summary_index: 0, text: result.reasoning,
        })
        collector.emit({ type: 'response.output_item.done', output_index: reasoningIndex, item })
      }
      if (textIndex !== undefined) {
        const item = textItem!
        const part = (item.content as Array<Record<string, unknown>>)[0]!
        collector.emit({
          type: 'response.output_text.done', item_id: textId,
          output_index: textIndex, content_index: 0, text: result.text,
        })
        collector.emit({
          type: 'response.content_part.done', item_id: textId,
          output_index: textIndex, content_index: 0, part,
        })
        collector.emit({ type: 'response.output_item.done', output_index: textIndex, item })
      }
      let outputIndex = outputSlots.length
      for (const item of output.filter(candidate => candidate.type === 'function_call')) {
        collector.emit({ type: 'response.output_item.added', output_index: outputIndex, item: { ...item, status: 'in_progress', arguments: '' } })
        collector.emit({
          type: 'response.function_call_arguments.delta', item_id: item.id,
          output_index: outputIndex, delta: item.arguments,
        })
        collector.emit({
          type: 'response.function_call_arguments.done', item_id: item.id,
          output_index: outputIndex, arguments: item.arguments,
        })
        collector.emit({ type: 'response.output_item.done', output_index: outputIndex, item })
        outputIndex += 1
      }
      record = {
        ...record,
        status: result.finishReason === 'length' ? 'incomplete' : 'completed',
        completed_at: Math.floor(Date.now() / 1000),
        incomplete_details: result.finishReason === 'length' ? { reason: 'max_output_tokens' } : null,
        output,
        output_text: result.text,
        usage: {
          input_tokens: result.inputTokens,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: result.outputTokens,
          output_tokens_details: { reasoning_tokens: estimateTokens(result.reasoning) },
          total_tokens: result.inputTokens + result.outputTokens,
        },
        _transcript: [...request.transcript, assistantTranscript(result)],
      }
      collector.emit({
        type: record.status === 'incomplete' ? 'response.incomplete' : 'response.completed',
        response: publicResponseRecord(record),
      })
    } catch (error) {
      const cancelled = isExplicitCancellation(controller.signal, error)
      record = failedResponse(record, error, cancelled)
      collector.emit({
        type: cancelled ? 'response.incomplete' : 'response.failed',
        response: publicResponseRecord(record),
      })
    } finally {
      collector.finish()
    }
    const stored = { record, events: collector.events, input: request.inputItems }
    if (request.store || request.background) this.store.saveResponse(stored)
    return stored
  }

  private async handleInputTokens(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJson(request)
    const candidate = requestBodyObject(body)
    let value: unknown = candidate.input
    if (value === undefined && typeof candidate.response_id === 'string') {
      const stored = this.store.getResponse(candidate.response_id)
      if (stored === undefined) throw new OpenAIRequestError('Response was not found', 404, 'invalid_request_error', 'response_id')
      value = stored.input
    }
    if (value === undefined) throw new OpenAIRequestError('input or response_id is required', 400, 'invalid_request_error')
    const serialized = JSON.stringify({ input: value, instructions: candidate.instructions, tools: candidate.tools })
    sendJson(response, 200, { object: 'response.input_tokens', input_tokens: estimateTokens(serialized) })
  }

  private async handleCompact(request: IncomingMessage, response: ServerResponse, pathId?: string): Promise<void> {
    const body = await readJson(request)
    const candidate = requestBodyObject(body)
    const sourceId = pathId ?? (typeof candidate.response_id === 'string'
      ? candidate.response_id
      : typeof candidate.previous_response_id === 'string' ? candidate.previous_response_id : undefined)
    if (sourceId === undefined) throw new OpenAIRequestError('response_id is required', 400, 'invalid_request_error', 'response_id')
    const source = this.store.getResponse(sourceId)
    if (source === undefined) throw new OpenAIRequestError(`Response ${sourceId} was not found`, 404, 'invalid_request_error')
    const modelId = typeof candidate.model === 'string' ? candidate.model : String(source.record.model)
    const model = await this.model(modelId)
    let summary: string
    let usage = { input_tokens: 0, output_tokens: 0, total_tokens: 0 }
    if (typeof candidate.summary === 'string') {
      summary = candidate.summary
    } else {
      const transcript = Array.isArray(source.record._transcript) ? source.record._transcript : []
      const compactRequest = normalizeResponsesRequest({
        model: modelId,
        input: `Create a concise, self-contained continuation summary of this transcript. Preserve decisions, constraints, tool results, and unresolved work.\n${JSON.stringify(transcript)}`,
        store: false,
      }, model)
      const result = await this.execute(compactRequest, model, new AbortController().signal)
      summary = result.text
      usage = {
        input_tokens: result.inputTokens,
        output_tokens: result.outputTokens,
        total_tokens: result.inputTokens + result.outputTokens,
      }
    }
    const id = `resp_${randomUUID().replace(/-/g, '')}`
    const now = Math.floor(Date.now() / 1000)
    const item = {
      id: `msg_${randomUUID().replace(/-/g, '')}`,
      type: 'message', status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: summary, annotations: [] }],
    }
    const record: Record<string, unknown> = {
      ...modelResponseBase(id, now, normalizeResponsesRequest({ model: modelId, input: summary, store: true }, model), 'completed'),
      completed_at: now,
      previous_response_id: sourceId,
      output: [item],
      output_text: summary,
      usage,
      metadata: { ...(source.record.metadata as Record<string, unknown> ?? {}), compacted: 'true', source_response_id: sourceId },
      _transcript: [{ role: 'assistant', content: summary }],
    }
    const events = [
      { type: 'response.created', sequence_number: 0, response: publicResponseRecord(record) },
      { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item },
      { type: 'response.output_item.done', sequence_number: 2, output_index: 0, item },
      { type: 'response.completed', sequence_number: 3, response: publicResponseRecord(record) },
    ]
    this.store.saveResponse({ record, events, input: [{ id: `item_${randomUUID()}`, role: 'assistant', content: summary }] })
    sendJson(response, 200, publicResponseRecord(record))
  }

  private async handleStoredResponse(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    id: string,
    action?: string,
  ): Promise<void> {
    if (request.method === 'POST' && action === 'cancel') {
      const active = this.activeResponses.get(id)
      if (active !== undefined) {
        active.controller.abort()
        const final = await active.finished
        sendJson(response, 200, publicResponseRecord(final.record))
        return
      }
      const stored = this.store.getResponse(id)
      if (stored === undefined) throw new OpenAIRequestError(`Response ${id} was not found`, 404, 'invalid_request_error')
      sendJson(response, 200, publicResponseRecord(stored.record))
      return
    }
    if (request.method === 'POST' && action === 'compact') {
      await this.handleCompact(request, response, id)
      return
    }
    const stored = this.store.getResponse(id)
    if (stored === undefined) throw new OpenAIRequestError(`Response ${id} was not found`, 404, 'invalid_request_error')
    if (request.method === 'GET' && action === 'input_items') {
      const limitRaw = url.searchParams.get('limit')
      const limit = limitRaw === null ? 20 : Number(limitRaw)
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new OpenAIRequestError('limit must be between 1 and 100')
      const order = url.searchParams.get('order') ?? 'desc'
      if (order !== 'asc' && order !== 'desc') throw new OpenAIRequestError('order must be asc or desc')
      const ordered = order === 'asc' ? [...stored.input] : [...stored.input].reverse()
      const after = url.searchParams.get('after')
      const before = url.searchParams.get('before')
      let start = 0
      if (after !== null) {
        const index = ordered.findIndex(item => item.id === after)
        if (index >= 0) start = index + 1
      }
      if (before !== null) {
        const index = ordered.findIndex(item => item.id === before)
        if (index >= 0) ordered.splice(index)
      }
      const data = ordered.slice(start, start + limit)
      sendJson(response, 200, {
        object: 'list', data,
        first_id: data[0]?.id ?? null,
        last_id: data.at(-1)?.id ?? null,
        has_more: start + limit < ordered.length,
      })
      return
    }
    if (request.method === 'GET' && action === undefined) {
      if (['1', 'true', 'yes'].includes((url.searchParams.get('stream') ?? '').toLowerCase())) {
        const cursor = Number(url.searchParams.get('starting_after') ?? -1)
        if (!Number.isInteger(cursor)) throw new OpenAIRequestError('starting_after must be an event sequence number')
        startSse(response)
        for (const event of stored.events) {
          if (Number(event.sequence_number) > cursor) writeSse(response, event)
        }
        endSse(response)
      } else {
        sendJson(response, 200, publicResponseRecord(stored.record))
      }
      return
    }
    if (request.method === 'DELETE' && action === undefined) {
      const active = this.activeResponses.get(id)
      if (active !== undefined) {
        active.controller.abort()
        await active.finished
      }
      if (!this.store.deleteResponse(id)) throw new OpenAIRequestError(`Response ${id} was not found`, 404, 'invalid_request_error')
      sendJson(response, 200, { id, object: 'response', deleted: true })
      return
    }
    throw new OpenAIRequestError('Endpoint not found', 404, 'invalid_request_error')
  }
}

function nonEmptyBodyString(value: unknown, param: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new OpenAIRequestError(`${param} must be a non-empty string`, 400, 'invalid_request_error', param)
  }
  return value
}
