import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import type { Session } from 'electron'
import {
  DEEPSEEK_SIGN_IN_URL,
  CompletionDecoder,
  decodeCompletionFrame,
  DeepSeekAuthError,
  DeepSeekProtocolError,
  DeepSeekRateLimitError,
  DeepSeekRequestError,
  DeepSeekStreamError,
  DeepSeekWebAdapter,
  SseDecoder,
  type DeepSeekPowChallenge,
} from '../src/main/deepseek-chat/protocol'

test('login uses the official DeepSeek sign-in entry', () => {
  assert.equal(DEEPSEEK_SIGN_IN_URL, 'https://chat.deepseek.com/sign_in')
})

interface FetchCall {
  url: string
  init: RequestInit
}

class FakeSession {
  public readonly calls: FetchCall[] = []
  public readonly responses: Array<Response | Error> = []

  public async fetch(url: string, init: RequestInit): Promise<Response> {
    this.calls.push({ url, init })
    const response = this.responses.shift()
    if (response === undefined) throw new Error('Missing fixture response')
    if (response instanceof Error) throw response
    return response
  }
}

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'))
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

const POW_CHALLENGE: DeepSeekPowChallenge = {
  algorithm: 'DeepSeekHashV1',
  challenge: '7ffc9d19b6eed96a6fca68f8ffe30ee61035d4959e4180f187bf85b356016a96',
  salt: '3bde54628ea8413fee87',
  signature: 'ce4678cf7a1290c2a7ac88c4195a5b8497e5fc4b0e8044e804f5a6f3af6fe462',
  difficulty: 144000,
  expireAt: 1775380966945,
  targetPath: '/api/v0/chat/completion',
}

const EDIT_POW_CHALLENGE: DeepSeekPowChallenge = {
  ...POW_CHALLENGE,
  targetPath: '/api/v0/chat/edit_message',
}

const UPLOAD_POW_CHALLENGE: DeepSeekPowChallenge = {
  ...POW_CHALLENGE,
  targetPath: '/api/v0/file/upload_file',
}

function powChallengeResponse(challenge: DeepSeekPowChallenge = POW_CHALLENGE): Response {
  return jsonResponse({
    code: 0,
    data: {
      biz_data: {
        challenge: {
          algorithm: challenge.algorithm,
          challenge: challenge.challenge,
          salt: challenge.salt,
          signature: challenge.signature,
          difficulty: challenge.difficulty,
          expire_at: challenge.expireAt,
          expire_after: 300000,
          target_path: challenge.targetPath,
        },
      },
    },
  })
}

function adapter(
  session: FakeSession,
  expectedChallenge: DeepSeekPowChallenge = POW_CHALLENGE,
): DeepSeekWebAdapter {
  return new DeepSeekWebAdapter(session as unknown as Session, () => ({
    authorization: 'Bearer [fixture-redacted]',
    'x-client-version': 'fixture-version',
    'x-device-id': 'fixture-device-id',
  }), async challenge => {
    assert.deepEqual(challenge, expectedChallenge)
    return 107544
  })
}

function streamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}

function streamResponseWithContentType(chunks: string[], contentType: string): Response {
  const response = streamResponse(chunks)
  return new Response(response.body, { headers: { 'content-type': contentType } })
}

test('adapter discovers only enabled DeepSeek web models and their features', async () => {
  const session = new FakeSession()
  session.responses.push(jsonResponse({
    code: 0,
    data: {
      biz_data: {
        settings: {
          model_configs: {
            value: [
              {
                model_type: 'default', enabled: true, input_character_limit: 400000,
                think_feature: {}, search_feature: {},
              },
              { model_type: 'vision', enabled: true, max_output_tokens: 8192, think_feature: {} },
              { model_type: 'disabled', enabled: false, think_feature: {}, search_feature: {} },
            ],
          },
        },
      },
    },
  }))

  assert.deepEqual(await adapter(session).listEnabledModels(), [
    {
      modelType: 'default', inputCharacterLimit: 400000,
      thinking: true, search: true,
    },
    {
      modelType: 'vision', outputTokenLimit: 8192,
      thinking: true, search: false,
    },
  ])
  assert.match(session.calls[0]!.url, /\/client\/settings\?did=fixture-device-id&scope=model$/)
})

test('adapter reports DeepSeek model discovery business failures without parser internals', async () => {
  const session = new FakeSession()
  session.responses.push(jsonResponse({
    code: 0,
    data: { biz_code: 12_345, biz_msg: 'device id is required', biz_data: null },
  }))

  await assert.rejects(
    adapter(session).listEnabledModels(),
    error => error instanceof DeepSeekProtocolError
      && /business data is unavailable \(code 12345: device id is required\)/.test(error.message)
      && !error.message.includes('not an object'),
  )
})

test('SSE decoder preserves frames across CRLF chunk boundaries', () => {
  const decoder = new SseDecoder()
  assert.deepEqual(decoder.push('event: message\r\ndata: {"p":"response/content","o":"APPEND","v":"a"}\r'), [])
  assert.deepEqual(decoder.push('\n\r\ndata: [DO'), [
    { event: 'message', data: '{"p":"response/content","o":"APPEND","v":"a"}' },
  ])
  assert.deepEqual(decoder.push('NE]\n\n'), [{ data: '[DONE]' }])
  assert.deepEqual(decoder.finish(), [])
})

