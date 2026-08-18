import type { OpenAIGatewayBridge, OpenAIGatewayStatus } from '../shared/openai-gateway'

function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  return error.message.replace(/^Error invoking remote method '[^']+': Error: /, '')
}

export function renderApiSettings(root: HTMLDivElement, gateway: OpenAIGatewayBridge): void {
  root.innerHTML = `
    <main class="api-settings">
      <header class="api-settings-header">
        <div>
          <p class="api-settings-kicker">DEEPSEEK DESKTOP</p>
          <h1>本地 API</h1>
        </div>
        <span id="api-status" class="api-status">正在读取</span>
      </header>

      <section class="api-settings-section" aria-labelledby="service-title">
        <div class="api-setting-row api-setting-row-toggle">
          <div>
            <h2 id="service-title">OpenAI 兼容服务</h2>
            <p>仅监听本机 127.0.0.1</p>
          </div>
          <label class="switch" aria-label="启用本地 API">
            <input id="api-enabled" type="checkbox">
            <span></span>
          </label>
        </div>
        <div id="api-error" class="api-error" role="alert" hidden></div>
      </section>

      <section class="api-settings-section" aria-labelledby="connection-title">
        <h2 id="connection-title">连接</h2>
        <label class="field-label" for="api-url">API 地址</label>
        <div class="field-action">
          <input id="api-url" type="text" readonly>
          <button id="copy-url" type="button">复制</button>
        </div>
        <label class="field-label" for="api-key">API 密钥</label>
        <div class="field-action">
          <input id="api-key" type="text" readonly>
          <button id="copy-key" type="button">复制</button>
        </div>
        <button id="regenerate-key" class="danger-link" type="button">重新生成密钥</button>
      </section>

      <section class="api-settings-section" aria-labelledby="listener-title">
        <h2 id="listener-title">监听端口</h2>
        <div class="field-action field-action-port">
          <input id="api-port" type="number" min="1024" max="65535" step="1">
          <button id="apply-port" type="button">应用</button>
        </div>
      </section>

      <section class="api-settings-section api-compatibility" aria-labelledby="compatibility-title">
        <h2 id="compatibility-title">Harness 配置</h2>
        <dl>
          <div><dt>协议</dt><dd>openai-responses</dd></div>
          <div><dt>模型</dt><dd>deepseek-chat</dd></div>
        </dl>
        <p>工具调用由 DeepSeek 通过结构化提示模拟，复杂调用可能失败。</p>
      </section>

      <div id="api-toast" class="api-toast" role="status" aria-live="polite"></div>
    </main>
  `

  const enabled = root.querySelector<HTMLInputElement>('#api-enabled')!
  const status = root.querySelector<HTMLSpanElement>('#api-status')!
  const error = root.querySelector<HTMLDivElement>('#api-error')!
  const url = root.querySelector<HTMLInputElement>('#api-url')!
  const key = root.querySelector<HTMLInputElement>('#api-key')!
  const port = root.querySelector<HTMLInputElement>('#api-port')!
  const toast = root.querySelector<HTMLDivElement>('#api-toast')!
  let snapshot: OpenAIGatewayStatus | undefined
  let toastTimer: ReturnType<typeof setTimeout> | undefined

  const showToast = (message: string): void => {
    toast.textContent = message
    toast.classList.add('api-toast-visible')
    if (toastTimer !== undefined) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => { toast.classList.remove('api-toast-visible') }, 1_800)
  }

  const render = (next: OpenAIGatewayStatus): void => {
    snapshot = next
    enabled.checked = next.enabled
    url.value = next.baseUrl
    key.value = next.apiKeyPreview
    if (document.activeElement !== port) port.value = String(next.port)
    const labels: Record<OpenAIGatewayStatus['state'], string> = {
      starting: '正在启动',
      running: '运行中',
      stopped: '已停止',
      error: '启动失败',
    }
    status.textContent = labels[next.state]
    status.className = `api-status api-status-${next.state}`
    const message = next.error ?? next.modelError
    error.hidden = message === undefined
    error.textContent = message ?? ''
  }

  const run = async (operation: () => Promise<OpenAIGatewayStatus>, success?: string): Promise<void> => {
    try {
      render(await operation())
      if (success !== undefined) showToast(success)
    } catch (caught) {
      error.hidden = false
      error.textContent = errorMessage(caught)
      if (snapshot !== undefined) render({ ...snapshot, error: errorMessage(caught) })
    }
  }

  enabled.addEventListener('change', () => { void run(() => gateway.setEnabled(enabled.checked)) })
  root.querySelector('#apply-port')!.addEventListener('click', () => {
    void run(() => gateway.setPort(Number(port.value)), '端口已更新')
  })
  root.querySelector('#copy-url')!.addEventListener('click', () => {
    void gateway.copyBaseUrl().then(() => { showToast('API 地址已复制') })
  })
  root.querySelector('#copy-key')!.addEventListener('click', () => {
    void gateway.copyApiKey().then(() => { showToast('API 密钥已复制') })
  })
  root.querySelector('#regenerate-key')!.addEventListener('click', () => {
    if (!window.confirm('重新生成后，已配置的 API 密钥会立即失效。继续吗？')) return
    void run(() => gateway.regenerateKey(), '密钥已重新生成')
  })
  port.addEventListener('keydown', event => {
    if (event.key === 'Enter') root.querySelector<HTMLButtonElement>('#apply-port')!.click()
  })

  gateway.onStatus(render)
  void gateway.getStatus().then(render).catch(caught => {
    error.hidden = false
    error.textContent = errorMessage(caught)
  })
}
