import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'

const root = resolve(import.meta.dirname, '..')
const harness = join(root, 'harness')
const desktop = join(root, 'desktop')
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
const args = process.argv.slice(2)
const mode = args[0]
const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')

function fail(message) {
  console.error(`\n[deepseek] ${message}`)
  process.exit(1)
}

function run(commandArgs, cwd, envOverrides = {}) {
  console.log(`\n[deepseek] pnpm ${commandArgs.join(' ')}  (${cwd})`)
  const result = spawnSync(pnpm, commandArgs, {
    cwd,
    env: {
      ...process.env,
      DSH_HOME: dshHome,
      DSH_NODE_BINARY: process.execPath,
      ...envOverrides,
    },
    stdio: 'inherit',
  })
  if (result.error !== undefined) fail(result.error.message)
  if (result.status !== 0) process.exit(result.status ?? 1)
}

function runNode(commandArgs, cwd) {
  console.log(`\n[deepseek] node ${commandArgs.join(' ')}  (${cwd})`)
  const result = spawnSync(process.execPath, commandArgs, {
    cwd,
    env: process.env,
    stdio: 'inherit',
  })
  if (result.error !== undefined) fail(result.error.message)
  if (result.status !== 0) process.exit(result.status ?? 1)
}

function assertProject() {
  if (!existsSync(join(harness, 'package.json'))) {
    fail(`找不到 harness：${harness}`)
  }
  if (!existsSync(join(desktop, 'package.json'))) {
    fail(`找不到 desktop：${desktop}`)
  }
}

function nodeVersionSupported() {
  const [major, minor] = process.versions.node.split('.').map(Number)
  return (major === 22 && minor >= 19) || major >= 24
}

function ensureNodeVersion({ exact = false } = {}) {
  const requested = readFileSync(join(root, '.nvmrc'), 'utf8').trim()
  const current = process.versions.node
  if (exact ? current === requested : nodeVersionSupported()) return
  const candidate = join(homedir(), '.nvm', 'versions', 'node', `v${requested}`, 'bin', 'node')
  if (!existsSync(candidate)) {
    const requirement = exact
      ? `打包需要 Node ${requested}`
      : 'Harness 要求 Node ^22.19.0 或 >=24.0.0'
    fail(`${requirement}，当前是 ${process.version}。请先执行一次：nvm install`)
  }
  console.log(`\n[deepseek] 自动使用 Node ${requested}`)
  const candidateBin = dirname(candidate)
  const result = spawnSync(candidate, [process.argv[1], ...args], {
    env: {
      ...process.env,
      PATH: [candidateBin, process.env.PATH].filter(Boolean).join(delimiter),
    },
    stdio: 'inherit',
  })
  if (result.error !== undefined) fail(result.error.message)
  process.exit(result.status ?? 1)
}

function mtime(filename) {
  try {
    return statSync(filename).mtimeMs
  } catch {
    return 0
  }
}

function needsInstall(project) {
  const installedAt = Math.max(
    mtime(join(project, 'node_modules', '.modules.yaml')),
    mtime(join(project, 'node_modules', '.package-map.json')),
  )
  if (installedAt === 0) return true
  return ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']
    .some(filename => mtime(join(project, filename)) > installedAt)
}

function ensureProjectDependencies(project) {
  if (!needsInstall(project)) return false
  // Keep the lockfile immutable while avoiding pnpm 11's redundant registry
  // re-verification. Unlike runtime staging this remains online, so a first
  // setup can still download packages that are not in the local store yet.
  run(['install', '--frozen-lockfile', '--config.trustLockfile=true'], project)
  return true
}

function electronRuntimePresent() {
  const packageDir = join(desktop, 'node_modules', 'electron')
  const pathFile = join(packageDir, 'path.txt')
  if (!existsSync(pathFile)) return false
  const executable = readFileSync(pathFile, 'utf8').trim()
  return executable.length > 0 && existsSync(join(packageDir, 'dist', executable))
}

function ensureElectronRuntime() {
  if (electronRuntimePresent()) return
  run(['rebuild', 'electron', 'esbuild'], desktop)
  if (!electronRuntimePresent()) fail('Electron 依赖存在，但运行时二进制仍然缺失')
}

const ignoredBuildDirectories = new Set([
  '.git', '.vitepress', 'coverage', 'dist', 'lib', 'node_modules', 'out',
])

function newestSourceMtime(target) {
  if (!existsSync(target)) return 0
  const stat = statSync(target)
  if (!stat.isDirectory()) return stat.mtimeMs
  let newest = 0
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (entry.isDirectory() && ignoredBuildDirectories.has(entry.name)) continue
    newest = Math.max(newest, newestSourceMtime(join(target, entry.name)))
  }
  return newest
}