test('completion decoder preserves patch state across modern DeepSeek frames', () => {
  const decoder = new CompletionDecoder()
  const frames = [
    { event: 'ready', data: '{"request_message_id":1,"response_message_id":2}' },
    { data: '{"v":{"response":{"status":"WIP","fragments":[{"type":"THINK","content":"","elapsed_secs":null}]}}}' },
    { data: '{"p":"response/fragments/-1/content","o":"APPEND","v":"rea"}' },
    { data: '{"v":"son"}' },
    { data: '{"p":"response/fragments/-1/elapsed_secs","o":"SET","v":"1.6"}' },
    { data: '{"p":"response/fragments","o":"APPEND","v":[{"type":"RESPONSE","content":""}]}' },
    { data: '{"p":"response/fragments/-1/content","o":"APPEND","v":"answer"}' },
    { data: '{"p":"response","o":"BATCH","v":[{"p":"accumulated_token_usage","v":10},{"p":"quasi_status","v":"FINISHED"}]}' },
    { data: '{"p":"response/status","v":"FINISHED"}' },
    { event: 'update_session', data: '{}' },
    { event: 'close', data: '{}' },
  ]

  assert.deepEqual(frames.flatMap(frame => decoder.push(frame)), [
    { type: 'reasoning', delta: 'rea' },
    { type: 'reasoning', delta: 'son' },
    { type: 'reasoning-duration', seconds: 1.6 },
    { type: 'content', delta: 'answer' },
    { type: 'done' },
  ])
})

test('completion decoder ignores valueless control packets and finishes on close', () => {
  const decoder = new CompletionDecoder()

  assert.deepEqual(decoder.push({
    data: '{"p":"response/has_pending_fragment","o":"SET"}',
  }), [])
  assert.deepEqual(decoder.push({ event: 'close', data: '{}' }), [{ type: 'done' }])
})

test('completion frames map text, reasoning, sources, metadata, and completion', () => {
  assert.deepEqual(decodeCompletionFrame('{"p":"response/content","o":"APPEND","v":"answer"}'), [
    { type: 'content', delta: 'answer' },
  ])
  assert.deepEqual(decodeCompletionFrame('{"p":"response/thinking_content","o":"APPEND","v":"reason"}'), [
    { type: 'reasoning', delta: 'reason' },
  ])
  assert.deepEqual(decodeCompletionFrame(JSON.stringify({
    p: 'response/search_results',
    o: 'SET',
    v: [{ title: 'Source', url: 'https://example.test', snippet: 'Snippet' }],
  })), [{
    type: 'sources',
    sources: [{ title: 'Source', url: 'https://example.test', snippet: 'Snippet' }],
  }])
  assert.deepEqual(decodeCompletionFrame('{"p":"response/message_id","o":"SET","v":"message_1"}'), [])
  assert.deepEqual(decodeCompletionFrame('{"p":"response/status","o":"SET","v":"FINISHED"}'), [
    { type: 'done' },
  ])
  assert.deepEqual(decodeCompletionFrame('{"p":"response/status","o":"SET","v":"WIP"}'), [])
  assert.deepEqual(decodeCompletionFrame('[DONE]'), [{ type: 'done' }])
})

test('completion frames reject invalid JSON and unknown protocol events', () => {
  assert.throws(() => decodeCompletionFrame('{bad json'), DeepSeekProtocolError)
  assert.throws(
    () => decodeCompletionFrame('{"p":"response/new_field","o":"SET","v":1}'),
    /unsupported completion event/,
  )
  assert.throws(
    () => decodeCompletionFrame('{"p":"response/status","o":"SET","v":"FAILED"}'),
    DeepSeekStreamError,
  )
  assert.throws(
    () => decodeCompletionFrame('{"p":"response/status","o":"SET","v":"NEW_STATUS"}'),
    /unsupported completion status/,
  )

  const decoder = new CompletionDecoder()
  decoder.push({ data: '{"v":{"response":{"fragments":[{"type":"THINK","content":""}]}}}' })
  assert.deepEqual(decoder.push({
    data: '{"p":"response/fragments/-1/elapsed_secs","o":"SET","v":{"seconds":1}}',
  }), [])
})

