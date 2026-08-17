import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const testsDirectory = import.meta.dirname
const runner = resolve(testsDirectory, '../../harness/node_modules/tsx/dist/loader.mjs')
const tests = readdirSync(testsDirectory)
  .filter(filename => filename.endsWith('.test.ts'))
  .sort()
  .map(filename => join(testsDirectory, filename))
const result = spawnSync(process.execPath, ['--import', runner, '--test', ...tests], { stdio: 'inherit' })

if (result.error !== undefined) throw result.error
process.exit(result.status ?? 1)
