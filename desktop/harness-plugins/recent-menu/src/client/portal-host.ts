export interface PortalHostObserverOptions {
  document: Document
  host: HTMLElement
  findTarget: () => HTMLElement | null
  onTargetChange: (target: HTMLElement | null) => void
  requestFrame?: (callback: FrameRequestCallback) => number
  cancelFrame?: (handle: number) => void
}

export function keepPortalHostLast(target: HTMLElement, host: HTMLElement): void {
  if (host.parentElement !== target || target.lastElementChild !== host) {
    target.append(host)
  }
}

export function observePortalHost({
  document,
  host,
  findTarget,
  onTargetChange,
  requestFrame,
  cancelFrame,
}: PortalHostObserverOptions): () => void {
  const view = document.defaultView
  if (view === null) throw new Error('Portal host requires a window')

  const request = requestFrame ?? (callback => view.requestAnimationFrame(callback))
  const cancel = cancelFrame ?? (handle => { view.cancelAnimationFrame(handle) })
  let currentTree: HTMLElement | null = null
  let publishedTarget: HTMLElement | null = null
  let frameRequest: number | undefined
  let disposed = false

  const publish = (target: HTMLElement | null): void => {
    if (publishedTarget === target) return
    publishedTarget = target
    onTargetChange(target)
  }
  const reconcile = (): void => {
    frameRequest = undefined
    if (disposed) return

    const nextTree = findTarget()
    if (nextTree === null) {
      currentTree = null
      host.remove()
      publish(null)
      return
    }

    currentTree = nextTree
    keepPortalHostLast(nextTree, host)
    publish(host)
  }
  const schedule = (): void => {
    if (frameRequest !== undefined) return
    frameRequest = request(reconcile)
  }
  const observer = new view.MutationObserver(() => {
    if (
      currentTree === null
      || !currentTree.isConnected
      || host.parentElement !== currentTree
      || currentTree.lastElementChild !== host
    ) {
      schedule()
    }
  })

  observer.observe(document.documentElement, { childList: true, subtree: true })
  reconcile()

  return () => {
    disposed = true
    observer.disconnect()
    if (frameRequest !== undefined) cancel(frameRequest)
    host.remove()
  }
}