test('adapter maps auth, paginated conversations, history, creation, rename, and deletion', async () => {
  const session = new FakeSession()
  session.responses.push(
    jsonResponse(fixture('auth')),
    jsonResponse(fixture('conversations')),
    jsonResponse(fixture('history')),
    jsonResponse(fixture('create')),
    jsonResponse(fixture('mutation')),
    jsonResponse(fixture('mutation')),
  )
  const client = adapter(session)

  await client.validateAuth()
  const page = await client.listConversations('cursor/current+0==')
  assert.deepEqual(page.items.map(item => item.id), ['session_newer', 'session_older'])
  assert.equal(page.nextCursor, 'cursor/next+1==')

  const fetched = await client.getConversation('session_newer')
  const detail = fetched.detail
  assert.equal(detail.title, 'Fixture history')
  assert.equal(detail.messages[0]?.id, '1001')
  assert.equal(detail.messages[0]?.role, 'user')
  assert.deepEqual(detail.messages[0]?.attachments, [{
    id: 'file_fixture',
    fileId: 'file_fixture',
    name: 'notes.txt',
    mimeType: 'text/plain',
    size: 321,
    kind: 'file',
  }])
  assert.deepEqual(detail.messages[1], {
    id: '1002',
    role: 'assistant',
    content: '[fixture assistant text]',
    reasoning: '[fixture reasoning]',
    reasoningDurationSeconds: 13,
    sources: [{
      title: 'Fixture source',
      url: 'https://example.test/source',
      snippet: 'Fixture snippet',
    }],
    status: 'complete',
  })
  assert.deepEqual(detail.messages[2], {
    id: '1003',
    role: 'assistant',
    content: '[fixture template response]',
    status: 'complete',
  })
  assert.equal(fetched.lastMessageId, 1003)

  const created = await client.createConversation()
  assert.equal(created.id, 'session_created')
  assert.equal(created.title, '新对话')
  await client.renameConversation('session_created', 'Fixture renamed')
  await client.deleteConversation('session_created')

  assert.match(session.calls[1]?.url ?? '', /cursor=cursor%2Fcurrent%2B0%3D%3D/)
  assert.match(session.calls[2]?.url ?? '', /\/chat\/history_messages\?chat_session_id=session_newer$/)
  assert.doesNotMatch(session.calls[2]?.url ?? '', /cache_version/)
  assert.deepEqual(JSON.parse(String(session.calls[3]?.init.body)), { character_id: null })
  assert.deepEqual(JSON.parse(String(session.calls[4]?.init.body)), {
    chat_session_id: 'session_created',
    title: 'Fixture renamed',
  })
  assert.deepEqual(JSON.parse(String(session.calls[5]?.init.body)), { chat_session_id: 'session_created' })
  const headers = session.calls[0]?.init.headers as Record<string, string>
  assert.equal(headers.authorization, 'Bearer [fixture-redacted]')
  assert.equal(headers.cookie, undefined)
})

test('adapter projects the newest history branch and preserves all sibling messages', async () => {
  const session = new FakeSession()
  session.responses.push(jsonResponse({
    code: 0,
    data: {
      biz_data: {
        chat_session: { id: 'session_branches', title: 'Fixture branches' },
        chat_messages: [
          { message_id: 1, parent_id: null, role: 'USER', content: 'Initial question' },
          { message_id: 2, parent_id: 1, role: 'ASSISTANT', content: 'Initial answer' },
          { message_id: 3, parent_id: 2, role: 'USER', content: 'Old follow-up' },
          { message_id: 4, parent_id: 3, role: 'ASSISTANT', content: 'Old branch answer' },
          { message_id: 5, parent_id: 2, role: 'USER', content: 'Edited follow-up' },
          { message_id: 6, parent_id: 5, role: 'ASSISTANT', content: 'First answer' },
          { message_id: 7, parent_id: 5, role: 'ASSISTANT', content: 'Regenerated answer' },
        ],
      },
    },
  }))

  const fetched = await adapter(session).getConversation('session_branches')

  assert.deepEqual(fetched.detail.messages.map(message => ({
    id: message.id,
    parentId: message.parentId,
    branchIndex: message.branchIndex,
    branchCount: message.branchCount,
  })), [
    { id: '1', parentId: null, branchIndex: 1, branchCount: 1 },
    { id: '2', parentId: '1', branchIndex: 1, branchCount: 1 },
    { id: '5', parentId: '2', branchIndex: 2, branchCount: 2 },
    { id: '7', parentId: '5', branchIndex: 2, branchCount: 2 },
  ])
  assert.equal(fetched.detail.messageTree?.length, 7)
  assert.equal(fetched.lastMessageId, 7)
})

test('adapter rejects malformed parent-linked message trees', async () => {
  const cases = [
    {
      label: 'missing parent',
      messages: [
        { message_id: 1, parent_id: 999, role: 'USER', content: 'Question' },
      ],
      pattern: /missing parent/,
    },
    {
      label: 'duplicate id',
      messages: [
        { message_id: 1, parent_id: null, role: 'USER', content: 'First question' },
        { message_id: 1, parent_id: null, role: 'USER', content: 'Second question' },
      ],
      pattern: /duplicate id/,
    },
    {
      label: 'parent cycle',
      messages: [
        { message_id: 1, parent_id: 2, role: 'USER', content: 'First question' },
        { message_id: 2, parent_id: 1, role: 'USER', content: 'Second question' },
      ],
      pattern: /parent cycle/,
    },
  ] as const

  for (const fixtureCase of cases) {
    const session = new FakeSession()
    session.responses.push(jsonResponse({
      code: 0,
      data: {
        biz_data: {
          chat_session: { id: `session_${fixtureCase.label}`, title: 'Malformed tree' },
          chat_messages: fixtureCase.messages,
        },
      },
    }))
    await assert.rejects(
      adapter(session).getConversation('session_malformed'),
      error => error instanceof DeepSeekProtocolError && fixtureCase.pattern.test(error.message),
      fixtureCase.label,
    )
  }
})

