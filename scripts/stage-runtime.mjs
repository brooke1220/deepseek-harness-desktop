import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:net'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const harness = join(root, 'harness')
const desktop = join(root, 'desktop')
const staging = join(desktop, 'staging')
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
const nodeVersion = readFileSync(join(root, '.nvmrc'), 'utf8').trim()

function fail(message) {
  console.error(`\n[deepseek] ${message}`)
  process.exit(1)
}

function readOption(name) {
  const index = process.argv.indexOf(name)
  if (index === -1 || process.argv[index + 1] === undefined) return undefined
  return process.argv[index + 1]
}

function normalizePlatform(value) {
  if (value === 'mac' || value === 'darwin') return 'darwin'
  if (value === 'win' || value === 'win32') return 'win32'
  return value
}

const targetPlatform = normalizePlatform(readOption('--platform') ?? process.platform)
const targetArch = readOption('--arch') ?? process.arch

if (targetPlatform !== process.platform || targetArch !== process.arch) {
  fail(
    `Harness 包含原生依赖，${targetPlatform}/${targetArch} 必须在对应系统和架构上打包；`
    + `当前构建机是 ${process.platform}/${process.arch}`,
  )
}
if (targetPlatform !== 'darwin' && targetPlatform !== 'win32') {
  fail(`不支持的打包平台：${targetPlatform}`)
}
if (process.version !== `v${nodeVersion}`) {
  fail(`打包 Node 必须是 v${nodeVersion}，当前是 ${process.version}`)
}

function run(command, args, cwd, options = {}) {
  console.log(`\n[deepseek] ${command} ${args.join(' ')}  (${cwd})`)
  const result = spawnSync(command, args, {
    cwd,
    // pnpm uses /usr/bin/env node. Keep it on the same exact Node version as
    // the binary copied into staging even when this script is run directly.
    env: {
      ...process.env,
      PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
    },
    stdio: 'inherit',
    ...options,
  })
  if (result.error !== undefined) fail(result.error.message)
  if (result.status !== 0) process.exit(result.status ?? 1)
}

function stageVendorPackages(harnessStage) {
  const vendorDirectory = join(harness, 'vendor')
  for (const entry of readdirSync(vendorDirectory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const source = join(vendorDirectory, entry.name)
    const manifestPath = join(source, 'package.json')
    if (!existsSync(manifestPath)) continue
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (typeof manifest.name !== 'string' || !manifest.name.startsWith('@deepseek-ai/')) {
      fail(`无法识别 vendor 包名：${manifestPath}`)
    }
    const destination = join(harnessStage, 'node_modules', ...manifest.name.split('/'))
    rmSync(destination, { recursive: true, force: true })
    // The deploy command copies the ordinary workspace closure. Vendored
    // packages can also be reached through pnpm overrides/peers, so copy every
    // vendor package by its own manifest name instead of maintaining a fragile
    // hand-written allowlist.
    cpSync(source, destination, { recursive: true, dereference: true })
  }
}

function loadWorkspacePackages() {
  const packages = new Map()

  function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const source = join(directory, entry.name)
      if (entry.isDirectory()) {
        visit(source)
        continue
      }
      if (entry.name !== 'package.json') continue
      const manifest = JSON.parse(readFileSync(source, 'utf8'))
      if (typeof manifest.name === 'string' && manifest.name.startsWith('@deepseek-ai/')) {
        packages.set(manifest.name, { directory: dirname(source), manifest })
      }
    }
  }

  visit(join(harness, 'packages'))
  visit(join(harness, 'vendor'))
  return packages
}

