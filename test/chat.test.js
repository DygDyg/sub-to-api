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

class EchoProvider extends BaseProvider {
  async listAccounts() {
    return [{ key: 'a', label: 'a', isDefault: true }]
  }

  async listModels() {
    return [{ id: 'echo', name: 'Echo', supportsImages: true, efforts: ['low', 'high'] }]
  }

  async *stream(request) {
    const last = request.messages.at(-1)
    yield { type: 'reasoning', text: 'think' }
    yield { type: 'text', text: `${request.model}:${last?.content ?? ''}:${request.reasoningEffort ?? ''}` }
    const cache = last?.content === 'ping' ? { cacheReadTokens: 3 } : last?.content === 'stream' ? { cacheReadTokens: 0, cacheWriteTokens: 2 } : {}
    yield { type: 'usage', inputTokens: 4, outputTokens: 2, ...cache }
    yield { type: 'done', finishReason: 'stop' }
  }
}

test('settings chat talks to a model without the public API key', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sub-to-api-chat-'))
  const store = new Store(join(directory, 'state.json'))
  await store.ensureApiKey()
  await store.update((state) => { state.settings.apiKeyScope = 'localhost' })
  const service = new GatewayService(store, new ProviderRegistry([new EchoProvider('grok', 'Grok')]))
  const server = createAppServer(service, store)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const denied = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grok/echo', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(denied.status, 401)

    const catalog = await (await fetch(`${base}/api/catalog`)).json()
    assert.equal(catalog.data[0].id, 'grok/echo')
    assert.deepEqual(catalog.data[0].efforts, ['low', 'high'])

    const completion = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'grok/echo',
        reasoning_effort: 'high',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    })
    assert.equal(completion.status, 200)
    const body = await completion.json()
    assert.equal(body.choices[0].message.content, 'echo:ping:high')
    assert.equal(body.choices[0].message.reasoning_content, 'think')

    const stream = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'grok/echo',
        stream: true,
        messages: [{ role: 'user', content: 'stream' }],
      }),
    })
    assert.equal(stream.status, 200)
    assert.match(stream.headers.get('content-type') ?? '', /text\/event-stream/)
    const text = await stream.text()
    assert.match(text, /echo:stream:/)
    assert.match(text, /\[DONE\]/)

    const noCacheData = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grok/echo', messages: [{ role: 'user', content: 'unknown' }] }),
    })
    assert.equal(noCacheData.status, 200)
    await noCacheData.json()

    const journal = await (await fetch(`${base}/api/journal`)).json()
    const [unknown, miss, hit] = journal.requests
    assert.equal(unknown.keyLabel, 'Чат')
    assert.equal(unknown.status, 'ok')
    assert.equal(unknown.inputTokens, 4)
    assert.equal(unknown.cacheHit, undefined)
    assert.equal(unknown.cacheReadTokens, undefined)
    assert.equal(miss.cacheHit, false)
    assert.equal(miss.cacheReadTokens, 0)
    assert.equal(miss.cacheWriteTokens, 2)
    assert.equal(hit.cacheHit, true)
    assert.equal(hit.cacheReadTokens, 3)
  } finally {
    server.close()
  }
})

test('settings chat rejects a body without messages', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sub-to-api-chat-bad-'))
  const store = new Store(join(directory, 'state.json'))
  const service = new GatewayService(store, new ProviderRegistry([new EchoProvider('grok', 'Grok')]))
  const server = createAppServer(service, store)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'grok/echo' }),
    })
    assert.equal(response.status, 400)
  } finally {
    server.close()
  }
})