test('adapter sends a fixed completion request and parses chunked SSE', async () => {
  const session = new FakeSession()
  session.responses.push(
    powChallengeResponse(),
    streamResponse([
      'data: {"p":"response/thinking_content","o":"APPEND","v":"rea',
      'son"}\r\n\r\ndata: {"p":"response/content","o":"APPEND","v":"ans',
      'wer"}\n\ndata: {"p":"response/search_results","o":"SET","v":[{"title":"Source","url":"https://example.test"}]}\n\n',
      'data: [DONE]\n\n',
    ]),
  )
  const events: unknown[] = []
  await adapter(session).complete(
    'session_1',
    1002,
    '[fixture prompt]',
    { thinkingEnabled: true, searchEnabled: true },
    'quick',
    ['file_fixture'],
    new AbortController().signal,
    event => events.push(event),
  )
  assert.deepEqual(events, [
    { type: 'reasoning', delta: 'reason' },
    { type: 'content', delta: 'answer' },
    { type: 'sources', sources: [{ title: 'Source', url: 'https://example.test' }] },
    { type: 'done' },
  ])
  assert.deepEqual(JSON.parse(String(session.calls[0]?.init.body)), {
    target_path: '/api/v0/chat/completion',
  })
  assert.deepEqual(JSON.parse(String(session.calls[1]?.init.body)), {
    chat_session_id: 'session_1',
    parent_message_id: 1002,
    model_type: null,
    prompt: '[fixture prompt]',
    ref_file_ids: ['file_fixture'],
    thinking_enabled: true,
    search_enabled: true,
    action: null,
    preempt: false,
  })
  const headers = session.calls[1]?.init.headers as Record<string, string>
  const challengeHeaders = session.calls[0]?.init.headers as Record<string, string>
  assert.equal(challengeHeaders['x-ds-pow-response'], undefined)
  assert.deepEqual(
    JSON.parse(Buffer.from(headers['x-ds-pow-response'] ?? '', 'base64').toString('utf8')),
    {
      algorithm: POW_CHALLENGE.algorithm,
      challenge: POW_CHALLENGE.challenge,
      salt: POW_CHALLENGE.salt,
      answer: 107544,
      signature: POW_CHALLENGE.signature,
      target_path: POW_CHALLENGE.targetPath,
    },
  )
})

test('adapter preserves a dynamically discovered raw model_type for gateway requests', async () => {
  const session = new FakeSession()
  session.responses.push(powChallengeResponse(), streamResponse(['data: [DONE]\n\n']))
  const events: unknown[] = []
  await adapter(session).completeWithModelType(
    'session_dynamic',
    null,
    '[fixture prompt]',
    { thinkingEnabled: false, searchEnabled: false },
    'future-model-type',
    [],
    new AbortController().signal,
    event => events.push(event),
  )
  assert.deepEqual(events, [{ type: 'done' }])
  assert.equal(JSON.parse(String(session.calls[1]?.init.body)).model_type, 'future-model-type')
})

test('adapter parses stateful fragment patches from the modern completion stream', async () => {
  const session = new FakeSession()
  session.responses.push(
    powChallengeResponse(),
    streamResponse([
      'event: ready\ndata: {"request_message_id":1,"response_message_id":2}\n\n',
      'data: {"v":{"response":{"status":"WIP","fragments":[{"type":"THINK","content":""}]}}}\n\n',
      'data: {"p":"response/fragments/-1/content","o":"APPEND","v":"rea"}\n\n',
      'data: {"v":"son"}\n\n',
      'data: {"p":"response/fragments/-1/elapsed_secs","o":"SET","v":1.6}\n\n',
      'data: {"p":"response/fragments","o":"APPEND","v":[{"type":"RESPONSE","content":""}]}\n\n',
      'data: {"p":"response/fragments/-1/content","o":"APPEND","v":"answer"}\n\n',
      'data: {"p":"response/status","o":"SET","v":"FINISHED"}\n\n',
    ]),
  )
  const events: unknown[] = []

  await adapter(session).complete(
    'session_1',
    null,
    '[fixture prompt]',
    { thinkingEnabled: true, searchEnabled: true },
    'expert',
    [],
    new AbortController().signal,
    event => events.push(event),
  )

  assert.deepEqual(events, [
    { type: 'reasoning', delta: 'rea' },
    { type: 'reasoning', delta: 'son' },
    { type: 'reasoning-duration', seconds: 1.6 },
    { type: 'content', delta: 'answer' },
    { type: 'done' },
  ])
  assert.equal(JSON.parse(String(session.calls[1]?.init.body)).model_type, 'expert')
  assert.deepEqual(JSON.parse(String(session.calls[1]?.init.body)).ref_file_ids, [])
})

