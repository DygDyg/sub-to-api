import assert from 'node:assert/strict'
import test from 'node:test'
import { cursorApiId, extraInstances, instanceId, instanceLabel, nextSuffix, providerKind } from '../src/providers/instances.js'
import { proxyFor } from '../src/proxy.js'

test('provider suffix builds a second instance id and default number', () => {
  assert.equal(instanceId('cursor', ''), 'cursor')
  assert.equal(instanceId('cursor', '2'), 'cursor2')
  assert.equal(cursorApiId('cursor'), 'cursor_api')
  assert.equal(cursorApiId('cursor2'), 'cursor_api2')
  assert.equal(providerKind('cursor_api2'), 'cursor')
  assert.equal(providerKind('claude2'), 'claude')
  assert.equal(providerKind('grokbot2'), 'grokbot')
  assert.equal(instanceLabel('cursor', 'cursor2'), 'Cursor 2')
  assert.equal(instanceLabel('cursor', 'cursor_api2'), 'Cursor API 2')
  assert.equal(nextSuffix('cursor', ['cursor', 'cursor_api']), '2')
  assert.equal(nextSuffix('cursor', ['cursor', 'cursor2', 'cursor_api', 'cursor_api2']), '3')
})

test('saved extra instances are restored from settings and accounts', () => {
  const extras = extraInstances({
    settings: { providerInstances: [{ id: 'claude2', kind: 'claude', suffix: '2' }] },
    accounts: { cursor2: { default: 'a', accounts: { a: {} } } },
  })
  assert.deepEqual(extras.map((item) => item.id).sort(), ['claude2', 'cursor2'])
})

test('proxy falls back from a suffixed provider to the original kind', () => {
  const settings = { proxy: { enabled: true, url: 'http://global:8080' }, providerProxies: { cursor: 'socks5://own:1080' } }
  assert.equal(proxyFor(settings, 'cursor2'), 'socks5://own:1080')
  assert.equal(proxyFor(settings, 'cursor_api'), 'socks5://own:1080')
  assert.equal(proxyFor({ ...settings, providerProxies: { cursor: 'socks5://own:1080', cursor2: 'direct' } }, 'cursor2'), '')
})