function ensureHarnessBuild(force) {
  const sentinel = join(harness, 'apps/cli/lib/bin.js')
  const inputs = [
    'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json',
    'tsconfig.host.json', 'tsconfig.client.json', 'tsdown.config.ts',
    'apps', 'packages', 'scripts', 'vendor', 'website',
  ]
  const newestInput = Math.max(...inputs.map(input => newestSourceMtime(join(harness, input))))
  if (force || mtime(sentinel) === 0 || newestInput > mtime(sentinel)) {
    run(['run', 'build'], harness)
  }
  if (!existsSync(sentinel)) fail('Harness 构建完成后仍找不到 apps/cli/lib/bin.js')
}

function option(name) {
  const index = args.indexOf(name)
  if (index === -1 || args[index + 1] === undefined) return undefined
  return args[index + 1]
}

function packageTarget() {
  const requestedPlatform = option('--platform')
  const platform = requestedPlatform === 'mac'
    ? 'darwin'
    : requestedPlatform === 'win'
      ? 'win32'
      : requestedPlatform ?? process.platform
  const arch = option('--arch') ?? process.arch
  if (platform !== 'darwin' && platform !== 'win32') {
    fail(`暂不支持 ${platform} 安装包；请使用 pnpm build:mac 或 pnpm build:win`)
  }
  if (platform !== process.platform || arch !== process.arch) {
    fail(
      `Harness 包含原生依赖，${platform}/${arch} 必须在对应系统和架构上打包；`
      + `当前构建机是 ${process.platform}/${process.arch}`,
    )
  }
  return { platform, arch }
}

function clearPreviousPackageOutputs(platform, arch) {
  const dist = join(desktop, 'dist')
  if (!existsSync(dist)) return

  const platformName = platform === 'darwin' ? 'mac' : 'win'
  const unpackedDirectories = new Set([
    platform === 'darwin' ? 'mac' : 'win-unpacked',
    platform === 'darwin' ? `mac-${arch}` : `win-${arch}-unpacked`,
  ])
  const artifactPattern = new RegExp(
    `^DeepSeek-Desktop-.+-${platformName}-${arch}\\.(?:dmg|zip|exe)(?:\\.blockmap)?$`,
  )

  for (const entry of readdirSync(dist, { withFileTypes: true })) {
    if (unpackedDirectories.has(entry.name) || (entry.isFile() && artifactPattern.test(entry.name))) {
      const target = join(dist, entry.name)
      console.log(`[deepseek] 清理上一次产物：${target}`)
      rmSync(target, { recursive: entry.isDirectory(), force: true })
    }
  }
}

function signingRequested() {
  return process.env.DEEPSEEK_SIGN === '1'
}

function builderEnvironment(sign) {
  return {
    ELECTRON_BUILDER_CACHE: process.env.ELECTRON_BUILDER_CACHE
      ?? join(desktop, '.cache', 'electron-builder'),
    // Local builds stay unsigned by default. A release build explicitly opts
    // in so an accidental certificate in the keychain cannot change output.
    CSC_IDENTITY_AUTO_DISCOVERY: process.env.CSC_IDENTITY_AUTO_DISCOVERY ?? (sign ? 'true' : 'false'),
  }
}

const isPackaging = mode === '--package'
// Harness supports a range of Node versions while developing, but the embedded
// Node binary must exactly match .nvmrc so native modules are built and tested
// against the same ABI that ships in the installation package.
ensureNodeVersion({ exact: isPackaging })
assertProject()
const harnessDependenciesChanged = ensureProjectDependencies(harness)
ensureProjectDependencies(desktop)
ensureElectronRuntime()
ensureHarnessBuild(harnessDependenciesChanged)

if (mode === '--extension-add') {
  const extensionArgs = args.slice(1)
  if (extensionArgs.length === 0) {
    fail('请提供扩展包，例如：pnpm extension:add -- github:user/my-dsh-plugin')
  }
  run(['dsh', 'plugin', '--profile', 'web', 'add', ...extensionArgs], harness)
  console.log('\n[deepseek] 扩展已安装。运行 pnpm dev 即可启动桌面端。')
  process.exit(0)
}

if (mode === '--setup') {
  console.log('\n[deepseek] Harness 与 Desktop 已准备完成。运行 pnpm dev 启动桌面端。')
  process.exit(0)
}

if (mode === '--build') {
  run(['run', 'build'], desktop)
  process.exit(0)
}

if (mode === '--package') {
  const { platform, arch } = packageTarget()
  const sign = signingRequested()
  clearPreviousPackageOutputs(platform, arch)
  if (!sign) {
    console.log('\n[deepseek] 正在生成本地未签名包。正式发布请使用：DEEPSEEK_SIGN=1 pnpm build:mac')
  }
  runNode([
    join(root, 'scripts/stage-runtime.mjs'),
    '--platform',
    platform,
    '--arch',
    arch,
  ], root)
  run(['run', 'build'], desktop)
  run([
    'exec',
    'electron-builder',
    platform === 'darwin' ? '--mac' : '--win',
    `--${arch}`,
    '--publish',
    'never',
  ], desktop, builderEnvironment(sign))
  runNode([
    join(root, 'scripts/verify-package.mjs'),
    '--platform',
    platform,
    '--arch',
    arch,
    ...sign ? ['--signed'] : [],
  ], root)
  process.exit(0)
}

run(['dev'], desktop)
