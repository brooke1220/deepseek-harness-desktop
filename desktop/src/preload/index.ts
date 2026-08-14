import { contextBridge, ipcRenderer } from 'electron'

interface HarnessStatus {
  state: 'starting' | 'ready' | 'stopped' | 'error'
  url?: string
  harnessDir: string
  homeDir: string
  workspaceDir: string
  error?: string
}

contextBridge.exposeInMainWorld('desktop', {
  getHarnessStatus: (): Promise<HarnessStatus | undefined> => ipcRenderer.invoke('harness:status'),
  onHarnessStatus: (listener: (status: HarnessStatus) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, status: HarnessStatus): void => listener(status)
    ipcRenderer.on('harness:status', handler)
    return () => ipcRenderer.removeListener('harness:status', handler)
  },
})