test('adapter uploads documents and forks images for vision before polling', async () => {
  const documentSession = new FakeSession()
  documentSession.responses.push(
    powChallengeResponse(UPLOAD_POW_CHALLENGE),
    jsonResponse({ code: 0, data: { biz_data: { id: 'file_document', status: 'PENDING' } } }),
    jsonResponse({
      code: 0,
      data: { biz_data: { files: [{ id: 'file_document', status: 'SUCCESS' }] } },
    }),
  )
  const document = await adapter(documentSession, UPLOAD_POW_CHALLENGE).uploadAttachment({
    uploadId: 'upload_document',
    name: 'notes.txt',
    mimeType: 'text/plain',
    bytes: new TextEncoder().encode('fixture').buffer,
    mode: 'quick',
  }, new AbortController().signal)
  assert.deepEqual(document, {
    fileId: 'file_document',
    name: 'notes.txt',
    mimeType: 'text/plain',
    size: 7,
    kind: 'file',
  })
  assert.match(documentSession.calls[1]?.url ?? '', /\/file\/upload_file$/)
  assert.ok(documentSession.calls[1]?.init.body instanceof FormData)
  assert.equal((documentSession.calls[1]?.init.headers as Record<string, string>)['content-type'], undefined)
  assert.match(documentSession.calls[2]?.url ?? '', /\/file\/fetch_files\?file_ids=file_document$/)

  const completedSession = new FakeSession()
  completedSession.responses.push(
    powChallengeResponse(UPLOAD_POW_CHALLENGE),
    jsonResponse({ code: 0, data: { biz_data: { id: 'file_completed', status: 'SUCCESS' } } }),
  )
  const completed = await adapter(completedSession, UPLOAD_POW_CHALLENGE).uploadAttachment({
    uploadId: 'upload_completed',
    name: 'completed.txt',
    mimeType: 'text/plain',
    bytes: new TextEncoder().encode('complete').buffer,
    mode: 'quick',
  }, new AbortController().signal)
  assert.equal(completed.fileId, 'file_completed')
  assert.equal(completedSession.calls.length, 2)

  const quickImageSession = new FakeSession()
  quickImageSession.responses.push(
    powChallengeResponse(UPLOAD_POW_CHALLENGE),
    jsonResponse({ code: 0, data: { biz_data: { id: 'file_quick_image', status: 'PENDING' } } }),
    jsonResponse({
      code: 0,
      data: { biz_data: { files: [{ id: 'file_quick_image', status: 'CONTENT_EMPTY' }] } },
    }),
  )
  await assert.rejects(
    adapter(quickImageSession, UPLOAD_POW_CHALLENGE).uploadAttachment({
      uploadId: 'upload_quick_image',
      name: 'quick-image.png',
      mimeType: 'image/png',
      bytes: new Uint8Array([1, 2, 3]).buffer,
      mode: 'quick',
    }, new AbortController().signal),
    /\u672a\u63d0\u53d6\u5230\u6587\u5b57/,
  )
  assert.equal(quickImageSession.calls.length, 3)
  assert.match(quickImageSession.calls[2]?.url ?? '', /\/file\/fetch_files\?file_ids=file_quick_image$/)

  const imageSession = new FakeSession()
  imageSession.responses.push(
    powChallengeResponse(UPLOAD_POW_CHALLENGE),
    jsonResponse({ code: 0, data: { biz_data: { id: 'file_source', status: 'PENDING' } } }),
    jsonResponse({ code: 0, data: { biz_data: { id: 'file_vision' } } }),
    jsonResponse({
      code: 0,
      data: { biz_data: { files: [{ id: 'file_vision', status: 'COMPLETED' }] } },
    }),
  )
  const image = await adapter(imageSession, UPLOAD_POW_CHALLENGE).uploadAttachment({
    uploadId: 'upload_image',
    name: 'image.png',
    mimeType: 'image/png',
    bytes: new Uint8Array([1, 2, 3]).buffer,
    mode: 'vision',
  }, new AbortController().signal)
  assert.equal(image.fileId, 'file_vision')
  assert.equal(image.kind, 'image')
  assert.match(imageSession.calls[2]?.url ?? '', /\/file\/fork_file_task$/)
  assert.deepEqual(JSON.parse(String(imageSession.calls[2]?.init.body)), {
    file_id: 'file_source',
    to_model_type: 'vision',
  })
  await assert.rejects(
    adapter(new FakeSession(), UPLOAD_POW_CHALLENGE).uploadAttachment({
      uploadId: 'upload_blocked',
      name: 'blocked.txt',
      mimeType: 'text/plain',
      bytes: new Uint8Array([1]).buffer,
      mode: 'expert',
    }, new AbortController().signal),
    /专家模式/,
  )
})

test('adapter aborts upload polling without waiting for the next interval', async () => {
  const session = new FakeSession()
  session.responses.push(
    powChallengeResponse(UPLOAD_POW_CHALLENGE),
    jsonResponse({ code: 0, data: { biz_data: { id: 'file_pending' } } }),
    jsonResponse({
      code: 0,
      data: { biz_data: { files: [{ id: 'file_pending', status: 'PENDING' }] } },
    }),
  )
  const abort = new AbortController()
  const uploading = adapter(session, UPLOAD_POW_CHALLENGE).uploadAttachment({
    uploadId: 'upload_pending',
    name: 'pending.txt',
    mimeType: 'text/plain',
    bytes: new Uint8Array([1]).buffer,
    mode: 'quick',
  }, abort.signal)
  await new Promise<void>(resolve => { setImmediate(resolve) })
  assert.equal(session.calls.length, 3)
  assert.equal(session.calls.every(call => call.init.signal === abort.signal), true)

  abort.abort()

  await assert.rejects(uploading, { name: 'AbortError' })
})

