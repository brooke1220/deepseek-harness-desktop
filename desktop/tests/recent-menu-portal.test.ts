import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from '../../harness/node_modules/jsdom/lib/api.js'
import { observePortalHost } from '../harness-plugins/recent-menu/src/client/portal-host'

interface FrameHarness {
  cancel: (handle: number) => void
  flush: () => void
  request: (callback: FrameRequestCallback) => number
}

function createFrameHarness(): FrameHarness {
  let nextHandle = 0
  const callbacks = new Map<number, FrameRequestCallback>()
  return {
    request: callback => {
      const handle = ++nextHandle
      callbacks.set(handle, callback)
      return handle
    },
    cancel: handle => { callbacks.delete(handle) },
    flush: () => {
      const pending = [...callbacks.values()]
      callbacks.clear()
      pending.forEach(callback => { callback(performance.now()) })
    },
  }
}

async function flushMutationObserver(frames: FrameHarness): Promise<void> {
  await Promise.resolve()
  frames.flush()
  await Promise.resolve()
}

function createHarness(): {
  document: Document
  frames: FrameHarness
  host: HTMLElement
  stop: () => void
} {
  const dom = new JSDOM('<!doctype html><main><div role="tree" aria-label="Sessions"></div></main>')
  const document = dom.window.document
  const frames = createFrameHarness()
  const host = document.createElement('div')
  host.dataset.desktopRecentMenuHost = ''
  const stop = observePortalHost({
    document,
    host,
    findTarget: () => document.querySelector<HTMLElement>('[role="tree"]'),
    onTargetChange: () => {},
    requestFrame: frames.request,
    cancelFrame: frames.cancel,
  })
  return { document, frames, host, stop }
}

test('recent menu remains after workspaces when the portal mounts first', async () => {
  const harness = createHarness()
  const tree = harness.document.querySelector<HTMLElement>('[role="tree"]')
  assert.ok(tree)
  assert.equal(tree.lastElementChild, harness.host)

  const workspace = harness.document.createElement('div')
  workspace.dataset.workspaceId = 'workspace-1'
  tree.append(workspace)
  await flushMutationObserver(harness.frames)

  assert.deepEqual([...tree.children], [workspace, harness.host])
  harness.stop()
})

test('recent menu mounts after workspaces that are already rendered', () => {
  const dom = new JSDOM('<!doctype html><main><div role="tree"><div data-workspace-id="workspace-1"></div></div></main>')
  const document = dom.window.document
  const tree = document.querySelector<HTMLElement>('[role="tree"]')
  assert.ok(tree)
  const workspace = tree.firstElementChild
  const frames = createFrameHarness()
  const host = document.createElement('div')
  const stop = observePortalHost({
    document,
    host,
    findTarget: () => document.querySelector<HTMLElement>('[role="tree"]'),
    onTargetChange: () => {},
    requestFrame: frames.request,
    cancelFrame: frames.cancel,
  })

  assert.deepEqual([...tree.children], [workspace, host])
  stop()
})

test('recent menu follows a replaced workspace tree and remains last', async () => {
  const harness = createHarness()
  const oldTree = harness.document.querySelector<HTMLElement>('[role="tree"]')
  assert.ok(oldTree)
  const nextTree = harness.document.createElement('div')
  nextTree.setAttribute('role', 'tree')
  const workspace = harness.document.createElement('div')
  nextTree.append(workspace)
  oldTree.replaceWith(nextTree)
  await flushMutationObserver(harness.frames)

  assert.equal(harness.host.parentElement, nextTree)
  assert.deepEqual([...nextTree.children], [workspace, harness.host])
  harness.stop()
})
