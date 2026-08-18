import { randomUUID } from 'node:crypto'
import type {
  GatewayAttachmentInput,
  GatewayModel,
  GatewayTool,
  GatewayToolCall,
  NormalizedGatewayRequest,
} from './types'
import type { DiscoveredDeepSeekModel } from './types'

const TOOL_RESULT_LIMIT = 32 * 1024
const TOOL_RESULT_TOTAL_LIMIT = 256 * 1024
const DEFAULT_CONTEXT_WINDOW = 131_072
const DEFAULT_MAX_OUTPUT_TOKENS = 65_536
const TOOL_MARKERS = [
  '<|dsml|tool_calls', '<tool_calls', '<dsml-tool_calls',
  '<|dsml|invoke', '<invoke', '<dsml-invoke',
]
const SUPPORTED_SCHEMA_KEYWORDS = new Set([
  '$comment',
  'additionalProperties',
  'allOf',
  'anyOf',
  'const',
  'default',
  'deprecated',
  'description',
  'enum',
  'examples',
  'items',
  'maximum',
  'maxItems',
  'maxLength',
  'minimum',
  'minItems',
  'minLength',
  'oneOf',
  'pattern',
  'properties',
  'readOnly',
  'required',
  'title',
  'type',
  'writeOnly',
])

export class OpenAIRequestError extends Error {
  public constructor(
    message: string,
    public readonly status = 400,
    public readonly type = 'invalid_request_error',
    public readonly param?: string | undefined,
    public readonly code?: string | undefined,
  ) {
    super(message)
  }
}

function object(value: unknown, param: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new OpenAIRequestError(`${param} must be an object`, 400, 'invalid_request_error', param)
  }
  return value as Record<string, unknown>
}

function nonEmptyString(value: unknown, param: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new OpenAIRequestError(`${param} must be a non-empty string`, 400, 'invalid_request_error', param)
  }
  return value
}

function optionalBoolean(value: unknown, fallback: boolean, param: string): boolean {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') {
    throw new OpenAIRequestError(`${param} must be a boolean`, 400, 'invalid_request_error', param)
  }
  return value
}

function positiveInteger(value: unknown, param: string): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new OpenAIRequestError(`${param} must be a positive integer`, 400, 'invalid_request_error', param)
  }
  return value
}

function unsupported(body: Record<string, unknown>, key: string, defaultValue?: unknown): void {
  const value = body[key]
  if (value === undefined || value === null || Object.is(value, defaultValue)) return
  throw new OpenAIRequestError(
    `${key} is not supported by the DeepSeek web gateway`,
    400,
    'invalid_request_error',
    key,
    'unsupported_parameter',
  )
}

function validateTuning(body: Record<string, unknown>): void {
  unsupported(body, 'temperature', 1)
  unsupported(body, 'top_p', 1)
  unsupported(body, 'frequency_penalty', 0)
  unsupported(body, 'presence_penalty', 0)
  unsupported(body, 'seed')
  unsupported(body, 'logprobs', false)
  unsupported(body, 'top_logprobs')
  if (body.n !== undefined && body.n !== 1) {
    throw new OpenAIRequestError('n only supports 1', 400, 'invalid_request_error', 'n')
  }
}

function modelCapacity(model: DiscoveredDeepSeekModel): { contextWindow: number; maxOutputTokens: number } {
  const contextWindow = model.inputCharacterLimit === undefined
    ? DEFAULT_CONTEXT_WINDOW
    : Math.max(16_384, Math.floor(model.inputCharacterLimit / 4))
  const maxOutputTokens = Math.min(
    contextWindow,
    model.outputTokenLimit ?? DEFAULT_MAX_OUTPUT_TOKENS,
  )
  return { contextWindow, maxOutputTokens }
}

export function buildModelCatalog(discovered: readonly DiscoveredDeepSeekModel[]): GatewayModel[] {
  const models = new Map<string, GatewayModel>()
  const add = (
    id: string,
    source: DiscoveredDeepSeekModel,
    thinkingEnabled: boolean,
    searchEnabled: boolean,
  ): void => {
    const mode = source.modelType === 'expert'
      ? 'expert'
      : source.modelType === 'vision'
        ? 'vision'
        : 'quick'
    const capacity = modelCapacity(source)
    models.set(id, {
      id,
      modelType: source.modelType,
      mode,
      thinkingEnabled,
      searchEnabled,
      vision: mode === 'vision',
      ...capacity,
    })
  }

  for (const source of discovered) {
    const prefix = source.modelType === 'default' ? 'deepseek-default' : `deepseek-${source.modelType}`
    add(prefix, source, false, false)
    if (source.modelType === 'default') add('deepseek-chat', source, false, false)
    if (source.thinking) {
      add(source.modelType === 'default' ? 'deepseek-reasoner' : `${prefix}-reasoner`, source, true, false)
    }
    if (source.search) {
      add(source.modelType === 'default' ? 'deepseek-search' : `${prefix}-search`, source, false, true)
    }
    if (source.thinking && source.search) {
      add(
        source.modelType === 'default' ? 'deepseek-reasoner-search' : `${prefix}-reasoner-search`,
        source,
        true,
        true,
      )
    }
  }
  return [...models.values()]
}