test('adapter edits an existing user message through the official streaming endpoint', async () => {
  const session = new FakeSession()
  session.responses.push(
    powChallengeResponse(EDIT_POW_CHALLENGE),
    streamResponse([
      'data: {"p":"response/content","o":"APPEND","v":"replacement"}\n\n',
      'data: {"p":"response/status","o":"SET","v":"FINISHED"}\n\n',
    ]),
  )
  const events: unknown[] = []

  await adapter(session, EDIT_POW_CHALLENGE).editMessage(
    'session_1',
    1001,
    'Edited question',
    { thinkingEnabled: true, searchEnabled: false },
    undefined,
    new AbortController().signal,
    event => events.push(event),
  )

  assert.deepEqual(JSON.parse(String(session.calls[0]?.init.body)), {
    target_path: '/api/v0/chat/edit_message',
  })
  assert.match(session.calls[1]?.url ?? '', /\/chat\/edit_message$/)
  assert.deepEqual(JSON.parse(String(session.calls[1]?.init.body)), {
    chat_session_id: 'session_1',
    message_id: 1001,
    prompt: 'Edited question',
    search_enabled: false,
    thinking_enabled: true,
  })
  assert.deepEqual(events, [
    { type: 'content', delta: 'replacement' },
    { type: 'done' },
  ])
  const headers = session.calls[1]?.init.headers as Record<string, string>
  assert.equal(
    JSON.parse(Buffer.from(headers['x-ds-pow-response'] ?? '', 'base64').toString('utf8')).target_path,
    '/api/v0/chat/edit_message',
  )
})

test('adapter recognizes historical images and loads the official signed preview URL', async () => {
  const session = new FakeSession()
  session.responses.push(jsonResponse({
    code: 0,
    data: {
      biz_data: {
        chat_session: { id: 'session_image', title: 'Image fixture' },
        chat_messages: [{
          message_id: 1,
          role: 'USER',
          fragments: [
            {
              type: 'FILE',
              state: 'signed preview state',
              content: {
                id: 'file_image',
                file_name: 'image.png',
                file_size: 38_000,
              },
            },
            { type: 'REQUEST', content: 'Describe this image' },
          ],
        }],
      },
    },
  }))
  const client = adapter(session)
  const fetched = await client.getConversation('session_image')
  const attachment = fetched.detail.messages[0]?.attachments?.[0]
  assert.equal(attachment?.kind, 'image')
  assert.equal(attachment?.mimeType, 'image/png')
  const previewUrl = new URL(attachment?.previewUrl ?? '')
  assert.equal(previewUrl.origin, 'https://files.deepseeksvc.com')
  assert.equal(previewUrl.searchParams.get('file_id'), 'file_image')
  assert.equal(previewUrl.searchParams.get('state'), 'signed preview state')
  assert.equal(previewUrl.searchParams.get('ty'), 'p')

  session.responses.push(new Response(new Uint8Array([137, 80, 78, 71]), {
    headers: { 'content-type': 'image/png', 'content-length': '4' },
  }))
  const preview = await client.getAttachmentPreview('file_image')
  assert.equal(preview.mimeType, 'image/png')
  assert.equal(preview.bytes.byteLength, 4)
  assert.equal(session.calls[1]?.url, previewUrl.toString())
})

test('adapter builds a signed preview URL from fetch_files metadata', async () => {
  const session = new FakeSession()
  session.responses.push(
    jsonResponse({
      code: 0,
      data: {
        biz_data: {
          files: [{
            id: 'file_fetched_image',
            file_name: 'fetched.png',
            file_size: 4,
            signed_path: '/file?file_id=file_fetched_image&state=fetched%20signed%20state',
          }],
        },
      },
    }),
    new Response(new Uint8Array([137, 80, 78, 71]), {
      headers: { 'content-type': 'image/png', 'content-length': '4' },
    }),
  )
  const preview = await adapter(session).getAttachmentPreview('file_fetched_image')

  assert.equal(preview.mimeType, 'image/png')
  const sourceUrl = new URL(session.calls[1]?.url ?? '')
  assert.equal(sourceUrl.origin, 'https://files.deepseeksvc.com')
  assert.equal(sourceUrl.searchParams.get('file_id'), 'file_fetched_image')
  assert.equal(sourceUrl.searchParams.get('state'), 'fetched signed state')
  assert.equal(sourceUrl.searchParams.get('ty'), 'p')
})

test('adapter downloads signed text attachment previews without image-only negotiation', async () => {
  const session = new FakeSession()
  session.responses.push(
    jsonResponse({
      code: 0,
      data: {
        biz_data: {
          files: [{
            id: 'file_script',
            file_name: 'AudioSet.js',
            file_size: 24,
            signed_path: '/file?file_id=file_script&state=script%20preview%20state&ty=r',
          }],
        },
      },
    }),
    new Response('export const fixture = true', {
      headers: { 'content-type': 'text/javascript', 'content-length': '27' },
    }),
  )

  const preview = await adapter(session).getAttachmentPreview('file_script')

  assert.equal(preview.mimeType, 'text/javascript')
  assert.equal(new TextDecoder().decode(preview.bytes), 'export const fixture = true')
  assert.equal(new Headers(session.calls[1]?.init.headers).get('accept'), '*/*')
  const sourceUrl = new URL(session.calls[1]?.url ?? '')
  assert.equal(sourceUrl.searchParams.get('ty'), 'r')
})

