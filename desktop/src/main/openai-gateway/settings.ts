import { randomBytes } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'

export const DEFAULT_OPENAI_GATEWAY_PORT = 8000

interface StoredSettings {
  enabled: boolean
  port: number
  encryptedKey: string
}

export interface OpenAIGatewayPreferences {
  enabled: boolean
  port: number
  apiKey: string
}

export interface SecretCodec {
  encrypt: (value: string) => Buffer
  decrypt: (value: Buffer) => string
}

function validPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1024 && value <= 65_535
}

function newApiKey(): string {
  return `dsk_${randomBytes(32).toString('base64url')}`
}

export class OpenAIGatewaySettingsStore {
  private preferences: OpenAIGatewayPreferences

  public constructor(
    private readonly path: string,
    private readonly codec: SecretCodec,
  ) {
    this.preferences = this.load()
  }

  public get(): OpenAIGatewayPreferences {
    return { ...this.preferences }
  }

  public setEnabled(enabled: boolean): OpenAIGatewayPreferences {
    this.preferences = { ...this.preferences, enabled }
    this.save()
    return this.get()
  }

  public setPort(port: number): OpenAIGatewayPreferences {
    if (!validPort(port)) throw new Error('端口必须是 1024 到 65535 之间的整数')
    this.preferences = { ...this.preferences, port }
    this.save()
    return this.get()
  }

  public regenerateKey(): OpenAIGatewayPreferences {
    this.preferences = { ...this.preferences, apiKey: newApiKey() }
    this.save()
    return this.get()
  }

  private load(): OpenAIGatewayPreferences {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.path, 'utf8'))
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid settings')
      const candidate = parsed as Partial<StoredSettings>
      if (typeof candidate.enabled !== 'boolean'
        || !validPort(candidate.port)
        || typeof candidate.encryptedKey !== 'string') {
        throw new Error('invalid settings')
      }
      const apiKey = this.codec.decrypt(Buffer.from(candidate.encryptedKey, 'base64'))
      if (!apiKey.startsWith('dsk_') || apiKey.length < 32) throw new Error('invalid API key')
      return { enabled: candidate.enabled, port: candidate.port, apiKey }
    } catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') {
        const created = { enabled: true, port: DEFAULT_OPENAI_GATEWAY_PORT, apiKey: newApiKey() }
        this.preferences = created
        this.save()
        return created
      }
      throw error
    }
  }

  private save(): void {
    const stored: StoredSettings = {
      enabled: this.preferences.enabled,
      port: this.preferences.port,
      encryptedKey: this.codec.encrypt(this.preferences.apiKey).toString('base64'),
    }
    const temporary = `${this.path}.tmp`
    writeFileSync(temporary, `${JSON.stringify(stored)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, this.path)
  }
}