export function openAIModelObject(model: GatewayModel): Record<string, unknown> {
  return {
    id: model.id,
    object: 'model',
    created: 1_704_067_200,
    owned_by: 'deepseek-web',
    context_window: model.contextWindow,
    context_length: model.contextWindow,
    max_input_tokens: model.contextWindow,
    max_output_tokens: model.maxOutputTokens,
    input: model.vision ? ['text', 'image'] : ['text'],
    reasoning: model.thinkingEnabled,
    supported_parameters: [
      'stream',
      'tools',
      'tool_choice',
      'parallel_tool_calls',
      'max_tokens',
      'max_output_tokens',
      'stop',
      'response_format',
    ],
  }
}

export function estimateTokens(value: string): number {
  if (value === '') return 0
  let ascii = 0
  let nonAsciiBytes = 0
  for (const character of value) {
    const bytes = Buffer.byteLength(character, 'utf8')
    if (bytes === 1) ascii += 1
    else nonAsciiBytes += bytes
  }
  return Math.ceil(ascii / 4) + Math.ceil(nonAsciiBytes / 2)
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  const marker = '\n[tool result truncated by DeepSeek Desktop]'
  const markerBytes = Buffer.byteLength(marker, 'utf8')
  if (maxBytes < markerBytes) return ''
  const contentLimit = maxBytes - markerBytes
  let bytes = 0
  let result = ''
  for (const character of value) {
    const next = Buffer.byteLength(character, 'utf8')
    if (bytes + next > contentLimit) break
    result += character
    bytes += next
  }
  return `${result}${marker}`
}

function parseStop(value: unknown): string[] {
  if (value === undefined || value === null) return []
  const values = typeof value === 'string' ? [value] : value
  if (!Array.isArray(values) || values.length > 4 || values.some(item => typeof item !== 'string')) {
    throw new OpenAIRequestError('stop must be a string or an array of up to 4 strings', 400, 'invalid_request_error', 'stop')
  }
  return values.filter(value => value !== '') as string[]
}

function parseMetadata(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {}
  const candidate = object(value, 'metadata')
  const result: Record<string, string> = {}
  for (const [key, item] of Object.entries(candidate)) {
    if (typeof item !== 'string') {
      throw new OpenAIRequestError('metadata values must be strings', 400, 'invalid_request_error', 'metadata')
    }
    result[key] = item
  }
  return result
}

function parseTools(value: unknown, kind: 'chat' | 'responses'): GatewayTool[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > 128) {
    throw new OpenAIRequestError('tools must be an array with at most 128 entries', 400, 'invalid_request_error', 'tools')
  }
  const names = new Set<string>()
  return value.map((raw, index) => {
    const wrapper = object(raw, `tools[${index}]`)
    if (wrapper.type !== 'function') {
      throw new OpenAIRequestError('only function tools are supported', 400, 'invalid_request_error', `tools[${index}].type`)
    }
    const source = kind === 'chat' ? object(wrapper.function, `tools[${index}].function`) : wrapper
    const name = nonEmptyString(source.name, `tools[${index}].name`)
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(name)) {
      throw new OpenAIRequestError('tool name contains unsupported characters', 400, 'invalid_request_error', `tools[${index}].name`)
    }
    if (names.has(name)) {
      throw new OpenAIRequestError(`duplicate tool ${name}`, 400, 'invalid_request_error', 'tools')
    }
    names.add(name)
    const parameters = source.parameters === undefined
      ? { type: 'object', properties: {} }
      : object(source.parameters, `tools[${index}].parameters`)
    assertSupportedJsonSchema(parameters, `tools[${index}].parameters`)
    return {
      name,
      ...(typeof source.description === 'string' ? { description: source.description } : {}),
      parameters,
    }
  })
}

function parseToolChoice(value: unknown, tools: readonly GatewayTool[]): NormalizedGatewayRequest['toolChoice'] {
  if (value === undefined || value === null) return 'auto'
  if (value === 'auto' || value === 'none' || value === 'required') return value
  const candidate = object(value, 'tool_choice')
  const functionValue = candidate.function
  const source = functionValue === undefined ? candidate : object(functionValue, 'tool_choice.function')
  const name = nonEmptyString(source.name, 'tool_choice.function.name')
  if (!tools.some(tool => tool.name === name)) {
    throw new OpenAIRequestError(`tool_choice references unknown tool ${name}`, 400, 'invalid_request_error', 'tool_choice')
  }
  return { name }
}