test('adapter regenerates an assistant message with the official payload and completion PoW target', async () => {
  const session = new FakeSession()
  session.responses.push(
    powChallengeResponse(),
    streamResponse([
      'data: {"p":"response/content","o":"APPEND","v":"regenerated"}\n\n',
      'data: {"p":"response/status","o":"SET","v":"FINISHED"}\n\n',
    ]),
  )
  const events: unknown[] = []

  await adapter(session).regenerateMessage(
    'session_1',
    1002,
    { thinkingEnabled: false, searchEnabled: true },
    new AbortController().signal,
    event => events.push(event),
  )

  assert.deepEqual(JSON.parse(String(session.calls[0]?.init.body)), {
    target_path: '/api/v0/chat/completion',
  })
  assert.match(session.calls[1]?.url ?? '', /\/chat\/regenerate$/)
  assert.deepEqual(JSON.parse(String(session.calls[1]?.init.body)), {
    chat_session_id: 'session_1',
    child_message_id: 1002,
    search_enabled: true,
    thinking_enabled: false,
    user_options: null,
  })
  assert.deepEqual(events, [
    { type: 'content', delta: 'regenerated' },
    { type: 'done' },
  ])
  const headers = session.calls[1]?.init.headers as Record<string, string>
  assert.equal(
    JSON.parse(Buffer.from(headers['x-ds-pow-response'] ?? '', 'base64').toString('utf8')).target_path,
    '/api/v0/chat/completion',
  )
})

test('adapter rejects an unsupported PoW challenge before completion', async () => {
  const session = new FakeSession()
  session.responses.push(jsonResponse({
    code: 0,
    data: {
      biz_data: {
        challenge: {
          algorithm: 'DeepSeekHashV2',
          challenge: POW_CHALLENGE.challenge,
          salt: POW_CHALLENGE.salt,
          signature: POW_CHALLENGE.signature,
          difficulty: POW_CHALLENGE.difficulty,
          expire_at: POW_CHALLENGE.expireAt,
          target_path: POW_CHALLENGE.targetPath,
        },
      },
    },
  }))

  await assert.rejects(
    adapter(session).complete(
      'session_1',
      1002,
      '[fixture prompt]',
      { thinkingEnabled: false, searchEnabled: false },
      'quick',
      [],
      new AbortController().signal,
      () => {},
    ),
    /unsupported PoW algorithm/,
  )
  assert.equal(session.calls.length, 1)
})

test('adapter accepts compatible mislabeled completion streams and parses JSON errors', async () => {
  const mislabeled = new FakeSession()
  mislabeled.responses.push(
    powChallengeResponse(),
    streamResponseWithContentType([
      'data: {"p":"response/content","o":"APPEND","v":"answer"}\n\n',
      'data: [DONE]\n\n',
    ], 'text/plain; charset=utf-8'),
  )
  const events: unknown[] = []
  await adapter(mislabeled).complete(
    'session_1',
    1002,
    '[fixture prompt]',
    { thinkingEnabled: false, searchEnabled: false },
    'quick',
    [],
    new AbortController().signal,
    event => events.push(event),
  )
  assert.deepEqual(events, [
    { type: 'content', delta: 'answer' },
    { type: 'done' },
  ])

  const rejected = new FakeSession()
  rejected.responses.push(
    powChallengeResponse(),
    jsonResponse({ code: 400, msg: 'fixture completion rejected' }),
  )
  await assert.rejects(
    adapter(rejected).complete(
      'session_1',
      1002,
      '[fixture prompt]',
      { thinkingEnabled: false, searchEnabled: false },
      'quick',
      [],
      new AbortController().signal,
      () => {},
    ),
    error => error instanceof DeepSeekRequestError
      && error.status === 400
      && error.message.includes('fixture completion rejected'),
  )
})

test('adapter rejects a completion stream that closes without an explicit terminal event', async () => {
  const session = new FakeSession()
  session.responses.push(
    powChallengeResponse(),
    streamResponse([
      'data: {"p":"response/content","o":"APPEND","v":"partial"}\n\n',
    ]),
  )
  const events: unknown[] = []
  await assert.rejects(
    adapter(session).complete(
      'session_1',
      1002,
      '[fixture prompt]',
      { thinkingEnabled: false, searchEnabled: false },
      'quick',
      [],
      new AbortController().signal,
      event => events.push(event),
    ),
    DeepSeekStreamError,
  )
  assert.deepEqual(events, [{ type: 'content', delta: 'partial' }])
})

test('adapter preserves string wire message IDs for compatible accounts', async () => {
  const session = new FakeSession()
  session.responses.push(jsonResponse({
    code: 0,
    data: {
      biz_data: {
        chat_session: { id: 'session_1', title: 'String IDs' },
        chat_messages: [{ message_id: 'message_1', role: 'USER', content: '[fixture text]' }],
      },
    },
  }))

  const fetched = await adapter(session).getConversation('session_1')
  assert.equal(fetched.detail.messages[0]?.id, 'message_1')
  assert.equal(fetched.lastMessageId, 'message_1')
})

