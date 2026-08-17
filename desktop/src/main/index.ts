import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  nativeImage,
  Tray,
} from 'electron'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { HarnessController, resolveHarnessDir, type HarnessStatus } from './harness'
import { HARNESS_RECENT_MENU_SCRIPT } from './harness-menu'
import { HARNESS_CUSTOM_CSS } from './harness-style'
import trayIconPath from '../../resources/trayTemplate.png?asset'

app.setName('DeepSeek Desktop')

let window: BrowserWindow | undefined
let controller: HarnessController | undefined
let tray: Tray | undefined
let isQuitting = false
let activeHarnessUrl: string | undefined

function rendererEntry(): string {
  return join(__dirname, '../renderer/index.html')
}

function loadDesktopShell(browserWindow: BrowserWindow): Promise<void> {
  if (process.env.ELECTRON_RENDERER_URL !== undefined) {
    return browserWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  }
  return browserWindow.loadFile(rendererEntry())
}

function installHarnessPresentation(browserWindow: BrowserWindow): void {
  browserWindow.webContents.on('dom-ready', () => {
    const harnessUrl = activeHarnessUrl
    if (harnessUrl === undefined) return

    const currentUrl = browserWindow.webContents.getURL()
    if (!URL.canParse(currentUrl) || !URL.canParse(harnessUrl)) return
    if (new URL(currentUrl).origin !== new URL(harnessUrl).origin) return

    void browserWindow.webContents.insertCSS(HARNESS_CUSTOM_CSS, { cssOrigin: 'user' })
    void browserWindow.webContents.executeJavaScript(HARNESS_RECENT_MENU_SCRIPT, true).catch((error: unknown) => {
      console.error('Cannot install the Harness recent menu:', error)
    })
  })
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

  installHarnessPresentation(browserWindow)

  const status = controller?.getStatus()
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
  const harnessDir = resolveHarnessDir(app.getAppPath(), process.resourcesPath)
  const homeDir = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const workspaceDir = process.env.DSH_WORKSPACE_DIR
    ?? (app.isPackaged ? join(app.getPath('documents'), 'DeepSeek Workspace') : resolve(harnessDir, '..'))
  mkdirSync(workspaceDir, { recursive: true })
  controller = new HarnessController({
    harnessDir,
    homeDir,
    workspaceDir,
    nodeBinary: resolveNodeBinary(),
    preferredPort: process.env.DSH_PORT === undefined ? undefined : Number(process.env.DSH_PORT),
    onStatus: publishStatus,
  })
  try {
    await controller.start()
  } catch {
    // The renderer receives the detailed error through the status event.
  }
}

function registerIpc(): void {
  ipcMain.handle('harness:status', () => controller?.getStatus())
}

app.whenReady().then(async () => {
  registerIpc()
  installTray()
  window = createWindow()
  await bootHarness()

  app.on('activate', () => {
    showWindow()
  })
})

app.on('before-quit', (event) => {
  if (isQuitting) return

  event.preventDefault()
  isQuitting = true
  void (controller?.stop() ?? Promise.resolve()).finally(() => app.quit())
})