function parseStructuredSchema(body: Record<string, unknown>, kind: 'chat' | 'responses'): Record<string, unknown> | undefined {
  const raw = kind === 'chat' ? body.response_format : objectOrUndefined(body.text)?.format
  if (raw === undefined || raw === null) return undefined
  const format = object(raw, kind === 'chat' ? 'response_format' : 'text.format')
  if (format.type === 'text') return undefined
  if (format.type === 'json_object') return { type: 'object' }
  if (format.type !== 'json_schema') {
    throw new OpenAIRequestError('only text, json_object and json_schema formats are supported', 400, 'invalid_request_error', kind === 'chat' ? 'response_format.type' : 'text.format.type')
  }
  const schema = kind === 'chat'
    ? object(object(format.json_schema, 'response_format.json_schema').schema, 'response_format.json_schema.schema')
    : object(format.schema, 'text.format.schema')
  assertSupportedJsonSchema(schema, kind === 'chat' ? 'response_format.json_schema.schema' : 'text.format.schema')
  return schema
}

function objectOrUndefined(value: unknown): Record<string, unknown> | undefined {
  return value === undefined || value === null ? undefined : object(value, 'value')
}

function dataUrl(value: string): { mimeType: string; data: string } | undefined {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(value)
  return match === null ? undefined : { mimeType: match[1]!, data: match[2]! }
}

function attachmentFromUrl(
  rawUrl: unknown,
  image: boolean,
  name: string,
  param: string,
): GatewayAttachmentInput {
  const url = nonEmptyString(rawUrl, param)
  const inline = dataUrl(url)
  if (inline !== undefined) return { name, image, mimeType: inline.mimeType, data: inline.data }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new OpenAIRequestError(`${param} must be a data URL or HTTPS URL`, 400, 'invalid_request_error', param)
  }
  if (parsed.protocol !== 'https:') {
    throw new OpenAIRequestError(`${param} must use HTTPS`, 400, 'invalid_request_error', param)
  }
  return { name, image, url }
}

function contentText(
  value: unknown,
  param: string,
  attachments: GatewayAttachmentInput[],
): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) {
    throw new OpenAIRequestError(`${param} must be a string or content array`, 400, 'invalid_request_error', param)
  }
  const text: string[] = []
  for (let index = 0; index < value.length; index += 1) {
    const part = object(value[index], `${param}[${index}]`)
    if (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text') {
      text.push(nonEmptyString(part.text, `${param}[${index}].text`))
      continue
    }
    if (part.type === 'image_url') {
      const image = typeof part.image_url === 'string'
        ? part.image_url
        : object(part.image_url, `${param}[${index}].image_url`).url
      const name = `image-${attachments.length + 1}`
      attachments.push(attachmentFromUrl(image, true, name, `${param}[${index}].image_url`))
      text.push(`[attached image: ${name}]`)
      continue
    }
    if (part.type === 'input_image') {
      const name = `image-${attachments.length + 1}`
      attachments.push(attachmentFromUrl(part.image_url, true, name, `${param}[${index}].image_url`))
      text.push(`[attached image: ${name}]`)
      continue
    }
    if (part.type === 'input_file') {
      const name = typeof part.filename === 'string' && part.filename !== ''
        ? part.filename
        : `file-${attachments.length + 1}`
      if (typeof part.file_data === 'string') {
        const inline = dataUrl(part.file_data)
        attachments.push({
          name,
          image: false,
          ...(inline === undefined ? { data: part.file_data } : { data: inline.data, mimeType: inline.mimeType }),
        })
      } else if (typeof part.file_url === 'string') {
        attachments.push(attachmentFromUrl(part.file_url, false, name, `${param}[${index}].file_url`))
      } else {
        throw new OpenAIRequestError('input_file requires file_data or file_url', 400, 'invalid_request_error', `${param}[${index}]`)
      }
      text.push(`[attached file: ${name}]`)
      continue
    }
    throw new OpenAIRequestError(`unsupported content type ${String(part.type)}`, 400, 'invalid_request_error', `${param}[${index}].type`)
  }
  return text.join('\n')
}

function normalizeChatMessages(
  value: unknown,
  attachments: GatewayAttachmentInput[],
): Array<Record<string, unknown>> {
  if (!Array.isArray(value) || value.length === 0 || value.length > 1_000) {
    throw new OpenAIRequestError('messages must contain between 1 and 1000 entries', 400, 'invalid_request_error', 'messages')
  }
  let toolResultBytes = 0
  return value.map((raw, index) => {
    const message = object(raw, `messages[${index}]`)
    const role = nonEmptyString(message.role, `messages[${index}].role`)
    if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(role)) {
      throw new OpenAIRequestError(`unsupported message role ${role}`, 400, 'invalid_request_error', `messages[${index}].role`)
    }
    let content = contentText(message.content, `messages[${index}].content`, attachments)
    if (role === 'tool') {
      const remaining = Math.max(0, TOOL_RESULT_TOTAL_LIMIT - toolResultBytes)
      content = truncateUtf8(content, Math.min(TOOL_RESULT_LIMIT, remaining))
      toolResultBytes += Buffer.byteLength(content, 'utf8')
    }
    const normalized: Record<string, unknown> = { role, content }
    if (typeof message.name === 'string') normalized.name = message.name
    if (typeof message.tool_call_id === 'string') normalized.tool_call_id = message.tool_call_id
    if (Array.isArray(message.tool_calls)) normalized.tool_calls = message.tool_calls
    return normalized
  })
}

