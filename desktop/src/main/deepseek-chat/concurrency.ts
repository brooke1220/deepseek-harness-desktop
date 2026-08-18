export const DEEPSEEK_ACCOUNT_CONCURRENCY_LIMIT = 2
const MAX_WAITERS_PER_ACCOUNT = 64

export class AccountConcurrencyQueueFullError extends Error {}

export interface AccountConcurrencyLease {
  release: () => void
}

interface Waiter {
  signal?: AbortSignal
  resolve: (lease: AccountConcurrencyLease) => void
  reject: (error: unknown) => void
  onAbort: () => void
}

function abortReason(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException('Request was cancelled', 'AbortError')
}

function abortError(message: string): DOMException {
  return new DOMException(message, 'AbortError')
}

/** Limits in-flight DeepSeek work while keeping cancellation tied to callers. */
export class AccountConcurrencyLimiter {
  private readonly active = new Map<string, number>()
  private readonly waiters = new Map<string, Waiter[]>()
  private stopped = false

  public constructor(
    private readonly limit = DEEPSEEK_ACCOUNT_CONCURRENCY_LIMIT,
    private readonly maxWaitersPerAccount = MAX_WAITERS_PER_ACCOUNT,
  ) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Concurrency limit must be positive')
    if (!Number.isSafeInteger(maxWaitersPerAccount) || maxWaitersPerAccount < 0) {
      throw new Error('Concurrency waiter limit must be non-negative')
    }
  }

  public async acquire(accountKey: string, signal?: AbortSignal): Promise<AccountConcurrencyLease> {
    if (accountKey.trim() === '') throw new Error('Account key must be non-empty')
    signal?.throwIfAborted()
    if (this.stopped) throw abortError('Concurrency limiter is stopped')
    if ((this.active.get(accountKey) ?? 0) < this.limit) return this.grant(accountKey)

    const accountWaiters = this.waiters.get(accountKey) ?? []
    if (accountWaiters.length >= this.maxWaitersPerAccount) {
      throw new AccountConcurrencyQueueFullError('DeepSeek account request queue is full')
    }
    return await new Promise<AccountConcurrencyLease>((resolve, reject) => {
      const waiter: Waiter = {
        signal,
        resolve,
        reject,
        onAbort: () => {},
      }
      waiter.onAbort = () => {
        const pending = this.waiters.get(accountKey)
        if (pending !== undefined) {
          const index = pending.indexOf(waiter)
          if (index >= 0) pending.splice(index, 1)
          if (pending.length === 0) this.waiters.delete(accountKey)
        }
        reject(abortReason(signal))
      }
      signal?.addEventListener('abort', waiter.onAbort, { once: true })
      accountWaiters.push(waiter)
      this.waiters.set(accountKey, accountWaiters)
    })
  }

  public cancelAll(reason: unknown = abortError('Concurrency limiter was stopped')): void {
    for (const [accountKey, accountWaiters] of this.waiters) {
      this.waiters.delete(accountKey)
      for (const waiter of accountWaiters) {
        waiter.signal?.removeEventListener('abort', waiter.onAbort)
        waiter.reject(reason)
      }
    }
  }

  public stop(reason: unknown = abortError('Concurrency limiter was stopped')): void {
    this.stopped = true
    this.cancelAll(reason)
  }

  public activeCount(accountKey: string): number {
    return this.active.get(accountKey) ?? 0
  }

  public waitingCount(accountKey: string): number {
    return this.waiters.get(accountKey)?.length ?? 0
  }

  private grant(accountKey: string): AccountConcurrencyLease {
    this.active.set(accountKey, (this.active.get(accountKey) ?? 0) + 1)
    let released = false
    return {
      release: () => {
        if (released) return
        released = true
        const active = this.active.get(accountKey) ?? 0
        if (active <= 1) this.active.delete(accountKey)
        else this.active.set(accountKey, active - 1)
        this.drain(accountKey)
      },
    }
  }

  private drain(accountKey: string): void {
    if (this.stopped) return
    const accountWaiters = this.waiters.get(accountKey)
    if (accountWaiters === undefined) return
    while ((this.active.get(accountKey) ?? 0) < this.limit && accountWaiters.length > 0) {
      const waiter = accountWaiters.shift()!
      waiter.signal?.removeEventListener('abort', waiter.onAbort)
      if (waiter.signal?.aborted === true) {
        waiter.reject(abortReason(waiter.signal))
        continue
      }
      waiter.resolve(this.grant(accountKey))
    }
    if (accountWaiters.length === 0) this.waiters.delete(accountKey)
  }
}