function stageRequiredWorkspacePeers(harnessStage) {
  const workspace = loadWorkspacePackages()
  const packageRoot = join(harnessStage, 'node_modules', '@deepseek-ai')
  const queue = readdirSync(packageRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
    .map(entry => `@deepseek-ai/${entry.name}`)
    .filter(name => workspace.has(name))
  const visited = new Set()
  let copied = 0

  while (queue.length > 0) {
    const packageName = queue.shift()
    if (packageName === undefined || visited.has(packageName)) continue
    visited.add(packageName)
    const current = workspace.get(packageName)
    if (current === undefined) continue

    const dependencies = {
      ...current.manifest.dependencies,
      ...current.manifest.optionalDependencies,
      ...current.manifest.peerDependencies,
    }
    for (const dependency of Object.keys(dependencies).sort()) {
      if (current.manifest.peerDependenciesMeta?.[dependency]?.optional === true) continue
      const dependencyPackage = workspace.get(dependency)
      if (dependencyPackage === undefined) continue

      const destination = join(harnessStage, 'node_modules', ...dependency.split('/'))
      if (!existsSync(destination)) {
        // pnpm deploy does not materialize workspace peerDependencies at the
        // deployment root. Harness plugins intentionally use peers as their
        // runtime service contract, so copy the built package while leaving
        // its development node_modules behind.
        cpSync(dependencyPackage.directory, destination, {
          recursive: true,
          dereference: false,
          filter: source => source === dependencyPackage.directory
            || !source.split(sep).includes('node_modules'),
        })
        copied += 1
      }
      if (!visited.has(dependency)) queue.push(dependency)
    }
  }

  if (copied > 0) {
    console.log(`[deepseek] 已补齐 ${copied} 个 Harness 工作区运行时 peer 包`)
  }
}

function isInside(directory, target) {
  const path = relative(directory, target)
  return path === '' || (!isAbsolute(path) && !path.startsWith(`..${sep}`) && path !== '..')
}

function rebaseExternalLinks(directory) {
  let rebased = 0
  let copied = 0
  const portableTargets = new Map()

  function canonicalPackageDirectory(target) {
    const manifestPath = join(target, 'package.json')
    if (!existsSync(manifestPath)) return undefined
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (typeof manifest.name !== 'string' || manifest.name.length === 0) return undefined
    const canonical = join(directory, 'node_modules', ...manifest.name.split('/'))
    return existsSync(canonical) ? canonical : undefined
  }

  function replaceLink(source, target, replacement) {
    const linkTarget = relative(dirname(source), replacement)
    if (linkTarget.length === 0) fail(`无法重写运行时软链接：${source}`)
    rmSync(source, { recursive: true, force: true })
    symlinkSync(linkTarget, source, statSync(replacement).isDirectory() ? 'dir' : 'file')
    portableTargets.set(target, replacement)
    rebased += 1
  }

  function visit(current) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const source = join(current, entry.name)
      if (entry.isDirectory()) {
        visit(source)
        continue
      }
      if (!entry.isSymbolicLink()) continue

      const target = resolve(current, readlinkSync(source))
      if (isInside(directory, target)) continue
      if (!existsSync(target)) fail(`运行时软链接指向不存在的目标：${source} -> ${target}`)

      const replacement = canonicalPackageDirectory(target) ?? portableTargets.get(target)
      if (replacement !== undefined && replacement !== source) {
        replaceLink(source, target, replacement)
        continue
      }

      // A dependency that pnpm did not hoist still needs a portable anchor.
      // Preserve its internal links first, remember this copy, then rebase any
      // nested external edges during the recursive visit.
      rmSync(source, { recursive: true, force: true })
      cpSync(target, source, { recursive: true, dereference: false })
      portableTargets.set(target, source)
      copied += 1
      if (statSync(source).isDirectory()) visit(source)
    }
  }

  visit(directory)

  function assertPortable(current) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const source = join(current, entry.name)
      if (entry.isDirectory()) {
        assertPortable(source)
        continue
      }
      if (entry.isSymbolicLink() && !isInside(directory, resolve(current, readlinkSync(source)))) {
        fail(`运行时仍包含外部软链接：${source}`)
      }
    }
  }

  assertPortable(directory)
  if (rebased > 0 || copied > 0) {
    console.log(`[deepseek] 已重写 ${rebased} 个外部软链接，并复制 ${copied} 个未提升依赖`)
  }
}

function stageNode() {
  const nodeDirectory = join(staging, 'node')
  const destination = targetPlatform === 'win32'
    ? join(nodeDirectory, 'node.exe')
    : join(nodeDirectory, 'bin', 'node')
  mkdirSync(resolve(destination, '..'), { recursive: true })
  copyFileSync(process.execPath, destination)
  if (targetPlatform !== 'win32') chmodSync(destination, 0o755)
  writeFileSync(join(nodeDirectory, 'runtime.json'), `${JSON.stringify({
    version: nodeVersion,
    platform: targetPlatform,
    arch: targetArch,
  }, null, 2)}\n`)
  return destination
}