function normalizeResponseInput(
  value: unknown,
  attachments: GatewayAttachmentInput[],
): { transcript: Array<Record<string, unknown>>; inputItems: Array<Record<string, unknown>> } {
  const items = typeof value === 'string' ? [{ role: 'user', content: value }] : value
  if (!Array.isArray(items) || items.length === 0 || items.length > 1_000) {
    throw new OpenAIRequestError('input must be a string or a non-empty array', 400, 'invalid_request_error', 'input')
  }
  const transcript: Array<Record<string, unknown>> = []
  const inputItems: Array<Record<string, unknown>> = []
  let toolResultBytes = 0
  for (let index = 0; index < items.length; index += 1) {
    const item = object(items[index], `input[${index}]`)
    inputItems.push({ id: typeof item.id === 'string' ? item.id : `item_${randomUUID()}`, ...item })
    if (item.type === 'function_call') {
      transcript.push({
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: item.call_id,
          type: 'function',
          function: {
            name: item.name,
            arguments: item.arguments,
          },
        }],
      })
      continue
    }
    if (item.type === 'function_call_output') {
      const serializedOutput = typeof item.output === 'string' ? item.output : JSON.stringify(item.output)
      let output = serializedOutput ?? ''
      const remaining = Math.max(0, TOOL_RESULT_TOTAL_LIMIT - toolResultBytes)
      output = truncateUtf8(output, Math.min(TOOL_RESULT_LIMIT, remaining))
      toolResultBytes += Buffer.byteLength(output, 'utf8')
      transcript.push({ role: 'tool', tool_call_id: item.call_id, content: output })
      continue
    }
    if (item.type === 'reasoning') {
      transcript.push({ role: 'assistant', reasoning: item.summary ?? item.content ?? '' })
      continue
    }
    const role = typeof item.role === 'string' ? item.role : item.type === 'message' ? 'user' : undefined
    if (role === undefined || !['system', 'developer', 'user', 'assistant'].includes(role)) {
      throw new OpenAIRequestError(`unsupported input item type ${String(item.type)}`, 400, 'invalid_request_error', `input[${index}]`)
    }
    transcript.push({ role, content: contentText(item.content, `input[${index}].content`, attachments) })
  }
  return { transcript, inputItems }
}

function buildPrompt(
  transcript: readonly Record<string, unknown>[],
  tools: readonly GatewayTool[],
  toolChoice: NormalizedGatewayRequest['toolChoice'],
  parallelToolCalls: boolean,
  structuredSchema?: Record<string, unknown>,
): string {
  const sections = [
    'Continue the conversation below as the assistant. Respect role boundaries and do not repeat the transcript.',
    'BEGIN_TRANSCRIPT',
    JSON.stringify(transcript),
    'END_TRANSCRIPT',
  ]
  if (tools.length > 0 && toolChoice !== 'none') {
    const choice = typeof toolChoice === 'object'
      ? `You must call exactly the function named ${JSON.stringify(toolChoice.name)}.`
      : toolChoice === 'required'
        ? 'You must call at least one function.'
        : 'Call functions only when needed.'
    sections.push(
      'FUNCTION_TOOLS',
      JSON.stringify(tools),
      choice,
      parallelToolCalls ? 'You may call multiple functions.' : 'Call at most one function.',
      'When calling functions, output no prose and use exactly this format:',
      '<|DSML|tool_calls>',
      '<|DSML|invoke name="function_name"><|DSML|arguments><![CDATA[{"argument":"value"}]]></|DSML|arguments></|DSML|invoke>',
      '</|DSML|tool_calls>',
    )
  }
  if (structuredSchema !== undefined) {
    sections.push(
      'Return only JSON that validates against this JSON Schema. Do not use Markdown fences.',
      JSON.stringify(structuredSchema),
    )
  }
  return sections.join('\n')
}

const CONTEXT_TRUNCATION_MARKER = '\n[tool result truncated by DeepSeek Desktop]'

function truncateContextText(value: string, maxTokens: number): string {
  if (maxTokens <= 0) return ''
  if (estimateTokens(value) <= maxTokens) return value
  const markerTokens = estimateTokens(CONTEXT_TRUNCATION_MARKER)
  const contentTokens = Math.max(0, maxTokens - markerTokens)
  let low = 0
  let high = value.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (estimateTokens(value.slice(0, middle)) <= contentTokens) low = middle
    else high = middle - 1
  }
  const prefix = value.slice(0, low)
  return `${prefix}${CONTEXT_TRUNCATION_MARKER}`
}

