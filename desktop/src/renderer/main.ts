import './style.css'
import type { OpenAIGatewayBridge } from '../shared/openai-gateway'
import { renderApiSettings } from './api-settings'

interface HarnessStatus {
  state: 'starting' | 'ready' | 'stopped' | 'error'
  url?: string
  harnessDir: string
  homeDir: string
  workspaceDir: string
  error?: string
}

declare global {
  interface Window {
    desktop: {
      getHarnessStatus: () => Promise<HarnessStatus | undefined>
      onHarnessStatus: (listener: (status: HarnessStatus) => void) => () => void
      gateway: OpenAIGatewayBridge
    }
  }
}

const appRoot = document.querySelector<HTMLDivElement>('#app')
if (appRoot === null) throw new Error('Desktop renderer root is missing')

if (new URLSearchParams(window.location.search).get('view') === 'api-settings') {
  renderApiSettings(appRoot, window.desktop.gateway)
} else {

appRoot.innerHTML = `
  <main class="workspace">
    <section id="splash" class="splash">
      <span id="status" class="status status-starting">正在启动</span>
      <div class="splash-orb">✦</div>
      <h1>正在准备你的 AI 工作台</h1>
      <p id="message">正在启动本地 Harness 服务…</p>
      <details class="diagnostics">
        <summary>运行信息</summary>
        <pre id="diagnostics-text"></pre>
      </details>
    </section>
  </main>
`

const statusElement = document.querySelector<HTMLSpanElement>('#status')!
const messageElement = document.querySelector<HTMLParagraphElement>('#message')!
const diagnosticsElement = document.querySelector<HTMLPreElement>('#diagnostics-text')!
const splashElement = document.querySelector<HTMLElement>('#splash')!

function render(status: HarnessStatus): void {
  const labels: Record<HarnessStatus['state'], string> = {
    starting: '正在启动',
    ready: '运行中',
    stopped: '已停止',
    error: '启动失败',
  }
  statusElement.textContent = labels[status.state]
  statusElement.className = `status status-${status.state}`
  diagnosticsElement.textContent = [
    `Harness: ${status.harnessDir}`,
    `数据目录: ${status.homeDir}`,
    `工作区: ${status.workspaceDir}`,
    status.error === undefined ? '' : `\n${status.error}`,
  ].join('\n')

  if (status.state === 'ready' && status.url !== undefined) {
    splashElement.hidden = false
    messageElement.textContent = '本地服务已就绪，正在打开工作台…'
  } else {
    splashElement.hidden = false
    messageElement.textContent = status.error ?? (status.state === 'starting' ? '正在启动本地 Harness 服务…' : '服务尚未运行。')
  }
}

window.desktop.onHarnessStatus(render)
void window.desktop.getHarnessStatus().then(status => {
  if (status !== undefined) render(status)
})
}
