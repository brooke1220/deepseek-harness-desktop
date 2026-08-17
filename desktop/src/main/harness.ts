import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { createServer } from 'node:net'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import type { Readable } from 'node:stream'

export const RECENT_MENU_PLUGIN_PACKAGE = '@deepseek-ai/dsh-client-desktop-recent-menu'

export interface HarnessStatus {
  state: 'starting' | 'ready' | 'stopped' | 'error'
  url?: string
  harnessDir: string
  homeDir: string
  workspaceDir: string
  error?: string
}

interface HarnessControllerOptions {
  harnessDir: string
  recentMenuPluginDir: string
  homeDir: string
  workspaceDir: string
  nodeBinary: string
  preferredPort?: number
  onStatus: (status: HarnessStatus) => void
}

type HarnessProcess = ChildProcessByStdio<null, Readable, Readable>

function resolveTsxLoader(harnessDir: string): string | undefined {
  try {
    return createRequire(join(harnessDir, 'package.json')).resolve('tsx/esm')
  } catch {
    return undefined
  }
}

function hasExited(child: HarnessProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

async function waitForExit(child: HarnessProcess, timeoutMs: number): Promise<void> {
  if (hasExited(child)) return
  await new Promise<void>(resolveExit => {
    const done = (): void => {
      clearTimeout(timer)
      resolveExit()
    }
    const timer = setTimeout(() => {
      child.removeListener('exit', done)
      resolveExit()
    }, timeoutMs)
    child.once('exit', done)
  })
}

async function terminate(child: HarnessProcess): Promise<void> {
  if (hasExited(child)) return
  child.kill()
  await waitForExit(child, 5_000)
  if (hasExited(child)) return
  child.kill('SIGKILL')
  await waitForExit(child, 1_000)
}

async function waitForSpawn(child: HarnessProcess): Promise<void> {
  await new Promise<void>((resolveSpawn, reject) => {
    child.once('spawn', resolveSpawn)
    child.once('error', reject)
  })
}

async function availablePort(preferredPort?: number): Promise<number> {
  if (preferredPort !== undefined && preferredPort > 0) return preferredPort

  return await new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close()
        reject(new Error('Unable to allocate a local port for Harness'))
        return
      }
      const port = address.port
      server.close(error => error === undefined ? resolvePort(port) : reject(error))
    })
  })
}

async function waitForHttp(url: string, child: HarnessProcess): Promise<void> {
  const deadline = Date.now() + 45_000
  let lastError = 'Harness did not become ready'

  while (Date.now() < deadline) {
    if (hasExited(child)) {
      const reason = child.signalCode === null ? `code ${child.exitCode}` : `signal ${child.signalCode}`
      throw new Error(`Harness exited before becoming ready (${reason})`)
    }

    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_500) })
      if (response.ok || response.status < 500) return
      lastError = `Harness returned HTTP ${response.status}`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }

    await new Promise(resolveDelay => setTimeout(resolveDelay, 250))
  }

  throw new Error(lastError)
}

export function resolveHarnessDir(appPath: string, resourcesPath?: string): string {
  const candidates = [
    process.env.DSH_HARNESS_DIR,
    resourcesPath === undefined ? undefined : join(resourcesPath, 'harness'),
    resolve(appPath, '../harness'),
    resolve(appPath, '../../harness'),
  ].filter((candidate): candidate is string => candidate !== undefined)

  const harnessDir = candidates.find(candidate => existsSync(join(candidate, 'package.json')))
  if (harnessDir === undefined) {
    throw new Error(
      'Cannot find the harness checkout. Set DSH_HARNESS_DIR to the absolute harness directory.',
    )
  }
  return harnessDir
}

/** Locate the Desktop-owned Harness Client Plugin in development or a packaged app. */
export function resolveRecentMenuPluginDir(appPath: string, resourcesPath?: string): string {
  const candidates = [
    process.env.DSH_RECENT_MENU_PLUGIN_DIR,
    resourcesPath === undefined ? undefined : join(resourcesPath, 'desktop-plugins/recent-menu'),
    resolve(appPath, 'harness-plugins/recent-menu'),
  ].filter((candidate): candidate is string => candidate !== undefined)

  const pluginDir = candidates.find(candidate => (
    existsSync(join(candidate, 'package.json'))
    && existsSync(join(candidate, 'cordis.patch.yml'))
    && existsSync(join(candidate, 'lib/index.js'))
    && existsSync(join(candidate, 'lib/client.js'))
  ))
  if (pluginDir === undefined) {
    throw new Error(
      'Cannot find the built recent-menu plugin. Run pnpm build:app, or set DSH_RECENT_MENU_PLUGIN_DIR.',
    )
  }
  return pluginDir
}