async function availablePort() {
  return await new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close()
        reject(new Error('无法为 Harness 启动验证分配端口'))
        return
      }
      server.close(error => error === undefined ? resolvePort(address.port) : reject(error))
    })
  })
}

async function verifyWebStartup(harnessStage, nodeBinary, entry, home) {
  const port = await availablePort()
  const child = spawn(nodeBinary, [entry, 'web', '--port', String(port)], {
    cwd: harnessStage,
    env: { ...process.env, DSH_HOME: home, DSH_NODE_BINARY: nodeBinary },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let diagnostics = ''
  const collect = chunk => {
    diagnostics = `${diagnostics}${chunk.toString()}`.slice(-12_000)
  }
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)

  try {
    const deadline = Date.now() + 45_000
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        fail(`Harness Web 启动验证提前退出：\n${diagnostics.trim()}`)
      }
      try {
        const response = await fetch(`http://127.0.0.1:${port}`, {
          signal: AbortSignal.timeout(1_500),
        })
        if (response.ok || response.status < 500) return
      } catch {
        // The server is still starting.
      }
      await new Promise(resolveDelay => setTimeout(resolveDelay, 250))
    }
    fail(`Harness Web 启动验证超时：\n${diagnostics.trim()}`)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill()
  }
}

async function verifyStagedRuntime(harnessStage, nodeBinary) {
  const entry = join(harnessStage, 'lib', 'bin.js')
  if (!existsSync(entry)) fail('Harness 生产运行时缺少 lib/bin.js')
  const smokeHome = mkdtempSync(join(tmpdir(), 'deepseek-runtime-smoke-'))
  try {
    // `web --help` loads the production web-profile composition, which covers
    // substantially more of the dependency graph than the launcher help.
    run(nodeBinary, [entry, '--help'], root, { stdio: 'ignore' })
    run(nodeBinary, [entry, 'web', '--help'], root, {
      env: { ...process.env, DSH_HOME: smokeHome },
      stdio: 'ignore',
    })
    await verifyWebStartup(harnessStage, nodeBinary, entry, smokeHome)
  } finally {
    rmSync(smokeHome, { recursive: true, force: true })
  }
}

async function main() {
  const harnessStage = join(staging, 'harness')
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { recursive: true })

  run(pnpm, [
    // The current deploy implementation produces copied workspace packages
    // when they are injected, and unlike legacy deploy it reads the workspace
    // lockfile. This keeps the bundled dependency graph reproducible.
    '--frozen-lockfile',
    // A release build must not silently resolve newer registry metadata. Every
    // required package must already exist in the local pnpm store after setup.
    '--offline',
    // pnpm 11 re-verifies frozen locks against registry metadata by default.
    // The workspace lock has already been accepted during setup; deployment is
    // only materializing that exact graph, so keep the lock authoritative and
    // prevent registry access from making an otherwise offline package flaky.
    '--config.trustLockfile=true',
    // The upstream allowBuilds entry is keyed by its workspace file spec. Once
    // deployed, pnpm rewrites that spec to an absolute path and treats its
    // permission-restoring postinstall as unapproved. Do not fail just for an
    // ignored script; the staged Web-profile smoke test below proves whether
    // the copied production artifacts actually run.
    '--config.strictDepBuilds=false',
    '--config.inject-workspace-packages=true',
    // The virtual-store layout creates hundreds of thousands of nested links.
    // A flat production tree is smaller to traverse and can be copied by
    // electron-builder without exhausting its Node heap.
    '--config.node-linker=hoisted',
    '--filter',
    '@deepseek-ai/dsh',
    'deploy',
    '--prod',
    harnessStage,
  ], harness)

  stageVendorPackages(harnessStage)
  stageRequiredWorkspacePeers(harnessStage)
  rebaseExternalLinks(harnessStage)
  // deploy writes an internal lockfile containing absolute source paths for
  // workspace file dependencies. The packaged runtime never uses it (plugins
  // install in DSH_HOME), so do not embed machine-specific paths in the app.
  rmSync(join(harnessStage, 'pnpm-lock.yaml'), { force: true })
  const nodeBinary = stageNode()
  await verifyStagedRuntime(harnessStage, nodeBinary)
  console.log(`\n[deepseek] 已准备 ${targetPlatform}/${targetArch} 独立运行时（不包含用户扩展）`)
}

await main()
