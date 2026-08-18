export const OPENAI_GATEWAY_IPC = {
  getStatus: 'openai-gateway:get-status',
  setEnabled: 'openai-gateway:set-enabled',
  setPort: 'openai-gateway:set-port',
  regenerateKey: 'openai-gateway:regenerate-key',
  copyBaseUrl: 'openai-gateway:copy-base-url',
  copyApiKey: 'openai-gateway:copy-api-key',
  openSettings: 'openai-gateway:open-settings',
  event: 'openai-gateway:event',
} as const

export type OpenAIGatewayRuntimeState = 'starting' | 'running' | 'stopped' | 'error'

export interface OpenAIGatewayStatus {
  enabled: boolean
  port: number
  baseUrl: string
  state: OpenAIGatewayRuntimeState
  apiKeyPreview: string
  error?: string | undefined
  modelError?: string | undefined
}

export interface OpenAIGatewayBridge {
  getStatus: () => Promise<OpenAIGatewayStatus>
  setEnabled: (enabled: boolean) => Promise<OpenAIGatewayStatus>
  setPort: (port: number) => Promise<OpenAIGatewayStatus>
  regenerateKey: () => Promise<OpenAIGatewayStatus>
  copyBaseUrl: () => Promise<void>
  copyApiKey: () => Promise<void>
  openSettings: () => Promise<void>
  onStatus: (listener: (status: OpenAIGatewayStatus) => void) => () => void
}
