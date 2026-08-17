import assert from 'node:assert/strict'
import test from 'node:test'
import { chromiumUserAgent } from '../src/main/deepseek-chat/browser-identity'

test('embedded login identifies the actual Chromium engine without an Electron product token', () => {
  const version = '138.0.7204.35'
  const userAgent = chromiumUserAgent(version, 'darwin')

  assert.match(userAgent, new RegExp(`Chrome/${version.replaceAll('.', '\\.')}`))
  assert.match(userAgent, /Macintosh; Intel Mac OS X 10_15_7/)
  assert.doesNotMatch(userAgent, /Electron|DeepSeek Desktop/i)
})

test('embedded login generates platform-appropriate Chromium user agents', () => {
  assert.match(chromiumUserAgent('138.0.7204.35', 'win32'), /Windows NT 10\.0; Win64; x64/)
  assert.match(chromiumUserAgent('138.0.7204.35', 'linux'), /X11; Linux x86_64/)
  assert.throws(() => chromiumUserAgent('invalid', 'darwin'), /Chromium version/)
})
