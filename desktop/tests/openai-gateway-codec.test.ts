import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildModelCatalog,
  estimateTokens,
  normalizeResponsesRequest,
  OpenAIRequestError,
  parseToolCalls,
  TextLimiter,
  ToolMarkupSieve,
  validateJsonSchema,
  validateStructuredOutput,
} from '../src/main/openai-gateway/codec'

describe('OpenAI gateway codec', () => {
  it('builds stable and feature-derived model aliases', () => {
    const catalog = buildModelCatalog([
      { modelType: 'default', inputCharacterLimit: 400_000, thinking: true, search: true },
      { modelType: 'vision', thinking: true, search: false },
    ])
    assert.deepEqual(catalog.map(model => model.id), [
      'deepseek-default',
      'deepseek-chat',
      'deepseek-reasoner',
      'deepseek-search',
      'deepseek-reasoner-search',
      'deepseek-vision',
      'deepseek-vision-reasoner',
    ])
    assert.equal(catalog.find(model => model.id === 'deepseek-chat')?.contextWindow, 100_000)
    assert.equal(catalog.find(model => model.id === 'deepseek-vision')?.vision, true)
  })

  it('serializes Responses history and complete tool schemas', () => {
    const model = buildModelCatalog([{ modelType: 'default', thinking: false, search: false }])
      .find(candidate => candidate.id === 'deepseek-chat')!
    const normalized = normalizeResponsesRequest({
      model: 'deepseek-chat',
      previous_response_id: 'resp_previous',
      stream: true,
      store: false,
      input: [
        { role: 'developer', content: [{ type: 'input_text', text: 'Be exact' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'Check weather' }] },
        { type: 'function_call', call_id: 'call_old', name: 'weather', arguments: '{"city":"Paris"}' },
        { type: 'function_call_output', call_id: 'call_old', output: 'sunny' },
      ],
      tools: [{
        type: 'function',
        name: 'weather',
        description: 'Get weather',
        parameters: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
          additionalProperties: false,
        },
      }],
      tool_choice: 'auto',
    }, model)
    assert.equal(normalized.stream, true)
    assert.match(normalized.prompt, /"required":\["city"\]/)
    assert.match(normalized.prompt, /function_call_output|sunny/)
    assert.equal(normalized.tools[0]?.name, 'weather')
    assert.equal(normalized.previousResponseId, 'resp_previous')
  })

  it('rejects controls that the web backend cannot honor', () => {
    const model = buildModelCatalog([{ modelType: 'default', thinking: false, search: false }])
      .find(candidate => candidate.id === 'deepseek-chat')!
    assert.throws(() => normalizeResponsesRequest({
      model: 'deepseek-chat', input: 'hello', temperature: 0.2,
    }, model), (error: unknown) => (
      error instanceof OpenAIRequestError && error.code === 'unsupported_parameter'
    ))
  })

  it('parses multiple DSML calls and validates their schemas', () => {
    const tools = [
      {
        name: 'weather',
        parameters: {
          type: 'object', properties: { city: { type: 'string' } },
          required: ['city'], additionalProperties: false,
        },
      },
      {
        name: 'clock',
        parameters: {
          type: 'object', properties: { zone: { type: 'string' } },
          required: ['zone'], additionalProperties: false,
        },
      },
    ]
    const parsed = parseToolCalls(`
      <|DSML|tool_calls>
      <|DSML|invoke name="weather"><|DSML|arguments><![CDATA[{"city":"Paris"}]]></|DSML|arguments></|DSML|invoke>
      <|DSML|invoke name="clock"><|DSML|arguments><![CDATA[{"zone":"UTC"}]]></|DSML|arguments></|DSML|invoke>
      </|DSML|tool_calls>
    `, tools, true)
    assert.deepEqual(parsed.calls.map(call => call.name), ['weather', 'clock'])
    assert.deepEqual(parsed.calls[0]?.arguments, { city: 'Paris' })

    assert.throws(() => parseToolCalls(`
      <|DSML|tool_calls><|DSML|invoke name="weather"><|DSML|arguments><![CDATA[{"city":3}]]></|DSML|arguments></|DSML|invoke></|DSML|tool_calls>
    `, tools, true), /schema validation/)
  })

  it('holds split tool markup without exposing it as text', () => {
    const sieve = new ToolMarkupSieve(true)
    const visible = [
      sieve.push('Before '),
      sieve.push('<|DS'),
      sieve.push('ML|tool_calls><|DSML|invoke name="x">'),
      sieve.finish().delta,
    ].join('')
    assert.equal(visible, 'Before ')
    assert.doesNotMatch(visible, /DSML|invoke/)
  })

  it('accepts a validated bare invoke without leaking its markup', () => {
    const parsed = parseToolCalls(
      '<|DSML|invoke name="weather"><|DSML|parameter name="city"><![CDATA[Paris]]></|DSML|parameter></|DSML|invoke>',
      [{
        name: 'weather',
        parameters: {
          type: 'object', properties: { city: { type: 'string' } },
          required: ['city'], additionalProperties: false,
        },
      }],
      true,
    )
    assert.equal(parsed.text, '')
    assert.deepEqual(parsed.calls[0]?.arguments, { city: 'Paris' })
  })

  it('holds stop prefixes across stream chunks', () => {
    const limiter = new TextLimiter(['END'], undefined)
    assert.equal(limiter.push('answer E'), 'answer')
    assert.equal(limiter.push('ND hidden'), ' ')
    assert.equal(limiter.finish(), '')
    assert.equal(limiter.text, 'answer ')
  })

  it('validates structured output and uses conservative token estimates', () => {
    const schema = {
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
      additionalProperties: false,
    }
    assert.deepEqual(validateJsonSchema(schema, { ok: true }), [])
    assert.throws(() => validateStructuredOutput(schema, '{"ok":"yes"}'), /Schema validation/)
    assert.ok(estimateTokens('中文内容') >= 4)
    assert.equal(estimateTokens('abcd'), 1)
  })
})