test('adapter sends mutually exclusive message feedback payloads', async () => {
  const session = new FakeSession()
  session.responses.push(
    jsonResponse({ code: 0, data: { biz_data: {} } }),
    jsonResponse({ code: 0, data: { biz_data: {} } }),
    jsonResponse({ code: 0, data: { biz_data: {} } }),
  )
  const client = adapter(session)

  await client.setMessageFeedback('session_1', 2, 'GOOD')
  await client.setMessageFeedback('session_1', 2, 'BAD', 'nonsense', 'fixture detail')
  await client.setMessageFeedback('session_1', 2, null)

  assert.deepEqual(session.calls.map(call => ({
    url: call.url,
    method: call.init.method,
    body: JSON.parse(String(call.init.body)),
  })), [
    {
      url: 'https://chat.deepseek.com/api/v0/chat/message_feedback',
      method: 'POST',
      body: { chat_session_id: 'session_1', message_id: 2, feedback_type: 'GOOD' },
    },
    {
      url: 'https://chat.deepseek.com/api/v0/chat/message_feedback',
      method: 'POST',
      body: {
        chat_session_id: 'session_1',
        message_id: 2,
        feedback_type: 'BAD',
        feedback_tag: 'nonsense',
        description: 'fixture detail',
      },
    },
    {
      url: 'https://chat.deepseek.com/api/v0/chat/message_feedback',
      method: 'POST',
      body: { chat_session_id: 'session_1', message_id: 2, feedback_type: null },
    },
  ])
})

test('adapter restores supported historical feedback and rejects unknown values', async () => {
  const session = new FakeSession()
  session.responses.push(jsonResponse({
    code: 0,
    data: {
      biz_data: {
        chat_session: { id: 'session_1', title: 'Feedback' },
        chat_messages: [{
          message_id: 2,
          role: 'ASSISTANT',
          content: 'Fixture answer',
          feedback_type: 'GOOD',
        }],
      },
    },
  }))
  const fetched = await adapter(session).getConversation('session_1')
  assert.equal(fetched.detail.messages[0]?.feedback, 'GOOD')

  const changed = new FakeSession()
  changed.responses.push(jsonResponse({
    code: 0,
    data: {
      biz_data: {
        chat_session: { id: 'session_1', title: 'Feedback' },
        chat_messages: [{
          message_id: 2,
          role: 'ASSISTANT',
          content: 'Fixture answer',
          feedback_type: 'UNKNOWN',
        }],
      },
    },
  }))
  await assert.rejects(
    adapter(changed).getConversation('session_1'),
    /feedback_type is unsupported/,
  )
})

test('adapter classifies HTTP and envelope failures without exposing response bodies', async () => {
  const unauthorized = new FakeSession()
  unauthorized.responses.push(jsonResponse({}, 401))
  await assert.rejects(adapter(unauthorized).validateAuth(), DeepSeekAuthError)

  const forbidden = new FakeSession()
  forbidden.responses.push(jsonResponse({}, 403))
  await assert.rejects(
    adapter(forbidden).validateAuth(),
    error => error instanceof DeepSeekRequestError && error.status === 403,
  )

  const badRequest = new FakeSession()
  badRequest.responses.push(jsonResponse({ code: 400, msg: 'invalid history parameter' }, 400))
  await assert.rejects(
    adapter(badRequest).getConversation('session_1'),
    error => error instanceof DeepSeekRequestError
      && error.status === 400
      && error.message.includes('invalid history parameter'),
  )

  const privateBody = new FakeSession()
  privateBody.responses.push(jsonResponse({ prompt: '[fixture private body]' }, 400))
  await assert.rejects(
    adapter(privateBody).getConversation('session_1'),
    error => error instanceof DeepSeekRequestError
      && !error.message.includes('[fixture private body]'),
  )

  const limited = new FakeSession()
  limited.responses.push(jsonResponse({}, 429))
  await assert.rejects(adapter(limited).validateAuth(), DeepSeekRateLimitError)

  const envelopeLimited = new FakeSession()
  envelopeLimited.responses.push(jsonResponse({ code: 429, msg: 'fixture limit' }))
  await assert.rejects(adapter(envelopeLimited).validateAuth(), DeepSeekRateLimitError)

  const offline = new FakeSession()
  offline.responses.push(new Error('fixture offline'))
  await assert.rejects(adapter(offline).listConversations(), /fixture offline/)
})

test('adapter rejects invalid JSON, content types, and changed response fields', async () => {
  const invalidJson = new FakeSession()
  invalidJson.responses.push(new Response('{bad', { headers: { 'content-type': 'application/json' } }))
  await assert.rejects(adapter(invalidJson).validateAuth(), DeepSeekProtocolError)

  const html = new FakeSession()
  html.responses.push(new Response('<html></html>', { headers: { 'content-type': 'text/html' } }))
  await assert.rejects(adapter(html).validateAuth(), DeepSeekProtocolError)

  const missingIdentity = new FakeSession()
  missingIdentity.responses.push(jsonResponse({ code: 0, data: { biz_data: {} } }))
  await assert.rejects(adapter(missingIdentity).validateAuth(), /current user.id is not a string/)

  const changed = new FakeSession()
  changed.responses.push(jsonResponse({ code: 0, data: { biz_data: { messages: [] } } }))
  await assert.rejects(adapter(changed).getConversation('session_1'), /chat_messages is not an array/)
})
