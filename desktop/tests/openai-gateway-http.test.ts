import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import type {
  AssistantMessage,
  Context,
  Model,
  Tool,
} from '../../harness/node_modules/.pnpm/node_modules/@earendil-works/pi-ai/dist/index.js'
import { stream as streamCompletions } from '../../harness/node_modules/.pnpm/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js'
import { stream as streamResponses } from '../../harness/node_modules/.pnpm/node_modules/@earendil-works/pi-ai/dist/api/openai-responses.js'
import type { AuthStatus } from '../src/shared/deepseek-chat'
import { DeepSeekRateLimitError } from '../src/main/deepseek-chat/protocol'
import { OpenAIGateway } from '../src/main/openai-gateway/gateway'
import { OpenAIGatewaySettingsStore } from '../src/main/openai-gateway/settings'
import type { OpenAIGatewayUpstream } from '../src/main/openai-gateway/types'

async function availablePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('missing test port')
  await new Promise<void>(resolve => server.close(() => resolve()))
  return address.port
}

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

function piModel<TApi extends 'openai-completions' | 'openai-responses'>(
  api: TApi,
  baseUrl: string,
): Model<TApi> {
  const common = {
    id: 'deepseek-chat',
    name: 'DeepSeek Web',
    api,
    provider: 'deepseek-web-test',
    baseUrl,
    reasoning: false,
    input: ['text'] as const,
    cost: zeroCost,
    contextWindow: 100_000,
    maxTokens: 8_192,
  }
  if (api === 'openai-completions') {
    return {
      ...common,
      api,
      compat: {
        supportsStore: false,
        supportsDeveloperRole: true,
        supportsReasoningEffort: false,
        supportsUsageInStreaming: true,
        maxTokensField: 'max_tokens',
        supportsStrictMode: false,
        supportsLongCacheRetention: false,
      },
    } as Model<TApi>
  }
  return {
    ...common,
    api,
    compat: {
      supportsDeveloperRole: true,
      supportsStrictMode: false,
      supportsLongCacheRetention: false,
    },
  } as Model<TApi>
}

const weatherTool: Tool = {
  name: 'weather',
  description: 'Look up the weather for a city',
  parameters: {
    type: 'object',
    properties: { city: { type: 'string' } },
    required: ['city'],
    additionalProperties: false,
  },
}

async function piToolRoundTrip<TApi extends 'openai-completions' | 'openai-responses'>(
  api: TApi,
  baseUrl: string,
  apiKey: string,
): Promise<AssistantMessage> {
  const model = piModel(api, baseUrl)
  const context: Context = {
    messages: [{ role: 'user', content: 'What is the weather in Paris?', timestamp: Date.now() }],
    tools: [weatherTool],
  }
  const first = await (api === 'openai-responses'
    ? streamResponses(piModel('openai-responses', baseUrl), context, { apiKey, maxRetries: 0 }).result()
    : streamCompletions(piModel('openai-completions', baseUrl), context, { apiKey, maxRetries: 0 }).result())
  const call = first.content.find(block => block.type === 'toolCall')
  assert.ok(call !== undefined && call.type === 'toolCall')
  assert.equal(call.name, 'weather')
  assert.deepEqual(call.arguments, { city: 'Paris' })
  context.messages.push(first, {
    role: 'toolResult',
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: 'text', text: 'Sunny, 24 C' }],
    isError: false,
    timestamp: Date.now(),
  })
  return await (api === 'openai-responses'
    ? streamResponses(piModel('openai-responses', baseUrl), context, { apiKey, maxRetries: 0 }).result()
    : streamCompletions(piModel('openai-completions', baseUrl), context, { apiKey, maxRetries: 0 }).result())
}