function removeOldestTranscriptTurn(transcript: Array<Record<string, unknown>>): boolean {
  let lastUser = -1
  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    if (transcript[index]?.role === 'user') {
      lastUser = index
      break
    }
  }
  const protectedStart = lastUser >= 0 ? lastUser : Math.max(0, transcript.length - 1)
  let start = transcript.findIndex((item, index) => (
    index < protectedStart && item.role !== 'system' && item.role !== 'developer'
  ))
  if (start < 0) return false
  let end = start + 1
  while (end < protectedStart && transcript[end]?.role !== 'user') end += 1
  transcript.splice(start, end - start)
  return true
}

function fitPromptToContext(
  transcript: readonly Record<string, unknown>[],
  tools: readonly GatewayTool[],
  toolChoice: NormalizedGatewayRequest['toolChoice'],
  parallelToolCalls: boolean,
  structuredSchema: Record<string, unknown> | undefined,
  contextWindow: number,
  promptSuffix = '',
): { transcript: Array<Record<string, unknown>>; prompt: string } {
  const candidate = transcript.map(item => ({ ...item }))
  const prompt = (): string => `${buildPrompt(candidate, tools, toolChoice, parallelToolCalls, structuredSchema)}${promptSuffix}`
  if (estimateTokens(prompt()) <= contextWindow) return { transcript: candidate, prompt: prompt() }

  while (removeOldestTranscriptTurn(candidate) && estimateTokens(prompt()) > contextWindow) {
    // Drop complete oldest turns before touching the current request.
  }

  if (estimateTokens(prompt()) > contextWindow) {
    let changed = true
    while (estimateTokens(prompt()) > contextWindow && changed) {
      changed = false
      for (const item of candidate) {
        if (item.role !== 'tool' || typeof item.content !== 'string') continue
        const current = item.content
        const currentTokens = estimateTokens(current)
        if (currentTokens <= 64) continue
        const next = truncateContextText(current, Math.max(32, Math.floor(currentTokens / 2)))
        if (next === current) continue
        item.content = next
        changed = true
        if (estimateTokens(prompt()) <= contextWindow) break
      }
    }
  }

  const finalPrompt = prompt()
  if (estimateTokens(finalPrompt) > contextWindow) {
    throw new OpenAIRequestError(
      `Input exceeds the ${contextWindow}-token context window after pruning`,
      400,
      'invalid_request_error',
      'input',
      'context_length_exceeded',
    )
  }
  return { transcript: candidate, prompt: finalPrompt }
}

function maxOutput(body: Record<string, unknown>, model: GatewayModel, kind: 'chat' | 'responses'): number | undefined {
  const key = kind === 'chat'
    ? (body.max_completion_tokens === undefined ? 'max_tokens' : 'max_completion_tokens')
    : 'max_output_tokens'
  const value = positiveInteger(body[key], key)
  if (value !== undefined && value > model.maxOutputTokens) {
    throw new OpenAIRequestError(`${key} exceeds the model limit`, 400, 'invalid_request_error', key)
  }
  return value
}

function ensureVision(model: GatewayModel, attachments: readonly GatewayAttachmentInput[]): void {
  if (attachments.some(item => item.image) && !model.vision) {
    throw new OpenAIRequestError('image input requires a DeepSeek vision model', 400, 'invalid_request_error', 'model')
  }
  if (attachments.length > 0 && model.mode === 'expert') {
    throw new OpenAIRequestError('expert models do not support attachments', 400, 'invalid_request_error', 'model')
  }
}

export function normalizeChatRequest(bodyValue: unknown, model: GatewayModel): NormalizedGatewayRequest {
  const body = object(bodyValue, 'body')
  validateTuning(body)
  if (nonEmptyString(body.model, 'model') !== model.id) throw new OpenAIRequestError('model mismatch')
  const attachments: GatewayAttachmentInput[] = []
  const transcript = normalizeChatMessages(body.messages, attachments)
  ensureVision(model, attachments)
  const tools = parseTools(body.tools, 'chat')
  const toolChoice = parseToolChoice(body.tool_choice, tools)
  const parallelToolCalls = optionalBoolean(body.parallel_tool_calls, true, 'parallel_tool_calls')
  const structuredSchema = parseStructuredSchema(body, 'chat')
  const fitted = fitPromptToContext(
    transcript,
    tools,
    toolChoice,
    parallelToolCalls,
    structuredSchema,
    model.contextWindow,
  )
  return {
    model: model.id,
    transcript: fitted.transcript,
    prompt: fitted.prompt,
    tools,
    toolChoice,
    parallelToolCalls,
    attachments,
    structuredSchema,
    maxOutputTokens: maxOutput(body, model, 'chat'),
    stop: parseStop(body.stop),
    store: false,
    stream: optionalBoolean(body.stream, false, 'stream'),
    background: false,
    metadata: {},
    inputItems: fitted.transcript.map(item => ({ id: `item_${randomUUID()}`, ...item })),
  }
}