/** Expose the external package to Harness without installing it into Harness itself. */
function linkRecentMenuPlugin(homeDir: string, pluginDir: string): void {
  const target = resolve(pluginDir)
  const link = join(homeDir, 'profiles/node_modules', ...RECENT_MENU_PLUGIN_PACKAGE.split('/'))
  mkdirSync(dirname(link), { recursive: true })

  const pointsToTarget = (): boolean => {
    try {
      return realpathSync(link) === realpathSync(target)
    } catch {
      return false
    }
  }

  let stat: ReturnType<typeof lstatSync> | undefined
  try {
    stat = lstatSync(link)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (stat !== undefined) {
    if (!stat.isSymbolicLink()) {
      throw new Error(`${link} exists and is not a symlink; cannot expose the Desktop Harness plugin`)
    }
    if (pointsToTarget()) return
    unlinkSync(link)
  }

  try {
    symlinkSync(target, link, 'junction')
  } catch (error) {
    // Concurrent Desktop launches may create the same link between lstat and symlink.
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST'
      || !lstatSync(link).isSymbolicLink()
      || !pointsToTarget()) {
      throw error
    }
  }
}

export class HarnessController {
  private child: HarnessProcess | undefined
  private status: HarnessStatus
  private port: number | undefined
  private starting: Promise<void> | undefined

  public constructor(private readonly options: HarnessControllerOptions) {
    this.status = {
      state: 'stopped',
      harnessDir: options.harnessDir,
      homeDir: options.homeDir,
      workspaceDir: options.workspaceDir,
    }
  }

  public getStatus(): HarnessStatus {
    return { ...this.status }
  }

  public async start(): Promise<void> {
    if (this.status.state === 'ready') return
    if (this.starting !== undefined) return this.starting

    this.starting = this.startInternal().finally(() => {
      this.starting = undefined
    })
    return this.starting
  }

  private async startInternal(): Promise<void> {
    this.update({ state: 'starting', error: undefined })
    linkRecentMenuPlugin(this.options.homeDir, this.options.recentMenuPluginDir)
    this.port = await availablePort(this.options.preferredPort)
    const url = `http://127.0.0.1:${this.port}`
    const builtEntry = [
      join(this.options.harnessDir, 'lib/bin.js'),
      join(this.options.harnessDir, 'apps/cli/lib/bin.js'),
    ].find(candidate => existsSync(candidate))
    const sourceEntry = join(this.options.harnessDir, 'apps/cli/src/bin.ts')
    const tsxLoader = resolveTsxLoader(this.options.harnessDir)
    let args: string[]
    const webArgs = [
      'web',
      '--patch', join(this.options.recentMenuPluginDir, 'cordis.patch.yml'),
      '--port', String(this.port),
    ]
    if (builtEntry !== undefined) {
      args = [builtEntry, ...webArgs]
    } else if (existsSync(sourceEntry) && tsxLoader !== undefined) {
      args = ['--import', tsxLoader, sourceEntry, ...webArgs]
    } else {
      throw new Error('Harness is not built and its tsx source loader is unavailable; run pnpm setup from the workspace root')
    }
    const child = spawn(this.options.nodeBinary, args, {
      // The absolute CLI entry resolves code from Harness while the child cwd
      // remains the workspace selected for sessions and sandbox policy.
      cwd: this.options.workspaceDir,
      env: {
        ...process.env,
        DSH_HOME: this.options.homeDir,
        DSH_NODE_BINARY: this.options.nodeBinary,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    this.child = child

    let diagnostics = ''
    const collect = (chunk: Buffer): void => {
      diagnostics = `${diagnostics}${chunk.toString()}`.slice(-8_000)
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.once('exit', (code, signal) => {
      if (this.child !== child) return
      this.child = undefined
      if (this.status.state === 'ready' || this.status.state === 'starting') {
        this.update({
          state: code === 0 ? 'stopped' : 'error',
          url: undefined,
          error: code === 0 ? undefined : diagnostics.trim() || `Harness exited (${signal ?? code})`,
        })
      }
    })

    try {
      await waitForSpawn(child)
      await waitForHttp(url, child)
      this.update({ state: 'ready', url, error: undefined })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (this.child === child) this.child = undefined
      await terminate(child)
      this.update({ state: 'error', url: undefined, error: `${message}${diagnostics.trim() ? `\n${diagnostics.trim()}` : ''}` })
      throw new Error(message)
    }
  }

  public async restart(): Promise<void> {
    await this.stop()
    await this.start()
  }

  public async stop(): Promise<void> {
    const child = this.child
    if (child === undefined) return
    this.child = undefined
    await terminate(child)
    this.update({ state: 'stopped', url: undefined })
  }

  private update(patch: Partial<HarnessStatus>): void {
    this.status = { ...this.status, ...patch }
    this.options.onStatus(this.getStatus())
  }
}
