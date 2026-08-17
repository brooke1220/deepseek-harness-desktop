import {
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { accessSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const desktop = join(root, 'desktop')
const dist = join(desktop, 'dist')
const recentMenuPackage = '@deepseek-ai/dsh-client-desktop-recent-menu'

function fail(message) {
  console.error(`\n[deepseek] 打包验证失败：${message}`)
  process.exit(1)
}

function option(name) {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1]
}

const platform = option('--platform')
const arch = option('--arch')
const signed = process.argv.includes('--signed')
if (platform !== 'darwin' && platform !== 'win32') fail(`不支持的平台：${String(platform)}`)
if (arch === undefined) fail('缺少 --arch')

function run(command, args, cwd, options = {}) {
  console.log(`\n[deepseek] 验证：${command} ${args.join(' ')}`)
  const result = spawnSync(command, args, {
    cwd,
    env: process.env,
    stdio: 'inherit',
    timeout: 30_000,
    ...options,
  })
  if (result.error !== undefined) fail(result.error.message)
  if (result.status !== 0) fail(`${command} 退出码为 ${String(result.status)}`)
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

async function verifyWebStartup(harnessDir, nodeBinary, entry, home, pluginDir) {
  const port = await availablePort()
  const pluginLink = join(home, 'profiles', 'node_modules', ...recentMenuPackage.split('/'))
  mkdirSync(dirname(pluginLink), { recursive: true })
  symlinkSync(pluginDir, pluginLink, 'junction')
  const child = spawn(nodeBinary, [
    entry,
    'web',
    '--patch', join(pluginDir, 'cordis.patch.yml'),
    '--port', String(port),
  ], {
    cwd: harnessDir,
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
        if (response.ok || response.status < 500) {
          const html = await response.text()
          if (!html.includes(recentMenuPackage)) {
            fail(`Harness Web manifest 未包含 Desktop 插件：\n${diagnostics.trim()}`)
          }
          const bundle = await fetch(
            `http://127.0.0.1:${port}/plugins/${recentMenuPackage}/client.js`,
            { signal: AbortSignal.timeout(1_500) },
          )
          if (!bundle.ok || !(await bundle.text()).includes(recentMenuPackage)) {
            fail(`Harness Web 无法提供 Desktop 插件 bundle：HTTP ${String(bundle.status)}`)
          }
          return
        }
      } catch {
        // The packaged server is still starting.
      }
      await new Promise(resolveDelay => setTimeout(resolveDelay, 250))
    }
    fail(`Harness Web 启动验证超时：\n${diagnostics.trim()}`)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill()
  }
}

function firstExisting(paths, description) {
  const matched = paths.find(existsSync)
  if (matched === undefined) fail(`找不到${description}：${paths.join('、')}`)
  return matched
}

function resolveResourcesDir() {
  const directories = readdirSync(dist, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
  if (platform === 'darwin') {
    const outputDir = firstExisting(
      [`mac-${arch}`, 'mac'].map(name => join(dist, name)),
      'macOS 解包目录',
    )
    const appBundle = readdirSync(outputDir, { withFileTypes: true })
      .find(entry => entry.isDirectory() && entry.name.endsWith('.app'))
    if (appBundle === undefined) fail(`找不到 macOS 应用包：${outputDir}`)
    return {
      resources: join(outputDir, appBundle.name, 'Contents', 'Resources'),
      appBundle: join(outputDir, appBundle.name),
    }
  }

  const outputName = [`win-${arch}-unpacked`, 'win-unpacked']
    .find(name => directories.includes(name))
  if (outputName === undefined) fail(`找不到 Windows 解包目录（目标架构 ${arch}）`)
  return { resources: join(dist, outputName, 'resources'), appBundle: undefined }
}

function verifyArtifacts() {
  const platformName = platform === 'darwin' ? 'mac' : 'win'
  const extensions = platform === 'darwin' ? ['.dmg', '.zip'] : ['.exe']
  const names = readdirSync(dist)
  for (const extension of extensions) {
    const suffix = `-${platformName}-${arch}${extension}`
    if (!names.some(name => name.startsWith('DeepSeek-Desktop-') && name.endsWith(suffix))) {
      fail(`找不到 ${platformName}/${arch} 的 ${extension} 安装产物`)
    }
  }
}

function verifyPortableLinks(directory) {
  function isInside(target) {
    const path = relative(directory, target)
    return path === '' || (!isAbsolute(path) && !path.startsWith(`..${sep}`) && path !== '..')
  }

  function visit(current) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const source = join(current, entry.name)
      if (entry.isDirectory()) {
        visit(source)
        continue
      }
      if (entry.isSymbolicLink() && !isInside(resolve(current, readlinkSync(source)))) {
        fail(`Harness 包含指向安装包外部的软链接：${source}`)
      }
    }
  }

  visit(directory)
}

async function verifyRuntime(resources) {
  const harnessDir = join(resources, 'harness')
  const pluginDir = join(resources, 'desktop-plugins', 'recent-menu')
  const entry = join(harnessDir, 'lib', 'bin.js')
  const nodeBinary = platform === 'win32'
    ? join(resources, 'node', 'node.exe')
    : join(resources, 'node', 'bin', 'node')
  if (!existsSync(entry)) fail(`缺少 Harness CLI：${entry}`)
  if (!existsSync(nodeBinary)) fail(`缺少内置 Node：${nodeBinary}`)
  for (const filename of ['package.json', 'cordis.patch.yml', 'lib/index.js', 'lib/client.js']) {
    if (!existsSync(join(pluginDir, filename))) fail(`缺少 Desktop Harness 插件资源：${filename}`)
  }
  const pluginManifest = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'))
  if (pluginManifest.name !== recentMenuPackage) {
    fail(`Desktop Harness 插件包名不匹配：${String(pluginManifest.name)}`)
  }
  accessSync(nodeBinary, constants.X_OK)
  verifyPortableLinks(harnessDir)

  const runtime = JSON.parse(readFileSync(join(resources, 'node', 'runtime.json'), 'utf8'))
  run(nodeBinary, ['--version'], root)
  const version = spawnSync(nodeBinary, ['--version'], { encoding: 'utf8' })
  if (version.status !== 0 || version.stdout.trim() !== `v${runtime.version}`) {
    fail(`内置 Node 版本与 runtime.json 不一致：${version.stdout.trim()}`)
  }

  const smokeHome = mkdtempSync(join(tmpdir(), 'deepseek-package-smoke-'))
  try {
    run(nodeBinary, [entry, '--help'], harnessDir)
    run(nodeBinary, [entry, 'web', '--help'], harnessDir, {
      env: { ...process.env, DSH_HOME: smokeHome },
    })
    await verifyWebStartup(harnessDir, nodeBinary, entry, smokeHome, pluginDir)
  } finally {
    rmSync(smokeHome, { recursive: true, force: true })
  }
}

function verifySigning(appBundle) {
  if (!signed || platform !== 'darwin') return
  if (appBundle === undefined) fail('找不到签名校验所需的 macOS 应用包')
  run('codesign', ['--verify', '--deep', '--strict', appBundle], root)
}

const { resources, appBundle } = resolveResourcesDir()
verifyArtifacts()
await verifyRuntime(resources)
verifySigning(appBundle)
console.log('\n[deepseek] 安装包验证通过。')
