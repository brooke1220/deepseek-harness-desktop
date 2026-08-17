import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const harness = join(root, 'harness')
const plugin = join(root, 'desktop', 'harness-plugins', 'recent-menu')
const requireFromHarness = createRequire(join(harness, 'package.json'))

function fail(message) {
  console.error(`\n[deepseek] ${message}`)
  process.exit(1)
}

function packageManifest(packageName) {
  try {
    return requireFromHarness.resolve(`${packageName}/package.json`)
  } catch {
    let entry
    try {
      entry = requireFromHarness.resolve(packageName)
    } catch {
      fail(`Harness 依赖未安装，无法定位 ${packageName}；请先运行 pnpm setup`)
    }
    let current = dirname(entry)
    while (current !== dirname(current)) {
      const candidate = join(current, 'package.json')
      if (existsSync(candidate)) {
        const manifest = JSON.parse(readFileSync(candidate, 'utf8'))
        if (manifest.name === packageName) return candidate
      }
      current = dirname(current)
    }
    fail(`无法从 Harness 依赖中定位 ${packageName}`)
  }
}

function packageBin(packageName, binName) {
  const manifestPath = packageManifest(packageName)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const relativeBin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.[binName]
  if (typeof relativeBin !== 'string') fail(`${packageName} 没有声明 ${binName} 可执行文件`)
  return join(dirname(manifestPath), relativeBin)
}

function run(packageName, binName, args) {
  console.log(`\n[deepseek] ${binName} ${args.join(' ')}  (${plugin})`)
  const result = spawnSync(process.execPath, [packageBin(packageName, binName), ...args], {
    cwd: plugin,
    env: process.env,
    stdio: 'inherit',
  })
  if (result.error !== undefined) fail(result.error.message)
  if (result.status !== 0) process.exit(result.status ?? 1)
}

const typecheckOnly = process.argv.includes('--typecheck-only')
const unknown = process.argv.slice(2).filter(argument => argument !== '--typecheck-only')
if (unknown.length > 0) fail(`未知参数：${unknown.join(' ')}`)

run('typescript', 'tsc', ['--project', 'tsconfig.json', '--noEmit'])
if (typecheckOnly) process.exit(0)

rmSync(join(plugin, 'lib'), { recursive: true, force: true })
run('tsdown', 'tsdown', ['--config-loader', 'tsx'])

for (const filename of ['lib/index.js', 'lib/client.js', 'lib/client.js.map']) {
  if (!existsSync(join(plugin, filename))) fail(`Harness 插件构建后缺少 ${filename}`)
}
