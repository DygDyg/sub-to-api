import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/storage/store.js'
import { ProviderRegistry } from '../src/gateway/registry.js'
import { GatewayService } from '../src/gateway/service.js'
import { createAppServer } from '../src/http/server.js'
import { BaseProvider } from '../src/providers/base.js'
import { apiKeysOf, keyAllowsModel, keyModelsOf } from '../src/network.js'

class TwoModels extends BaseProvider {
  async listAccounts() {
    return [{ key: 'a', label: 'a', isDefault: true }]
  }

  async listModels() {
    return [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }]
  }

  async *stream() {
    yield { type: 'text', text: 'ok' }
    yield { type: 'usage', inputTokens: 8, outputTokens: 2 }
    yield { type: 'done', finishReason: 'stop' }
  }
}

test('API key keeps a model allowlist and treats a missing list as all models', () => {
  assert.equal(keyModelsOf({ label: 'Дом' }), undefined)
  assert.deepEqual(keyModelsOf({ models: ['grok/one', 'grok/one', 'bad'] }), ['grok/one'])
  assert.equal(keyAllowsModel(undefined, 'grok/two'), true)
  assert.equal(keyAllowsModel(['grok/one'], 'grok/two'), false)
  assert.deepEqual(apiKeysOf({ apiKeys: [{ id: 'a', label: 'Дом', key: 'one', models: ['grok/one'] }] })[0].models, ['grok/one'])
})

test('restricted API key sees and calls only its models, and stats stay per key', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sub-to-api-keys-'))
  const store = new Store(join(directory, 'state.json'))
  await store.update((state) => {
    state.settings.apiKeyScope = 'localhost'
    state.settings.apiKeys = [
      { id: 'a', label: 'Дом', key: 'one', models: ['grok/one'] },
      { id: 'b', label: 'Ноут', key: 'two' },
    ]
    state.settings.apiKey = 'one'
  })
  const service = new GatewayService(store, new ProviderRegistry([new TwoModels('grok', 'Grok')]))
  const server = createAppServer(service, store)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const chat = (key, model) => fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello' }] }),
  })
  try {
    const saved = await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        apiKeys: [
          { id: 'a', label: 'Дом', key: 'one', models: ['grok/one'] },
          { id: 'b', label: 'Ноут', key: 'two' },
        ],
      }),
    })
    assert.equal(saved.status, 200)
    assert.deepEqual((await saved.json()).apiKeys[0].models, ['grok/one'])

    const homeModels = await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer one' } })
    assert.deepEqual((await homeModels.json()).data.map((model) => model.id), ['grok/one'])
    const laptopModels = await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer two' } })
    assert.deepEqual((await laptopModels.json()).data.map((model) => model.id).sort(), ['grok/one', 'grok/two'])

    assert.equal((await chat('one', 'grok/two')).status, 403)
    assert.equal((await chat('one', 'grok/one')).status, 200)
    assert.equal((await chat('two', 'grok/two')).status, 200)

    const overview = await (await fetch(`${base}/api/overview`)).json()
    assert.equal(overview.keyUsage.find((row) => row.key === 'Дом').requests, 1)
    assert.equal(overview.keyUsage.find((row) => row.key === 'Ноут').requests, 1)

    const homeStats = await (await fetch(`${base}/api/stats?key=${encodeURIComponent('Дом')}`)).json()
    assert.deepEqual(homeStats.models.map((model) => model.model), ['grok/one'])
    assert.equal(homeStats.models[0].total, 10)
    const allStats = await (await fetch(`${base}/api/stats`)).json()
    assert.deepEqual(allStats.keys, ['Дом', 'Ноут'])
    assert.equal(allStats.byKey.find((row) => row.key === 'Дом').total, 10)
    assert.equal(allStats.byKey.find((row) => row.key === 'Ноут').total, 10)
  } finally {
    server.close()
  }
})
