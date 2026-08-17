import assert from 'node:assert/strict'
import test from 'node:test'
import { formatConversationTime } from '../harness-plugins/recent-menu/src/client/recent-menu-time'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const NOW = 2_000_000_000_000

test('recent conversation time uses the same compact buckets as Harness', () => {
  assert.equal(formatConversationTime(NOW, NOW), '刚刚')
  assert.equal(formatConversationTime(NOW - 59 * MINUTE, NOW), '59分钟')
  assert.equal(formatConversationTime(NOW - 7 * HOUR, NOW), '7小时')
  assert.equal(formatConversationTime(NOW - 6 * DAY, NOW), '6天')
  assert.equal(formatConversationTime(NOW - 60 * DAY, NOW), '2个月')
  assert.equal(formatConversationTime(NOW - 730 * DAY, NOW), '2年')
  assert.equal(formatConversationTime(NOW + HOUR, NOW), '刚刚')
})