export function normalizeResponsesRequest(
  bodyValue: unknown,
  model: GatewayModel,
  previousTranscript: readonly Record<string, unknown>[] = [],
): NormalizedGatewayRequest {
  const body = object(bodyValue, 'body')
  validateTuning(body)
  if (nonEmptyString(body.model, 'model') !== model.id) throw new OpenAIRequestError('model mismatch')
  const previousResponseId = body.previous_response_id === undefined || body.previous_response_id === null
    ? undefined
    : nonEmptyString(body.previous_response_id, 'previous_response_id')
  const attachments: GatewayAttachmentInput[] = []
  const normalized = normalizeResponseInput(body.input, attachments)
  ensureVision(model, attachments)
  const transcript = [
    ...(typeof body.instructions === 'string' && body.instructions !== ''
      ? [{ role: 'developer', content: body.instructions }]
      : []),
    ...previousTranscript,
    ...normalized.transcript,
  ]
  const tools = parseTools(body.tools, 'responses')
  const toolChoice = parseToolChoice(body.tool_choice, tools)
  const parallelToolCalls = optionalBoolean(body.parallel_tool_calls, true, 'parallel_tool_calls')
  const structuredSchema = parseStructuredSchema(body, 'responses')
  const background = optionalBoolean(body.background, false, 'background')
  const store = optionalBoolean(body.store, true, 'store')
  if (background && !store) {
    throw new OpenAIRequestError('background responses require store=true', 400, 'invalid_request_error', 'store')
  }
  if (background && body.stream === true) {
    throw new OpenAIRequestError('background responses cannot stream', 400, 'invalid_request_error', 'stream')
  }
  const reasoning = objectOrUndefined(body.reasoning)
  const fitted = fitPromptToContext(
    transcript,
    tools,
    toolChoice,
    parallelToolCalls,
    structuredSchema,
    model.contextWindow,
    reasoning?.effort === 'none' && model.thinkingEnabled ? '\nKeep internal reasoning concise.' : '',
  )
  const prompt = fitted.prompt
  return {
    model: model.id,
    transcript: fitted.transcript,
    prompt,
    tools,
    toolChoice,
    parallelToolCalls,
    attachments,
    structuredSchema,
    maxOutputTokens: maxOutput(body, model, 'responses'),
    stop: [],
    store,
    stream: optionalBoolean(body.stream, false, 'stream'),
    background,
    metadata: parseMetadata(body.metadata),
    inputItems: normalized.inputItems,
    previousResponseId,
  }
}

function decodeXml(value: string): string {
  return value
    .replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/i, '$1')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function normalizedDsml(value: string): string {
  return value
    .replace(/\uFF5C/g, '|')
    .replace(/<\|DSML\|([a-z_]+)([^>]*)>/gi, '<$1$2>')
    .replace(/<\/\|DSML\|([a-z_]+)>/gi, '</$1>')
    .replace(/<(\/?)dsml-(tool_calls|invoke|arguments|parameter)/gi, '<$1$2')
}

function parseJsonArgument(value: string): unknown {
  const decoded = decodeXml(value).trim()
  try {
    return JSON.parse(decoded)
  } catch {
    return decoded
  }
}

export function assertSupportedJsonSchema(
  schema: Record<string, unknown>,
  param = 'schema',
): void {
  for (const key of Object.keys(schema)) {
    if (!SUPPORTED_SCHEMA_KEYWORDS.has(key)) {
      throw new OpenAIRequestError(
        `${param} uses unsupported JSON Schema keyword ${key}`,
        400,
        'invalid_request_error',
        param,
        'unsupported_schema_keyword',
      )
    }
  }

  for (const keyword of ['allOf', 'anyOf', 'oneOf'] as const) {
    const branches = schema[keyword]
    if (branches === undefined) continue
    if (!Array.isArray(branches) || branches.length === 0) {
      throw new OpenAIRequestError(`${param}.${keyword} must be a non-empty array`, 400, 'invalid_request_error', param)
    }
    branches.forEach((branch, index) => {
      assertSupportedJsonSchema(object(branch, `${param}.${keyword}[${index}]`), `${param}.${keyword}[${index}]`)
    })
  }

  if (schema.properties !== undefined) {
    const properties = object(schema.properties, `${param}.properties`)
    for (const [name, property] of Object.entries(properties)) {
      if (property === true) continue
      assertSupportedJsonSchema(object(property, `${param}.properties.${name}`), `${param}.properties.${name}`)
    }
  }
  if (schema.items !== undefined && schema.items !== true) {
    assertSupportedJsonSchema(object(schema.items, `${param}.items`), `${param}.items`)
  }
  if (schema.additionalProperties !== undefined
    && schema.additionalProperties !== true
    && schema.additionalProperties !== false) {
    assertSupportedJsonSchema(
      object(schema.additionalProperties, `${param}.additionalProperties`),
      `${param}.additionalProperties`,
    )
  }
}

