import { chmodSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { StoredGatewayResponse } from './types'

const RETENTION_SECONDS = 30 * 24 * 60 * 60
const MAX_RESPONSES = 1_000

interface ResponseRow {
  id: string
  record_json: string
  events_json: string
  input_json: string
}

interface ConversationRow {
  id: string
  attempts: number
}

export class OpenAIGatewayStore {
  private readonly database: DatabaseSync

  public constructor(path: string) {
    this.database = new DatabaseSync(path)
    try { chmodSync(path, 0o600) } catch {}
    this.database.exec(`
      PRAGMA journal_mode = DELETE;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS responses (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        record_json TEXT NOT NULL,
        events_json TEXT NOT NULL,
        input_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS responses_created_at ON responses(created_at DESC);
      CREATE TABLE IF NOT EXISTS gateway_conversations (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        last_attempt_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0
      );
    `)
    this.markInterruptedResponses()
    this.prune()
  }

  public close(): void {
    this.database.close()
  }

  public saveResponse(value: StoredGatewayResponse): void {
    const id = String(value.record.id)
    const createdAt = Number(value.record.created_at) || Math.floor(Date.now() / 1000)
    const status = typeof value.record.status === 'string' ? value.record.status : 'completed'
    this.database.prepare(`
      INSERT INTO responses (id, created_at, status, record_json, events_json, input_json)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        created_at = excluded.created_at,
        status = excluded.status,
        record_json = excluded.record_json,
        events_json = excluded.events_json,
        input_json = excluded.input_json
    `).run(
      id,
      createdAt,
      status,
      JSON.stringify(value.record),
      JSON.stringify(value.events),
      JSON.stringify(value.input),
    )
    this.prune()
  }

  public getResponse(id: string): StoredGatewayResponse | undefined {
    const row = this.database.prepare(
      'SELECT id, record_json, events_json, input_json FROM responses WHERE id = ?',
    ).get(id) as unknown as ResponseRow | undefined
    if (row === undefined) return undefined
    return {
      record: JSON.parse(row.record_json) as Record<string, unknown>,
      events: JSON.parse(row.events_json) as Array<Record<string, unknown>>,
      input: JSON.parse(row.input_json) as Array<Record<string, unknown>>,
    }
  }

  public deleteResponse(id: string): boolean {
    return Number(this.database.prepare('DELETE FROM responses WHERE id = ?').run(id).changes) > 0
  }

  public addConversation(id: string): void {
    const now = Math.floor(Date.now() / 1000)
    this.database.prepare(`
      INSERT INTO gateway_conversations (id, created_at, last_attempt_at, attempts)
      VALUES (?, ?, ?, 0)
      ON CONFLICT(id) DO NOTHING
    `).run(id, now, now)
  }

  public removeConversation(id: string): void {
    this.database.prepare('DELETE FROM gateway_conversations WHERE id = ?').run(id)
  }

  public recordConversationCleanupFailure(id: string): void {
    this.database.prepare(`
      UPDATE gateway_conversations
      SET attempts = attempts + 1, last_attempt_at = ?
      WHERE id = ?
    `).run(Math.floor(Date.now() / 1000), id)
  }

  public listConversations(limit = 100): Array<{ id: string; attempts: number }> {
    return (this.database.prepare(`
      SELECT id, attempts FROM gateway_conversations
      ORDER BY last_attempt_at ASC LIMIT ?
    `).all(limit) as unknown as ConversationRow[]).map(row => ({ id: row.id, attempts: row.attempts }))
  }

  private markInterruptedResponses(): void {
    const rows = this.database.prepare(`
      SELECT id, record_json, events_json, input_json FROM responses
      WHERE status IN ('queued', 'in_progress')
    `).all() as unknown as ResponseRow[]
    for (const row of rows) {
      const stored: StoredGatewayResponse = {
        record: JSON.parse(row.record_json) as Record<string, unknown>,
        events: JSON.parse(row.events_json) as Array<Record<string, unknown>>,
        input: JSON.parse(row.input_json) as Array<Record<string, unknown>>,
      }
      stored.record.status = 'failed'
      stored.record.error = {
        type: 'server_error',
        code: 'server_restart',
        message: 'DeepSeek Desktop restarted before the response completed',
      }
      stored.events.push({
        type: 'response.failed',
        sequence_number: stored.events.length,
        response: stored.record,
      })
      this.saveResponse(stored)
    }
  }

  private prune(): void {
    const cutoff = Math.floor(Date.now() / 1000) - RETENTION_SECONDS
    this.database.prepare('DELETE FROM responses WHERE created_at < ?').run(cutoff)
    this.database.exec(`
      DELETE FROM responses WHERE id IN (
        SELECT id FROM responses ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ${MAX_RESPONSES}
      );
    `)
  }
}
