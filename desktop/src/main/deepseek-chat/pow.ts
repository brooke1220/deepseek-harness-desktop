import type { Session } from 'electron'
import type { Worker } from 'node:worker_threads'
import createPowWorker from './pow-worker?nodeWorker'
import type { DeepSeekPowChallenge } from './protocol'

export const DEEPSEEK_POW_WASM_URL =
  'https://fe-static.deepseek.com/chat/static/sha3_wasm_bg.7b9ca65ddd.wasm'

const MAX_WASM_BYTES = 1024 * 1024

interface WorkerResult {
  answer?: unknown
  error?: unknown
}

function abortError(): Error {
  const error = new Error('DeepSeek PoW 计算已取消')
  error.name = 'AbortError'
  return error
}

function validateWasm(bytes: ArrayBuffer): void {
  const view = new Uint8Array(bytes)
  if (view.byteLength === 0 || view.byteLength > MAX_WASM_BYTES) {
    throw new Error('DeepSeek PoW WASM 文件大小异常')
  }
  if (view.byteLength < 8
    || view[0] !== 0x00
    || view[1] !== 0x61
    || view[2] !== 0x73
    || view[3] !== 0x6d
    || view[4] !== 0x01
    || view[5] !== 0x00
    || view[6] !== 0x00
    || view[7] !== 0x00) {
    throw new Error('DeepSeek PoW WASM 文件格式异常')
  }
}

export class DeepSeekPowSolver {
  private wasmBytes: Promise<ArrayBuffer> | undefined

  public constructor(private readonly browserSession: Session) {}

  public async solve(challenge: DeepSeekPowChallenge, signal: AbortSignal): Promise<number> {
    if (signal.aborted) throw abortError()
    const wasmBytes = await this.loadWasm()
    if (signal.aborted) throw abortError()
    return await this.solveInWorker(wasmBytes, challenge, signal)
  }

  private async loadWasm(): Promise<ArrayBuffer> {
    if (this.wasmBytes !== undefined) return await this.wasmBytes
    const pending = (async () => {
      const response = await this.browserSession.fetch(DEEPSEEK_POW_WASM_URL, {
        method: 'GET',
        credentials: 'omit',
      })
      if (!response.ok) {
        throw new Error(`DeepSeek PoW WASM 下载失败（HTTP ${response.status}）`)
      }
      const bytes = await response.arrayBuffer()
      validateWasm(bytes)
      return bytes
    })()
    this.wasmBytes = pending
    try {
      return await pending
    } catch (error) {
      if (this.wasmBytes === pending) this.wasmBytes = undefined
      throw error
    }
  }

  private async solveInWorker(
    wasmBytes: ArrayBuffer,
    challenge: DeepSeekPowChallenge,
    signal: AbortSignal,
  ): Promise<number> {
    const worker = createPowWorker({ name: 'deepseek-pow' })
    return await new Promise<number>((resolve, reject) => {
      let settled = false
      const finish = (result: () => void): void => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        worker.removeAllListeners()
        void worker.terminate()
        result()
      }
      const onAbort = (): void => finish(() => reject(abortError()))
      worker.once('message', (message: WorkerResult) => {
        if (typeof message.answer === 'number' && Number.isSafeInteger(message.answer)) {
          finish(() => resolve(message.answer as number))
          return
        }
        const detail = typeof message.error === 'string' ? message.error : 'unknown worker result'
        finish(() => reject(new Error(`DeepSeek PoW 计算失败：${detail}`)))
      })
      worker.once('error', error => finish(() => reject(error)))
      worker.once('exit', code => {
        finish(() => reject(new Error(`DeepSeek PoW worker 未返回结果（退出码 ${code}）`)))
      })
      signal.addEventListener('abort', onAbort, { once: true })
      worker.postMessage({ wasmBytes, challenge })
    })
  }
}