export function validateJsonSchema(
  schemaValue: Record<string, unknown>,
  value: unknown,
  path = '$',
): string[] {
  const errors: string[] = []
  const schema = schemaValue
  if (Array.isArray(schema.allOf)) {
    for (const item of schema.allOf) errors.push(...validateJsonSchema(object(item, 'schema.allOf'), value, path))
  }
  if (Array.isArray(schema.anyOf)) {
    const matches = schema.anyOf.some(item => validateJsonSchema(object(item, 'schema.anyOf'), value, path).length === 0)
    if (!matches) errors.push(`${path} does not match anyOf`)
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter(item => validateJsonSchema(object(item, 'schema.oneOf'), value, path).length === 0)
    if (matches.length !== 1) errors.push(`${path} does not match exactly one oneOf schema`)
  }
  if (Object.hasOwn(schema, 'const') && !Object.is(schema.const, value)) errors.push(`${path} does not equal const`)
  if (Array.isArray(schema.enum) && !schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value))) {
    errors.push(`${path} is not in enum`)
  }
  const types = Array.isArray(schema.type) ? schema.type : schema.type === undefined ? [] : [schema.type]
  const matchesType = (type: unknown): boolean => {
    if (type === 'null') return value === null
    if (type === 'array') return Array.isArray(value)
    if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value)
    if (type === 'integer') return typeof value === 'number' && Number.isInteger(value)
    return typeof value === type
  }
  if (types.length > 0 && !types.some(matchesType)) {
    errors.push(`${path} has the wrong type`)
    return errors
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) errors.push(`${path} is too short`)
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) errors.push(`${path} is too long`)
    if (typeof schema.pattern === 'string') {
      try {
        if (!new RegExp(schema.pattern).test(value)) errors.push(`${path} does not match pattern`)
      } catch {
        errors.push(`${path} schema pattern is invalid`)
      }
    }
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${path} is below minimum`)
    if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push(`${path} is above maximum`)
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) errors.push(`${path} has too few items`)
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) errors.push(`${path} has too many items`)
    if (schema.items !== undefined && schema.items !== true) {
      const itemSchema = object(schema.items, 'schema.items')
      value.forEach((item, index) => errors.push(...validateJsonSchema(itemSchema, item, `${path}[${index}]`)))
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const candidate = value as Record<string, unknown>
    const properties = schema.properties === undefined ? {} : object(schema.properties, 'schema.properties')
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === 'string' && !Object.hasOwn(candidate, key)) errors.push(`${path}.${key} is required`)
      }
    }
    for (const [key, item] of Object.entries(candidate)) {
      const propertySchema = properties[key]
      if (propertySchema !== undefined && propertySchema !== true) {
        errors.push(...validateJsonSchema(object(propertySchema, `schema.properties.${key}`), item, `${path}.${key}`))
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key} is not allowed`)
      } else if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) {
        errors.push(...validateJsonSchema(object(schema.additionalProperties, 'schema.additionalProperties'), item, `${path}.${key}`))
      }
    }
  }
  return errors
}

export function parseToolCalls(
  rawText: string,
  tools: readonly GatewayTool[],
  parallelToolCalls: boolean,
): { text: string; calls: GatewayToolCall[] } {
  const normalized = normalizedDsml(rawText)
  const blockMatch = /<tool_calls\b[^>]*>([\s\S]*?)<\/tool_calls>/i.exec(normalized)
  const invocationPattern = /<invoke\b[^>]*name\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/invoke>/gi
  const scope = blockMatch?.[1] ?? (/<invoke\b/i.test(normalized) ? normalized : undefined)
  if (scope === undefined) return { text: rawText, calls: [] }
  const calls: GatewayToolCall[] = []
  for (const match of scope.matchAll(invocationPattern)) {
    const name = match[1]!
    const tool = tools.find(candidate => candidate.name === name)
    if (tool === undefined) throw new OpenAIRequestError(`model called unknown tool ${name}`, 502, 'server_error')
    const body = match[2]!
    const argumentsMatch = /<arguments\b[^>]*>([\s\S]*?)<\/arguments>/i.exec(body)
    let args: unknown
    if (argumentsMatch !== null) {
      const decoded = decodeXml(argumentsMatch[1]!).trim()
      try {
        args = JSON.parse(decoded)
      } catch {
        throw new OpenAIRequestError(`tool ${name} emitted invalid JSON arguments`, 502, 'server_error')
      }
    } else {
      const parameters: Record<string, unknown> = {}
      const parameterPattern = /<parameter\b[^>]*name\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/parameter>/gi
      for (const parameter of body.matchAll(parameterPattern)) {
        parameters[parameter[1]!] = parseJsonArgument(parameter[2]!)
      }
      args = parameters
    }
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      throw new OpenAIRequestError(`tool ${name} arguments must be an object`, 502, 'server_error')
    }
    const validationErrors = validateJsonSchema(tool.parameters, args)
    if (validationErrors.length > 0) {
      throw new OpenAIRequestError(`tool ${name} arguments failed schema validation: ${validationErrors[0]}`, 502, 'server_error')
    }
    const argumentsJson = JSON.stringify(args)
    calls.push({
      id: `call_${randomUUID().replace(/-/g, '')}`,
      name,
      arguments: args as Record<string, unknown>,
      argumentsJson,
    })
  }
  if (calls.length === 0) throw new OpenAIRequestError('model emitted an invalid tool call block', 502, 'server_error')
  if (!parallelToolCalls && calls.length > 1) {
    throw new OpenAIRequestError('model emitted multiple calls while parallel_tool_calls=false', 502, 'server_error')
  }
  const text = (blockMatch === null
    ? normalized
      .replace(/<invoke\b[^>]*>[\s\S]*?<\/invoke>/gi, '')
      .replace(/<\/?tool_calls\b[^>]*>/gi, '')
    : normalized.replace(blockMatch[0], '')).trim()
  return { text, calls }
}

