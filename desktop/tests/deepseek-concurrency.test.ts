import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AccountConcurrencyLimiter,
  AccountConcurrencyQueueFullError,
} from '../src/main/deepseek-chat/concurrency'

test('limits each account to two active requests and drains waiters in order', async () => {
  const limiter = new AccountConcurrencyLimiter(2)
  const first = await limiter.acquire('account-a')
  const second = await limiter.acquire('account-a')
  const thirdPromise = limiter.acquire('account-a')

  assert.equal(limiter.activeCount('account-a'), 2)
  assert.equal(limiter.waitingCount('account-a'), 1)

  first.release()
  const third = await thirdPromise
  assert.equal(limiter.activeCount('account-a'), 2)
  assert.equal(limiter.waitingCount('account-a'), 0)

  second.release()
  third.release()
  assert.equal(limiter.activeCount('account-a'), 0)
})

test('cancels a queued request without consuming a slot', async () => {
  const limiter = new AccountConcurrencyLimiter(1)
  const active = await limiter.acquire('account-a')
  const controller = new AbortController()
  const queued = limiter.acquire('account-a', controller.signal)

  controller.abort()
  await assert.rejects(queued, error => error instanceof DOMException && error.name === 'AbortError')
  assert.equal(limiter.waitingCount('account-a'), 0)
  assert.equal(limiter.activeCount('account-a'), 1)

  active.release()
  assert.equal(limiter.activeCount('account-a'), 0)
})

test('keeps release idempotent while draining the next waiter', async () => {
  const limiter = new AccountConcurrencyLimiter(1)
  const first = await limiter.acquire('account-a')
  const queued = limiter.acquire('account-a')

  first.release()
  first.release()
  const second = await queued
  assert.equal(limiter.activeCount('account-a'), 1)

  second.release()
  assert.equal(limiter.activeCount('account-a'), 0)
})

test('rejects new waiters when an account queue is full', async () => {
  const limiter = new AccountConcurrencyLimiter(1, 1)
  const active = await limiter.acquire('account-a')
  const queued = limiter.acquire('account-a')

  await assert.rejects(
    limiter.acquire('account-a'),
    error => error instanceof AccountConcurrencyQueueFullError,
  )
  assert.equal(limiter.waitingCount('account-a'), 1)

  active.release()
  const drained = await queued
  drained.release()
})

test('does not couple different accounts', async () => {
  const limiter = new AccountConcurrencyLimiter(2)
  const accountAFirst = await limiter.acquire('account-a')
  const accountASecond = await limiter.acquire('account-a')
  const accountB = await limiter.acquire('account-b')

  assert.equal(limiter.activeCount('account-a'), 2)
  assert.equal(limiter.activeCount('account-b'), 1)
  assert.equal(limiter.waitingCount('account-a'), 0)

  accountAFirst.release()
  accountASecond.release()
  accountB.release()
})

test('stop rejects queued requests and does not leave waiters behind', async () => {
  const limiter = new AccountConcurrencyLimiter(1)
  const active = await limiter.acquire('account-a')
  const queued = limiter.acquire('account-a')

  limiter.stop()
  await assert.rejects(queued, error => error instanceof DOMException && error.name === 'AbortError')
  assert.equal(limiter.waitingCount('account-a'), 0)
  await assert.rejects(
    limiter.acquire('account-a'),
    error => error instanceof DOMException && error.name === 'AbortError',
  )

  active.release()
  assert.equal(limiter.activeCount('account-a'), 0)
})

test('rejects an already aborted request before it enters the queue', async () => {
  const limiter = new AccountConcurrencyLimiter(1)
  const controller = new AbortController()
  controller.abort()

  await assert.rejects(
    limiter.acquire('account-a', controller.signal),
    error => error instanceof DOMException && error.name === 'AbortError',
  )
  assert.equal(limiter.activeCount('account-a'), 0)
  assert.equal(limiter.waitingCount('account-a'), 0)
})
