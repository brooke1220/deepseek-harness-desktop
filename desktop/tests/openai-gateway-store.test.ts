import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { OpenAIGatewaySettingsStore } from '../src/main/openai-gateway/settings'
import { OpenAIGatewayStore } from '../src/main/openai-gateway/store'

const directories: string[] = []

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'deepseek-gateway-test-'))
  directories.push(directory)
  return directory
}

describe('OpenAI gateway persistence', () => {
  it('persists encrypted settings and invalidates regenerated keys', () => {
    const path = join(temporaryDirectory(), 'settings.json')
    const codec = {
      encrypt: (value: string): Buffer => Buffer.from(value.split('').reverse().join('')),
      decrypt: (value: Buffer): string => value.toString().split('').reverse().join(''),
    }
    const first = new OpenAIGatewaySettingsStore(path, codec)
    const original = first.get().apiKey
    first.setPort(8123)
    first.setEnabled(false)
    const regenerated = first.regenerateKey().apiKey
    assert.notEqual(regenerated, original)

    const reloaded = new OpenAIGatewaySettingsStore(path, codec).get()
    assert.equal(reloaded.port, 8123)
    assert.equal(reloaded.enabled, false)
    assert.equal(reloaded.apiKey, regenerated)
  })

  it('marks interrupted Responses as failed after restart', () => {
    const path = join(temporaryDirectory(), 'gateway.sqlite')
    const first = new OpenAIGatewayStore(path)
    first.saveResponse({
      record: { id: 'resp_interrupted', created_at: Math.floor(Date.now() / 1000), status: 'in_progress' },
      events: [],
      input: [{ id: 'item_1', role: 'user', content: 'hello' }],
    })
    first.close()

    const second = new OpenAIGatewayStore(path)
    const stored = second.getResponse('resp_interrupted')
    assert.equal(stored?.record.status, 'failed')
    assert.equal((stored?.record.error as { code?: string }).code, 'server_restart')
    assert.equal(stored?.events.at(-1)?.type, 'response.failed')
    second.close()
  })

  it('tracks gateway-owned conversations separately', () => {
    const path = join(temporaryDirectory(), 'gateway.sqlite')
    const store = new OpenAIGatewayStore(path)
    store.addConversation('temporary-chat')
    assert.deepEqual(store.listConversations(), [{ id: 'temporary-chat', attempts: 0 }])
    store.recordConversationCleanupFailure('temporary-chat')
    assert.deepEqual(store.listConversations(), [{ id: 'temporary-chat', attempts: 1 }])
    store.removeConversation('temporary-chat')
    assert.deepEqual(store.listConversations(), [])
    store.close()
  })
})
