import assert from 'node:assert/strict'
import test from 'node:test'
import { stripDeepSeekCitationMarkers } from '../harness-plugins/recent-menu/src/client/citation-markers'

test('DeepSeek citation markers stay out of rendered answer text', () => {
  assert.equal(
    stripDeepSeekCitationMarkers(
      '今天是星期二[citation:2][citation:6][reference:7]。',
    ),
    '今天是星期二。',
  )
})