describe('OpenAI gateway HTTP compatibility', () => {
  const directory = mkdtempSync(join(tmpdir(), 'deepseek-gateway-http-'))
  let gateway: OpenAIGateway
  let baseUrl: string
  let apiKey: string
  let unavailableReason: string | undefined
  const deleted: string[] = []
  let conversation = 0
  let outputBoundaryAborts = 0

  before(async () => {
    try {
      const settings = new OpenAIGatewaySettingsStore(join(directory, 'settings.json'), {
        encrypt: value => Buffer.from(value),
        decrypt: value => value.toString(),
      })
      settings.setPort(await availablePort())
      const auth: AuthStatus = { state: 'signed-in' }
      const listeners = new Set<(status: AuthStatus) => void>()
      const upstream: OpenAIGatewayUpstream = {
      getAuthStatus: () => auth,
      subscribeAuthStatus: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      discoverModels: async () => [{ modelType: 'default', inputCharacterLimit: 400_000, thinking: true, search: true }],
      createConversation: async () => `conversation-${++conversation}`,
      deleteConversation: async id => { deleted.push(id) },
      uploadAttachment: async request => ({
        fileId: `file-${request.uploadId}`, name: request.name, mimeType: request.mimeType,
        size: request.bytes.byteLength, kind: request.mimeType.startsWith('image/') ? 'image' : 'file',
      }),
      complete: async (_id, prompt, _options, _mode, _files, signal, onDelta) => {
        signal.throwIfAborted()
        if (prompt.includes('FAIL_RATE_LIMIT')) throw new DeepSeekRateLimitError('test rate limit')
        if (prompt.includes('WAIT_FOR_CANCEL') || prompt.includes('WAIT_FOR_TIMEOUT')) {
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          })
        }
        if (prompt.includes('STOP_THEN_TOOL')) {
          onDelta({
            type: 'content',
            delta: 'visible STOP <|DSML|tool_calls><|DSML|invoke name="weather"><|DSML|arguments><![CDATA[{"city":"Paris"}]]></|DSML|arguments></|DSML|invoke></|DSML|tool_calls>',
          })
          if (signal.aborted) outputBoundaryAborts += 1
          signal.throwIfAborted()
        }
        if (prompt.includes('REASONING_LIMIT')) {
          onDelta({ type: 'reasoning', delta: 'abcdefgh' })
          if (signal.aborted) outputBoundaryAborts += 1
          signal.throwIfAborted()
        }
        onDelta({ type: 'reasoning', delta: 'Think.' })
        if (prompt.includes('"role":"tool"')) {
          onDelta({ type: 'content', delta: 'Tool result accepted' })
        } else if (prompt.includes('FUNCTION_TOOLS')) {
          onDelta({ type: 'content', delta: '<|DSML|tool_calls><|DSML|invoke name="weather"><|DSML|arguments><![CDATA[{"city":"Paris"}]]></|DSML|arguments></|DSML|invoke></|DSML|tool_calls>' })
        } else {
          onDelta({ type: 'content', delta: 'Hello from DeepSeek' })
        }
        onDelta({ type: 'done' })
      },
      }
      gateway = new OpenAIGateway({
        upstream,
        settings,
        databasePath: join(directory, 'gateway.sqlite'),
        publish: () => {},
        executionTimeoutMs: 250,
        modelDiscoveryTimeoutMs: 1_000,
      })
      await gateway.initialize()
      baseUrl = gateway.getStatus().baseUrl
      apiKey = gateway.getApiKey()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
      unavailableReason = 'environment does not permit loopback listeners'
    }
  })

  after(async () => {
    if (gateway !== undefined) await gateway.dispose()
    rmSync(directory, { recursive: true, force: true })
  })

  it('requires the installation Bearer key', async context => {
    if (unavailableReason !== undefined) { context.skip(unavailableReason); return }
    const response = await fetch(`${baseUrl}/models`)
    assert.equal(response.status, 401)
    assert.equal((await response.json() as { error: { code: string } }).error.code, 'invalid_api_key')
  })

  it('discovers deepseek-chat and feature aliases', async context => {
    if (unavailableReason !== undefined) { context.skip(unavailableReason); return }
    const response = await fetch(`${baseUrl}/models`, { headers: { authorization: `Bearer ${apiKey}` } })
    assert.equal(response.status, 200)
    const value = await response.json() as { data: Array<{ id: string }> }
    assert.ok(value.data.some(model => model.id === 'deepseek-chat'))
    assert.ok(value.data.some(model => model.id === 'deepseek-reasoner-search'))
  })

  it('returns Chat Completions streams with reasoning and terminal usage', async context => {
    if (unavailableReason !== undefined) { context.skip(unavailableReason); return }
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', stream: true, messages: [{ role: 'user', content: 'hello' }] }),
    })
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.match(text, /reasoning_content/)
    assert.match(text, /Hello from DeepSeek/)
    assert.match(text, /prompt_tokens/)
    assert.match(text, /data: \[DONE\]/)
  })

  it('aborts at stop and token boundaries without returning later tool calls', async context => {
    if (unavailableReason !== undefined) { context.skip(unavailableReason); return }
    const stopped = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        stop: 'STOP',
        messages: [{ role: 'user', content: 'STOP_THEN_TOOL' }],
        tools: [{
          type: 'function',
          function: { name: 'weather', parameters: weatherTool.parameters },
        }],
      }),
    }).then(async response => {
      assert.equal(response.status, 200)
      return await response.json() as {
        choices: Array<{ finish_reason: string; message: { content: string; tool_calls?: unknown[] } }>
      }
    })
    assert.equal(stopped.choices[0]?.finish_reason, 'stop')
    assert.equal(stopped.choices[0]?.message.content, 'visible ')
    assert.equal(stopped.choices[0]?.message.tool_calls, undefined)

    const limited = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat', max_tokens: 1,
        messages: [{ role: 'user', content: 'REASONING_LIMIT' }],
      }),
    }).then(async response => {
      assert.equal(response.status, 200)
      return await response.json() as {
        choices: Array<{ finish_reason: string; message: { reasoning_content?: string } }>
      }
    })
    assert.equal(limited.choices[0]?.finish_reason, 'length')
    assert.equal(limited.choices[0]?.message.reasoning_content, 'abcd')
    assert.equal(outputBoundaryAborts, 2)
  })

  it('preserves Responses error statuses and enforces the execution deadline', async context => {
    if (unavailableReason !== undefined) { context.skip(unavailableReason); return }
    const limited = await fetch(`${baseUrl}/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', input: 'FAIL_RATE_LIMIT' }),
    })
    assert.equal(limited.status, 429)
    assert.equal((await limited.json() as { error: { code: string } }).error.code, 'rate_limit_exceeded')

    const timedOut = await fetch(`${baseUrl}/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', input: 'WAIT_FOR_TIMEOUT' }),
    })
    assert.equal(timedOut.status, 504)
    const timeoutBody = await timedOut.json() as {
      status: string
      error: { code: string }
    }
    assert.equal(timeoutBody.status, 'failed')
    assert.equal(timeoutBody.error.code, 'gateway_timeout')
  })

  it('rejects non-object JSON bodies as invalid requests', async context => {
    if (unavailableReason !== undefined) { context.skip(unavailableReason); return }
    const response = await fetch(`${baseUrl}/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: 'null',
    })
    assert.equal(response.status, 400)
    assert.equal((await response.json() as { error: { param: string } }).error.param, 'body')
  })

  it('rejects private attachment targets before connecting', async context => {
    if (unavailableReason !== undefined) { context.skip(unavailableReason); return }
    for (const fileUrl of ['https://127.0.0.1/secret', 'https://[::ffff:7f00:1]/secret']) {
      const response = await fetch(`${baseUrl}/responses`, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek-chat',
          input: [{
            role: 'user',
            content: [{ type: 'input_file', filename: 'secret.txt', file_url: fileUrl }],
          }],
        }),
      })
      assert.equal(response.status, 400)
      assert.match((await response.json() as { error: { message: string } }).error.message, /private address/)
    }
  })

  it('returns Responses tool events and supports stored replay', async context => {
    if (unavailableReason !== undefined) { context.skip(unavailableReason); return }
    const response = await fetch(`${baseUrl}/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        stream: true,
        store: true,
        input: 'weather?',
        tools: [{
          type: 'function', name: 'weather',
          parameters: {
            type: 'object', properties: { city: { type: 'string' } },
            required: ['city'], additionalProperties: false,
          },
        }],
      }),
    })
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.match(text, /response\.function_call_arguments\.delta/)
    assert.match(text, /response\.completed/)
    assert.doesNotMatch(text, /DSML/)
    const created = /"id":"(resp_[^"]+)"/.exec(text)?.[1]
    assert.ok(created)

    const replay = await fetch(`${baseUrl}/responses/${created}?stream=true&starting_after=1`, {
      headers: { authorization: `Bearer ${apiKey}` },
    })
    assert.equal(replay.status, 200)
    const replayText = await replay.text()
    assert.match(replayText, /response\.completed/)
    assert.match(replayText, /data: \[DONE\]/)
    assert.ok(deleted.length >= 2)
  })

  it('supports pi-ai 0.82.1 tool round-trips over both OpenAI protocols', async context => {
    if (unavailableReason !== undefined) { context.skip(unavailableReason); return }
    for (const api of ['openai-responses', 'openai-completions'] as const) {
      const result = await piToolRoundTrip(api, baseUrl, apiKey)
      assert.equal(result.stopReason, 'stop')
      assert.equal(result.content.find(block => block.type === 'text')?.text, 'Tool result accepted')
    }
  })

  it('cancels background work and supports compact, input items, and deletion', async context => {
    if (unavailableReason !== undefined) { context.skip(unavailableReason); return }
    const created = await fetch(`${baseUrl}/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat', input: 'WAIT_FOR_CANCEL', background: true, store: true,
      }),
    })
    const queued = await created.json() as { id: string; status: string }
    assert.equal(queued.status, 'queued')

    const cancelledResponse = await fetch(`${baseUrl}/responses/${queued.id}/cancel`, {
      method: 'POST', headers: { authorization: `Bearer ${apiKey}` },
    })
    const cancelled = await cancelledResponse.json() as { status: string }
    assert.equal(cancelled.status, 'cancelled')

    const inputItems = await fetch(`${baseUrl}/responses/${queued.id}/input_items`, {
      headers: { authorization: `Bearer ${apiKey}` },
    }).then(async response => await response.json()) as { data: unknown[] }
    assert.equal(inputItems.data.length, 1)

    const compact = await fetch(`${baseUrl}/responses/${queued.id}/compact`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ summary: 'compact summary' }),
    }).then(async response => await response.json()) as { id: string; output_text: string }
    assert.equal(compact.output_text, 'compact summary')

    const removed = await fetch(`${baseUrl}/responses/${compact.id}`, {
      method: 'DELETE', headers: { authorization: `Bearer ${apiKey}` },
    }).then(async response => await response.json()) as { deleted: boolean }
    assert.equal(removed.deleted, true)
  })

  it('does not continue from a cancelled in-progress response', async context => {
    if (unavailableReason !== undefined) { context.skip(unavailableReason); return }
    const created = await fetch(`${baseUrl}/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat', input: 'WAIT_FOR_CANCEL', background: true, store: true,
      }),
    }).then(async response => await response.json()) as { id: string }

    const continuation = fetch(`${baseUrl}/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat', input: 'must not run', previous_response_id: created.id,
      }),
    })
    await fetch(`${baseUrl}/responses/${created.id}/cancel`, {
      method: 'POST', headers: { authorization: `Bearer ${apiKey}` },
    })
    const rejected = await continuation
    assert.equal(rejected.status, 409)
    assert.equal(
      (await rejected.json() as { error: { code: string } }).error.code,
      'previous_response_not_ready',
    )
  })
})
