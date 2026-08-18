import { clipboard, ipcMain } from 'electron'
import {
  OPENAI_GATEWAY_IPC,
  type OpenAIGatewayStatus,
} from '../../shared/openai-gateway'
import type { OpenAIGateway } from './gateway'
import { DEFAULT_OPENAI_GATEWAY_PORT } from './settings'

export function registerOpenAIGatewayIpc(
  gateway: OpenAIGateway,
  openSettings: () => void,
): void {
  ipcMain.handle(OPENAI_GATEWAY_IPC.getStatus, () => gateway.getStatus())
  ipcMain.handle(OPENAI_GATEWAY_IPC.setEnabled, (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new Error('启用状态无效')
    return gateway.setEnabled(enabled)
  })
  ipcMain.handle(OPENAI_GATEWAY_IPC.setPort, (_event, port: unknown) => {
    if (typeof port !== 'number' || !Number.isSafeInteger(port)) throw new Error('端口无效')
    return gateway.setPort(port)
  })
  ipcMain.handle(OPENAI_GATEWAY_IPC.regenerateKey, () => gateway.regenerateKey())
  ipcMain.handle(OPENAI_GATEWAY_IPC.copyBaseUrl, () => {
    clipboard.writeText(gateway.getStatus().baseUrl)
  })
  ipcMain.handle(OPENAI_GATEWAY_IPC.copyApiKey, () => {
    clipboard.writeText(gateway.getApiKey())
  })
  ipcMain.handle(OPENAI_GATEWAY_IPC.openSettings, () => { openSettings() })
}

export function registerUnavailableOpenAIGatewayIpc(
  message: string,
  openSettings: () => void,
): void {
  const status: OpenAIGatewayStatus = {
    enabled: false,
    port: DEFAULT_OPENAI_GATEWAY_PORT,
    baseUrl: `http://127.0.0.1:${DEFAULT_OPENAI_GATEWAY_PORT}/v1`,
    state: 'error',
    apiKeyPreview: '不可用',
    error: message,
  }
  const unavailable = (): never => { throw new Error(message) }
  ipcMain.handle(OPENAI_GATEWAY_IPC.getStatus, () => status)
  ipcMain.handle(OPENAI_GATEWAY_IPC.setEnabled, unavailable)
  ipcMain.handle(OPENAI_GATEWAY_IPC.setPort, unavailable)
  ipcMain.handle(OPENAI_GATEWAY_IPC.regenerateKey, unavailable)
  ipcMain.handle(OPENAI_GATEWAY_IPC.copyBaseUrl, () => {
    clipboard.writeText(status.baseUrl)
  })
  ipcMain.handle(OPENAI_GATEWAY_IPC.copyApiKey, unavailable)
  ipcMain.handle(OPENAI_GATEWAY_IPC.openSettings, () => { openSettings() })
}