export function validateStructuredOutput(schema: Record<string, unknown>, text: string): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new OpenAIRequestError('model output is not valid JSON', 502, 'server_error')
  }
  const errors = validateJsonSchema(schema, parsed)
  if (errors.length > 0) {
    throw new OpenAIRequestError(`model output failed JSON Schema validation: ${errors[0]}`, 502, 'server_error')
  }
}

export class ToolMarkupSieve {
  private pending = ''
  private captured = false
  private readonly chunks: string[] = []

  public constructor(private readonly enabled: boolean) {}

  public push(delta: string): string {
    this.chunks.push(delta)
    if (!this.enabled) return delta
    if (this.captured) return ''
    this.pending += delta
    const lower = this.pending.toLowerCase().replace(/\uFF5C/g, '|')
    let markerIndex = -1
    for (const marker of TOOL_MARKERS) {
      const index = lower.indexOf(marker)
      if (index >= 0 && (markerIndex < 0 || index < markerIndex)) markerIndex = index
    }
    if (markerIndex >= 0) {
      const visible = this.pending.slice(0, markerIndex)
      this.pending = this.pending.slice(markerIndex)
      this.captured = true
      return visible
    }
    const retain = 40
    if (this.pending.length <= retain) return ''
    const visible = this.pending.slice(0, -retain)
    this.pending = this.pending.slice(-retain)
    return visible
  }

  public finish(): { delta: string; fullText: string } {
    const delta = this.enabled && !this.captured ? this.pending : ''
    this.pending = ''
    return { delta, fullText: this.chunks.join('') }
  }
}

export class TextLimiter {
  private raw = ''
  private emittedLength = 0
  private stopped = false
  private lengthLimited = false
  private allowedLength: number | undefined

  public constructor(
    private readonly stop: readonly string[],
    private readonly maxTokens?: number,
  ) {}

  public push(delta: string): string {
    if (this.stopped || delta === '') return ''
    this.raw += delta
    let stopIndex = -1
    for (const stop of this.stop) {
      const index = this.raw.indexOf(stop)
      if (index >= 0 && (stopIndex < 0 || index < stopIndex)) stopIndex = index
    }
    if (stopIndex >= 0) {
      this.allowedLength = stopIndex
      this.stopped = true
    }
    const beforeLengthLimit = this.raw.slice(0, this.allowedLength)
    if (this.maxTokens !== undefined && estimateTokens(beforeLengthLimit) > this.maxTokens) {
      let end = beforeLengthLimit.length
      while (end > this.emittedLength && estimateTokens(beforeLengthLimit.slice(0, end)) > this.maxTokens) end -= 1
      this.allowedLength = end
      this.stopped = true
      this.lengthLimited = true
    }
    const allowed = this.raw.slice(0, this.allowedLength)
    const hold = this.stopped ? 0 : Math.max(0, ...this.stop.map(value => value.length - 1))
    const safeEnd = this.stopped ? allowed.length : Math.max(this.emittedLength, allowed.length - hold)
    const visible = allowed.slice(this.emittedLength, safeEnd)
    this.emittedLength = safeEnd
    return visible
  }

  public finish(): string {
    const allowed = this.raw.slice(0, this.allowedLength)
    const visible = allowed.slice(this.emittedLength)
    this.emittedLength = allowed.length
    return visible
  }

  public get text(): string { return this.raw.slice(0, this.allowedLength) }
  public get boundaryReached(): boolean { return this.stopped }
  public get finishReason(): 'stop' | 'length' { return this.lengthLimited ? 'length' : 'stop' }
}
