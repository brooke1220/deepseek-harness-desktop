import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  assertHarnessOrigin,
  validateCursor,
  validateEditMessageRequest,
  validateId,
  validateOptions,
  validateRegenerateMessageRequest,
  validateSendRequest,
  validateSetMessageFeedbackRequest,
  validateTitle,
  validateUiState,
  validateUploadAttachmentRequest,
} from '../src/main/deepseek-chat/ipc-validation'

test('IPC origin validation accepts only the active Harness origin', () => {
  assert.doesNotThrow(() => assertHarnessOrigin(
    'http://127.0.0.1:4317/workspace?tab=chat',
    'http://127.0.0.1:4317/',
  ))
  assert.throws(() => assertHarnessOrigin(
    'http://127.0.0.1:4318/',
    'http://127.0.0.1:4317/',
  ), /非 Harness/)
  assert.throws(() => assertHarnessOrigin('https://chat.deepseek.com/', undefined), /尚未就绪/)
  assert.throws(() => assertHarnessOrigin('not a url', 'http://127.0.0.1:4317/'), /非 Harness/)
})

test('IPC validates identifiers and opaque pagination cursors independently', () => {
  assert.equal(validateId('session_Abc-123', '对话 ID'), 'session_Abc-123')
  assert.throws(() => validateId('../session', '对话 ID'), /无效/)
  assert.equal(validateCursor('cursor/current+0=='), 'cursor/current+0==')
  assert.equal(validateCursor(undefined), undefined)
  assert.throws(() => validateCursor('bad\ncursor'), /无效/)
  assert.throws(() => validateCursor('x'.repeat(513)), /无效/)
})

test('IPC validates text length, options, and UI mode', () => {
  assert.deepEqual(validateSendRequest({
    conversationId: 'session_1',
    parentMessageId: '1002',
    prompt: '  fixture prompt  ',
    options: { thinkingEnabled: true, searchEnabled: false },
    mode: 'vision',
    refFileIds: ['file_1'],
  }), {
    conversationId: 'session_1',
    parentMessageId: '1002',
    prompt: 'fixture prompt',
    options: { thinkingEnabled: true, searchEnabled: false },
    mode: 'vision',
    refFileIds: ['file_1'],
  })
  assert.throws(() => validateSendRequest({ prompt: ' ', options: {} }), /消息长度/)
  assert.throws(() => validateSendRequest({
    prompt: 'x'.repeat(100_001),
    options: { thinkingEnabled: false, searchEnabled: false },
  }), /消息长度/)
  assert.deepEqual(validateOptions({ thinkingEnabled: false, searchEnabled: true }), {
    thinkingEnabled: false,
    searchEnabled: true,
  })
  assert.deepEqual(validateEditMessageRequest({
    conversationId: 'session_1',
    messageId: '1001',
    prompt: '  edited prompt  ',
    options: { thinkingEnabled: true, searchEnabled: true },
  }), {
    conversationId: 'session_1',
    messageId: '1001',
    prompt: 'edited prompt',
    options: { thinkingEnabled: true, searchEnabled: true },
  })
  assert.deepEqual(validateRegenerateMessageRequest({
    conversationId: 'session_1',
    messageId: '1002',
    options: { thinkingEnabled: false, searchEnabled: true },
  }), {
    conversationId: 'session_1',
    messageId: '1002',
    options: { thinkingEnabled: false, searchEnabled: true },
  })
  assert.throws(() => validateRegenerateMessageRequest({
    conversationId: 'session_1',
    messageId: '../1002',
    options: { thinkingEnabled: false, searchEnabled: true },
  }), /消息 ID/)
  assert.deepEqual(validateSetMessageFeedbackRequest({
    conversationId: 'session_1',
    messageId: '1002',
    feedbackType: 'BAD',
    feedbackTag: 'nonsense',
    description: '  fixture detail  ',
  }), {
    conversationId: 'session_1',
    messageId: '1002',
    feedbackType: 'BAD',
    feedbackTag: 'nonsense',
    description: 'fixture detail',
  })
  assert.deepEqual(validateSetMessageFeedbackRequest({
    conversationId: 'session_1', messageId: '1002', feedbackType: null,
  }), {
    conversationId: 'session_1', messageId: '1002', feedbackType: null,
  })
  assert.throws(() => validateSetMessageFeedbackRequest({
    conversationId: 'session_1', messageId: '1002', feedbackType: 'MAYBE',
  }), /反馈类型/)
  assert.throws(() => validateSetMessageFeedbackRequest({
    conversationId: 'session_1', messageId: '1002', feedbackType: 'GOOD', feedbackTag: 'nonsense',
  }), /只有不喜欢/)
  assert.throws(() => validateSetMessageFeedbackRequest({
    conversationId: 'session_1', messageId: '1002', feedbackType: 'BAD', feedbackTag: '../bad',
  }), /反馈标签/)
  assert.throws(() => validateSetMessageFeedbackRequest({
    conversationId: 'session_1',
    messageId: '1002',
    feedbackType: 'BAD',
    description: 'x'.repeat(2_001),
  }), /描述过长/)
  assert.throws(() => validateOptions({ thinkingEnabled: 'yes', searchEnabled: false }), /选项/)
  const bytes = new Uint8Array([1, 2, 3]).buffer
  assert.deepEqual(validateUploadAttachmentRequest({
    uploadId: 'upload_1', name: ' fixture.txt ', mimeType: 'text/plain', bytes, mode: 'quick',
  }), {
    uploadId: 'upload_1', name: 'fixture.txt', mimeType: 'text/plain', bytes, mode: 'quick',
  })
  assert.throws(() => validateUploadAttachmentRequest({
    uploadId: 'upload_1', name: '../secret.txt', mimeType: 'text/plain', bytes, mode: 'quick',
  }), /文件名/)
  assert.throws(() => validateUploadAttachmentRequest({
    uploadId: 'upload_1', name: 'fixture.txt', mimeType: 'text/plain', bytes: new ArrayBuffer(0), mode: 'quick',
  }), /100 MB/)
  assert.equal(validateTitle('  Fixture title  '), 'Fixture title')
  assert.throws(() => validateTitle('x'.repeat(201)), /标题长度/)
  assert.deepEqual(validateUiState({ mode: 'chat', conversationId: 'session_1' }), {
    mode: 'chat',
    conversationId: 'session_1',
  })
  assert.throws(() => validateUiState({ mode: 'admin' }), /界面模式/)
})

test('preload exposes fixed chat methods without credentials or generic networking', () => {
  const preload = readFileSync(new URL('../src/preload/index.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(preload, /\bfetch\s*[:=(]/)
  assert.doesNotMatch(preload, /\bcookie\b/i)
  assert.doesNotMatch(preload, /\bauthorization\b/i)
  assert.match(preload, /removeListener\(DEEPSEEK_CHAT_IPC\.event, handler\)/)
})
