import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyBackup, backupFilename, buildBackup, parseBackup } from '../src/backup.js'
import { Store } from '../src/storage/store.js'
import { ProviderRegistry } from '../src/gateway/registry.js'
import { GatewayService } from '../src/gateway/service.js'
import { BaseProvider } from '../src/providers/base.js'

test('backup packs settings accounts and pools without journal', () => {
  const backup = buildBackup({
    settings: { port: 9000, apiKey: 'sta_secret', customProviders: [{ id: 'or' }] },
    accounts: { claude: { default: 'a', accounts: { a: { refreshToken: 'tok' } } } },
    pools: [{ id: 'fast', name: 'Fast', members: [] }],
    requests: [{ id: 1 }],
    usageStats: { totals: [1], recent: [2] },
  }, { appVersion: '0.4.25', now: () => new Date('2026-11-29T12:00:00.000Z') })

  assert.equal(backup.format, 'sub-to-api-backup')
  assert.equal(backup.version, 1)
  assert.equal(backup.appVersion, '0.4.25')
  assert.equal(backup.exportedAt, '2026-11-29T12:00:00.000Z')
  assert.equal(backup.settings.apiKey, 'sta_secret')
  assert.equal(backup.accounts.claude.accounts.a.refreshToken, 'tok')
  assert.equal(backup.pools[0].id, 'fast')
  assert.equal(backup.requests, undefined)
  assert.equal(backup.usageStats, undefined)
  assert.equal(backupFilename(new Date('2026-11-29T12:00:00.000Z')), 'sub-to-api-backup-2026-11-29.json')
})

test('parseBackup rejects foreign or newer files', () => {
  assert.throws(() => parseBackup('{'), /JSON/)
  assert.throws(() => parseBackup({ format: 'other', version: 1, settings: {} }), /не файл/)
  assert.throws(() => parseBackup({ format: 'sub-to-api-backup', version: 99, settings: {} }), /новее/)
  assert.throws(() => parseBackup({ format: 'sub-to-api-backup', version: 1 }), /нет настроек/)
  const ok = parseBackup(JSON.stringify({ format: 'sub-to-api-backup', version: 1, settings: { port: 1 }, accounts: {}, pools: [] }))
  assert.equal(ok.settings.port, 1)
})

test('applyBackup keeps local port by default and restores accounts', () => {
  const state = {
    settings: { host: '127.0.0.1', port: 8787, exposure: 'localhost', settingsExposure: 'localhost' },
    accounts: {},
    pools: [],
    requests: [{ id: 'keep-me' }],
  }
  const backup = buildBackup({
    settings: {
      host: '0.0.0.0',
      port: 9999,
      exposure: 'internet',
      settingsExposure: 'internet',
      apiKey: 'sta_moved',
      settingsKey: 'set_moved',
      customProviders: [{ id: 'openrouter', label: 'OR', protocol: 'openai', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk' }],
    },
    accounts: { grok: { default: 'g1', accounts: { g1: { token: 'x' } } } },
    pools: [{ id: 'all', name: 'All', members: ['grok/a'] }],
  })
  const summary = applyBackup(state, backup, { keepListen: true })
  assert.equal(state.settings.port, 8787)
  assert.equal(state.settings.host, '0.0.0.0')
  assert.equal(state.settings.exposure, 'internet')
  assert.equal(state.settings.apiKey, 'sta_moved')
  assert.equal(state.accounts.grok.accounts.g1.token, 'x')
  assert.equal(state.pools[0].id, 'all')
  assert.equal(state.requests[0].id, 'keep-me')
  assert.equal(summary.portChanged, false)
  assert.equal(summary.hostChanged, true)
  assert.equal(summary.customProviders, 1)

  applyBackup(state, backup, { keepListen: false })
  assert.equal(state.settings.port, 9999)
})

test('GatewayService export/import round-trips through the store', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'backup-'))
  const store = new Store(join(dir, 'state.json'))
  await store.update((state) => {
    state.settings.apiKey = 'sta_one'
    state.settings.port = 8787
    state.accounts = { claude: { default: 'c1', accounts: { c1: { refreshToken: 'rt' } } } }
    state.pools = [{ id: 'p1', name: 'Pool', strategy: 'priority', members: [] }]
    state.requests = [{ id: 'journal' }]
  })
  const service = new GatewayService(store, new ProviderRegistry([new BaseProvider('claude', 'Claude')]))
  const { backup, filename } = await service.exportBackup()
  assert.match(filename, /^sub-to-api-backup-\d{4}-\d{2}-\d{2}\.json$/)
  assert.equal(backup.accounts.claude.accounts.c1.refreshToken, 'rt')

  await store.update((state) => {
    state.settings.apiKey = 'sta_other'
    state.settings.port = 8787
    state.accounts = {}
    state.pools = []
  })
  const imported = await service.importBackup(backup, { keepListen: true })
  assert.equal(imported.ok, true)
  const state = await store.read()
  assert.equal(state.settings.apiKey, 'sta_one')
  assert.equal(state.accounts.claude.accounts.c1.refreshToken, 'rt')
  assert.equal(state.pools[0].id, 'p1')
  assert.equal(state.requests[0].id, 'journal')
})
