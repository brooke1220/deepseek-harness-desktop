import { parentPort } from 'node:worker_threads'
import type { DeepSeekPowChallenge } from './protocol'

interface SolveRequest {
  wasmBytes: ArrayBuffer
  challenge: DeepSeekPowChallenge
}

interface SolveResult {
  answer?: number
  error?: string
}

type WasmFunction = (...args: number[]) => unknown

function wasmFunction(
  exports: WebAssembly.Exports,
  name: string,
  arity: number,
): WasmFunction {
  const candidate = exports[name]
  if (typeof candidate !== 'function' || candidate.length !== arity) {
    throw new Error(`WASM export ${name}/${arity} is unavailable`)
  }
  return candidate as WasmFunction
}

function wasmAllocator(exports: WebAssembly.Exports): WasmFunction {
  const named = exports.__wbindgen_malloc
  if (typeof named === 'function' && named.length === 2) return named as WasmFunction
  const candidates = Object.entries(exports)
    .filter(([name, value]) => name.startsWith('__wbindgen_export_')
      && typeof value === 'function'
      && value.length === 2)
    .map(([, value]) => value as WasmFunction)
  if (candidates.length !== 1) throw new Error('WASM allocator export is unavailable')
  return candidates[0]
}

function writeString(
  memory: WebAssembly.Memory,
  allocate: WasmFunction,
  value: string,
): { pointer: number; length: number } {
  const bytes = new TextEncoder().encode(value)
  const pointer = allocate(bytes.byteLength, 1)
  if (typeof pointer !== 'number' || !Number.isSafeInteger(pointer) || pointer < 0) {
    throw new Error('WASM allocator returned an invalid pointer')
  }
  new Uint8Array(memory.buffer).set(bytes, pointer)
  return { pointer, length: bytes.byteLength }
}

async function solve(request: SolveRequest): Promise<number> {
  const module = await WebAssembly.compile(request.wasmBytes)
  if (WebAssembly.Module.imports(module).length !== 0) {
    throw new Error('WASM module unexpectedly requires imports')
  }
  const instance = await WebAssembly.instantiate(module, {})
  const memory = instance.exports.memory
  if (!(memory instanceof WebAssembly.Memory)) throw new Error('WASM memory export is unavailable')

  const adjustStack = wasmFunction(instance.exports, '__wbindgen_add_to_stack_pointer', 1)
  const wasmSolve = wasmFunction(instance.exports, 'wasm_solve', 6)
  const allocate = wasmAllocator(instance.exports)
  const returnPointer = adjustStack(-16)
  if (typeof returnPointer !== 'number' || !Number.isSafeInteger(returnPointer)) {
    throw new Error('WASM stack pointer is invalid')
  }

  try {
    const challenge = writeString(memory, allocate, request.challenge.challenge)
    const prefix = writeString(
      memory,
      allocate,
      `${request.challenge.salt}_${request.challenge.expireAt}_`,
    )
    wasmSolve(
      returnPointer,
      challenge.pointer,
      challenge.length,
      prefix.pointer,
      prefix.length,
      request.challenge.difficulty,
    )

    const view = new DataView(memory.buffer)
    const solved = view.getInt32(returnPointer, true)
    const answer = view.getFloat64(returnPointer + 8, true)
    if (solved === 0) throw new Error('WASM solver found no solution')
    if (!Number.isSafeInteger(answer) || answer < 0) {
      throw new Error('WASM solver returned an invalid answer')
    }
    return answer
  } finally {
    adjustStack(16)
  }
}

const port = parentPort
if (port === null) throw new Error('DeepSeek PoW worker requires a parent port')

port.once('message', (request: SolveRequest) => {
  void solve(request).then(
    answer => port.postMessage({ answer } satisfies SolveResult),
    (error: unknown) => port.postMessage({
      error: error instanceof Error ? error.message : String(error),
    } satisfies SolveResult),
  )
})
