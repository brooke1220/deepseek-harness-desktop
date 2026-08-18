import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  nativeImage,
  shell,
  Tray,
} from 'electron'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import {
  HarnessController,
  resolveHarnessDir,
  resolveRecentMenuPluginDir,
  type HarnessStatus,
} from './harness'
import { registerDeepSeekChatIpc } from './deepseek-chat/ipc'
import { DeepSeekChatService } from './deepseek-chat/service'
import { DEEPSEEK_CHAT_IPC, type DesktopChatEvent } from '../shared/deepseek-chat'
import trayIconPath from '../../resources/trayTemplate.png?asset'

app.setName('DeepSeek Desktop')

let window: BrowserWindow | undefined
let controller: HarnessController | undefined
let chatService: DeepSeekChatService | undefined
let tray: Tray | undefined
let isQuitting = false
let activeHarnessUrl: string | undefined
let lastHarnessStatus: HarnessStatus | undefined

function rendererEntry(): string {
  return join(__dirname, '../renderer/index.html')
}

function loadDesktopShell(browserWindow: BrowserWindow): Promise<void> {
  if (process.env.ELECTRON_RENDERER_URL !== undefined) {
    return browserWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  }
  return browserWindow.loadFile(rendererEntry())
}

function createWindow(): BrowserWindow {
  const browserWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    title: 'DeepSeek Desktop',
    backgroundColor: '#0b1020',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: join(__dirname, '../preload/index.cjs'),
    },
  })

  browserWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://') || url.startsWith('mailto:')) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })
  browserWindow.webContents.on('will-navigate', (event, target) => {
    let allowed = target.startsWith('file:')
    if (!allowed && activeHarnessUrl !== undefined) {
      try {
        allowed = new URL(target).origin === new URL(activeHarnessUrl).origin
      } catch {
        allowed = false
      }
    }
    if (allowed) return
    event.preventDefault()
    if (target.startsWith('https://') || target.startsWith('http://') || target.startsWith('mailto:')) {
      void shell.openExternal(target)
    }
  })

  const status = lastHarnessStatus ?? controller?.getStatus()
  if (status?.state === 'ready' && status.url !== undefined) {
    activeHarnessUrl = status.url
    void browserWindow.loadURL(status.url)
  } else {
    void loadDesktopShell(browserWindow)
  }

  browserWindow.on('minimize', () => {
    hideWindow(browserWindow)
  })
  browserWindow.on('close', (event) => {
    if (isQuitting) return
    event.preventDefault()
    hideWindow(browserWindow)
  })
  return browserWindow
}

function hideWindow(browserWindow: BrowserWindow): void {
  browserWindow.hide()
  if (process.platform === 'darwin' && app.dock !== undefined) app.dock.hide()
}

function showWindow(): void {
  if (process.platform === 'darwin' && app.dock !== undefined) void app.dock.show()
  if (window === undefined || window.isDestroyed()) window = createWindow()
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

function installTray(): void {
  const icon = nativeImage.createFromPath(trayIconPath)
  if (icon.isEmpty()) throw new Error(`Cannot load tray icon: ${trayIconPath}`)
  if (process.platform === 'darwin') icon.setTemplateImage(true)

  tray = new Tray(icon)
  tray.setToolTip('DeepSeek Desktop')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示主窗口', click: showWindow },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() },
  ]))
  tray.on('double-click', showWindow)
}

function publishStatus(status: HarnessStatus): void {
  lastHarnessStatus = { ...status }
  const browserWindow = window
  if (browserWindow === undefined || browserWindow.isDestroyed()) return

  if (status.state === 'ready' && status.url !== undefined) {
    activeHarnessUrl = status.url
    if (browserWindow.webContents.getURL() !== status.url) {
      void browserWindow.loadURL(status.url)
    }
    return
  }

  const harnessUrl = activeHarnessUrl
  activeHarnessUrl = undefined
  if (isQuitting) return

  const currentUrl = browserWindow.webContents.getURL()
  if (harnessUrl !== undefined && currentUrl.startsWith(harnessUrl)) {
    void loadDesktopShell(browserWindow).then(() => {
      if (!browserWindow.isDestroyed()) browserWindow.webContents.send('harness:status', status)
    })
  } else {
    browserWindow.webContents.send('harness:status', status)
  }
}

function resolveNodeBinary(): string {
  if (process.env.DSH_NODE_BINARY !== undefined) return process.env.DSH_NODE_BINARY
  if (!app.isPackaged) return 'node'
  return process.platform === 'win32'
    ? join(process.resourcesPath, 'node', 'node.exe')
    : join(process.resourcesPath, 'node', 'bin', 'node')
}

async function bootHarness(): Promise<void> {
  const appPath = app.getAppPath()
  let harnessDir = process.env.DSH_HARNESS_DIR
    ?? (app.isPackaged ? join(process.resourcesPath, 'harness') : resolve(appPath, '../harness'))
  const homeDir = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  let workspaceDir = process.env.DSH_WORKSPACE_DIR
    ?? (app.isPackaged ? join(app.getPath('documents'), 'DeepSeek Workspace') : resolve(harnessDir, '..'))
  publishStatus({ state: 'starting', harnessDir, homeDir, workspaceDir })
  try {
    harnessDir = resolveHarnessDir(appPath, process.resourcesPath)
    workspaceDir = process.env.DSH_WORKSPACE_DIR
      ?? (app.isPackaged ? join(app.getPath('documents'), 'DeepSeek Workspace') : resolve(harnessDir, '..'))
    const recentMenuPluginDir = resolveRecentMenuPluginDir(appPath, process.resourcesPath)
    publishStatus({ state: 'starting', harnessDir, homeDir, workspaceDir })
    mkdirSync(workspaceDir, { recursive: true })
    controller = new HarnessController({
      harnessDir,
      recentMenuPluginDir,
      homeDir,
      workspaceDir,
      nodeBinary: resolveNodeBinary(),
      preferredPort: process.env.DSH_PORT === undefined ? undefined : Number(process.env.DSH_PORT),
      onStatus: publishStatus,
    })
    await controller.start()
  } catch (error) {
    if (controller?.getStatus().state === 'error') return
    publishStatus({
      state: 'error',
      harnessDir,
      homeDir,
      workspaceDir,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

function registerIpc(): void {
  ipcMain.handle('harness:status', () => lastHarnessStatus ?? controller?.getStatus())
}

function publishChatEvent(event: DesktopChatEvent): void {
  const browserWindow = window
  if (browserWindow === undefined || browserWindow.isDestroyed()) return
  browserWindow.webContents.send(DEEPSEEK_CHAT_IPC.event, event)
}

app.whenReady().then(async () => {
  registerIpc()
  installTray()
  window = createWindow()
  chatService = new DeepSeekChatService({
    getMainWindow: () => window === undefined || window.isDestroyed() ? undefined : window,
    statePath: join(app.getPath('userData'), 'deepseek-chat-state.json'),
    publish: publishChatEvent,
  })
  registerDeepSeekChatIpc(chatService, () => activeHarnessUrl)
  chatService.initialize()
  await bootHarness()

  app.on('activate', () => {
    showWindow()
  })
})

app.on('before-quit', (event) => {
  if (isQuitting) return

  event.preventDefault()
  isQuitting = true
  chatService?.dispose()
  void (controller?.stop() ?? Promise.resolve()).finally(() => app.quit())
})
