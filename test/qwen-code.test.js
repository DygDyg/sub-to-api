import assert from 'node:assert/strict'
import { test } from 'node:test'
import { QwenCodeProvider } from '../src/providers/qwen-code.js'

const AUTH = 'https://auth.qwen.ai/api/oauth'
const API = 'https://api.qwen.ai/compatible-mode/v1'
const key = 'qwen:123'
const wire = { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 900, token_type: 'Bearer' }
const rotated = { ...wire, access_token: 'access-2', refresh_token: 'refresh-2' }
const request = { model: 'test-model', messages: [{ role: 'user', content: 'hello' }] }

function memoryStore(session) {
  const state = { accounts: session ? { 'qwen-code': { default: key, accounts: { [key]: session } } } : {} }
  return { read: async () => structuredClone(state), update: async (fn) => { await fn(state); return structuredClone(state) } }
}

function savedSession() {
  return { accessToken: wire.access_token, refreshToken: wire.refresh_token, expiresAt: Date.now() + 900_000, plan: 'Plus' }
}

async function collect(items) {
  const events = []
  for await (const event of items) events.push(event)
  return events
}

function stream() {
  return new Response([
    { choices: [{ delta: { content: 'hello', tool_calls: [{ index: 0, id: 'tool-1', function: { name: 'read', arguments: '{' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '}' } }] }, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } },
  ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n')
}

function device() {
  return Response.json({ device_code: 'internal-code', user_code: 'ABCD-EFGH', expires_in: 30, interval: 1 })
}

test('Qwen Code enters by device code, keeps credentials private, lists account models and revokes on logout', async () => {
  const store = memoryStore()
  let revoked = false
  const provider = new QwenCodeProvider(store, { fetch: async (url, init) => {
    assert.equal(init.redirect, 'error')
    if (url === `${AUTH}/device/code`) {
      assert.equal(init.body.get('client_id'), 'qwen-code-cli')
      assert.equal(init.body.get('scope'), 'model:invoke profile:read')
      return device()
    }
    if (url === `${AUTH}/token`) {
      assert.equal(init.body.get('device_code'), 'internal-code')
      assert.equal(init.body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:device_code')
      return Response.json(wire)
    }
    if (url === `${AUTH}/userinfo`) {
      assert.equal(init.headers.authorization, 'Bearer access-1')
      return Response.json({ sub: '123', email: 'user@example.test', member_type: 'plus' })
    }
    if (url === `${API}/models`) {
      assert.equal(init.headers.authorization, 'Bearer access-1')
      return Response.json({ data: [{ id: 'test-model', context_window_tokens: 32000 }] })
    }
    assert.equal(url, `${AUTH}/revoke`)
    assert.equal(init.body.get('token'), 'refresh-1')
    revoked = true
    return new Response(null, { status: 204 })
  } })
  assert.deepEqual(await provider.listModels(), [])
  const login = await provider.beginLogin()
  assert.equal(new URL(login.authorizeUrl).searchParams.get('user_code'), login.userCode)
  assert.doesNotMatch(JSON.stringify(login), /internal-code/)
  const account = await provider.completeLogin()
  assert.equal(account.key, key)
  assert.equal(account.plan, 'Plus')
  assert.equal(account.isDefault, true)
  assert.doesNotMatch(JSON.stringify(await provider.listAccounts()), /access-1|refresh-1/)
  assert.deepEqual(await provider.listModels(), [{ id: 'test-model', name: 'test-model', contextWindow: 32000, supportsTools: true }])
  await provider.removeAccount(key)
  assert.equal(revoked, true)
  assert.deepEqual(await provider.listAccounts(), [])
})

test('Qwen Code cancels pending login without exchanging the device code', async () => {
  const provider = new QwenCodeProvider(memoryStore(), { fetch: async (url) => {
    assert.equal(url, `${AUTH}/device/code`)
    return device()
  } })
  await provider.beginLogin()
  const pending = provider.completeLogin()
  provider.cancelLogin()
  await assert.rejects(pending, { code: 'login_cancelled' })
  assert.deepEqual(await provider.listAccounts(), [])
})

test('Qwen Code shares token rotation after concurrent 401 responses and preserves SSE tools and usage', async () => {
  const store = memoryStore(savedSession())
  let refreshes = 0
  let rejected = 0
  const provider = new QwenCodeProvider(store, { fetch: async (url, init) => {
    assert.equal(init.redirect, 'error')
    if (url === `${AUTH}/token`) {
      refreshes++
      assert.equal(init.body.get('refresh_token'), 'refresh-1')
      return Response.json(rotated)
    }
    assert.equal(url, `${API}/chat/completions`)
    const body = JSON.parse(init.body)
    assert.equal(body.model, request.model)
    assert.equal(body.stream_options.include_usage, true)
    assert.equal(body.prompt_cache_key, undefined)
    if (init.headers.authorization === 'Bearer access-1') {
      rejected++
      return new Response(null, { status: 401 })
    }
    assert.equal(init.headers.authorization, 'Bearer access-2')
    return stream()
  } })
  const [first, second] = await Promise.all([collect(provider.stream(request)), collect(provider.stream(request))])
  assert.deepEqual(first, second)
  assert.deepEqual(first.map((event) => event.type), ['text', 'tool_call', 'usage', 'done'])
  assert.equal(first[1].arguments, '{}')
  assert.equal(first[2].inputTokens, 7)
  assert.equal(rejected, 2)
  assert.equal(refreshes, 1)
  assert.equal((await store.read()).accounts['qwen-code'].accounts[key].refreshToken, 'refresh-2')
})

test('Qwen Code returns rate limits without rotating credentials', async () => {
  let requests = 0
  const provider = new QwenCodeProvider(memoryStore(savedSession()), { fetch: async (url) => {
    requests++
    assert.equal(url, `${API}/chat/completions`)
    return new Response(null, { status: 429 })
  } })
  assert.deepEqual(await collect(provider.stream(request)), [{ type: 'error', text: 'Qwen Code: HTTP 429', status: 429, code: 'rate_limit' }])
  assert.equal(requests, 1)
})
