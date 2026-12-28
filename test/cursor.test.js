import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { CursorProvider, cursorLoginUrl, cursorQuotaPool, parseCursorModels, parseCursorUsage } from '../src/providers/cursor.js'
import { CursorApiProvider } from '../src/providers/cursor-api.js'
import { agentRunPayload, connectJsonFrame, eventsFromAgent, execClientReply, interactionClientReply, resolveCursorEffort, resolveCursorModel, splitAgentTurns } from '../src/providers/cursor-agent.js'
import { createDpopKey, dpopHtu, dpopThumbprint, signDpopProof } from '../src/providers/cursor-dpop.js'
import { loginChallenge } from '../src/providers/grokbot-connect.js'
import { chatCompletionToCanonical } from '../src/openai/translate.js'

test('Cursor login URL uses glass surface and grok-build brand', () => {
  const url = new URL(cursorLoginUrl('challenge', 'uuid-1'))
  assert.equal(url.origin, 'https://cursor.com')
  assert.equal(url.pathname, '/loginDeepControl')
  assert.equal(url.searchParams.get('challenge'), 'challenge')
  assert.equal(url.searchParams.get('mode'), 'login')
  assert.equal(url.searchParams.get('surface'), 'glass')
  assert.equal(url.searchParams.get('brand'), 'grok-build')
  assert.equal(url.searchParams.get('redirectTarget'), null)
})

test('login challenge hashes the verifier string, matching the desktop client', () => {
  const verifier = Buffer.from('verifier-bytes').toString('base64url')
  assert.equal(loginChallenge(verifier), createHash('sha256').update(verifier).digest('base64url'))
})

test('DPoP proof is an ES256 JWT bound to the request URL', async () => {
  const key = await createDpopKey()
  assert.equal(dpopThumbprint(key.publicJwk), key.thumbprint)
  assert.equal(dpopHtu('https://api2.cursor.sh/auth/poll?uuid=1'), 'https://api2.cursor.sh/auth/poll')
  const proof = await signDpopProof({
    privateJwk: key.privateJwk,
    htm: 'post',
    htu: 'https://api2.cursor.sh/auth/poll?uuid=1',
    nowMs: 1_700_000_000_000,
    jti: 'proof-id',
  })
  const [headerPart, claimsPart, signature] = proof.split('.')
  const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString())
  const claims = JSON.parse(Buffer.from(claimsPart, 'base64url').toString())
  assert.equal(header.typ, 'dpop+jwt')
  assert.equal(header.alg, 'ES256')
  assert.equal(header.jwk.kty, 'EC')
  assert.equal(header.jwk.d, undefined)
  assert.equal(claims.htm, 'POST')
  assert.equal(claims.htu, 'https://api2.cursor.sh/auth/poll')
  assert.equal(claims.ath, undefined)
  assert.equal(Buffer.from(signature, 'base64url').length, 64)

  const bound = await signDpopProof({
    privateJwk: key.privateJwk,
    htm: 'POST',
    htu: 'https://api2.cursor.sh/aiserver.v1.AiService/AvailableModels',
    accessToken: 'access-token',
  })
  const boundClaims = JSON.parse(Buffer.from(bound.split('.')[1], 'base64url').toString())
  assert.equal(boundClaims.ath, createHash('sha256').update('access-token').digest('base64url'))
})

test('AvailableModels JSON becomes catalog rows and skips hidden models', () => {
  const models = parseCursorModels({
    models: [
      { name: 'composer-2.5', clientDisplayName: 'Composer 2.5', supportsImages: true, contextTokenLimit: 200000, defaultOn: true },
      { name: 'hidden-one', isHidden: true },
      {
        serverModelName: 'grok-4.7',
        name: 'Grok 4.7',
        parameterDefinitions: [{
          id: 'reasoning_effort',
          parameterType: { enumParameter: { values: [{ value: 'low' }, { value: 'high' }] } },
        }],
      },
    ],
  })
  assert.deepEqual(models.map((model) => model.id), ['composer-2.5', 'grok-4.7'])
  assert.equal(models[0].name, 'Composer 2.5')
  assert.equal(models[0].supportsImages, true)
  assert.equal(models[0].contextWindow, 200000)
  assert.equal(models[0].defaultOn, true)
  assert.deepEqual(models[1].efforts, ['low', 'high'])
})

test('period usage maps Auto and API percents and the billing cycle', () => {
  const usage = parseCursorUsage({
    billingCycleEnd: 1_800_000_000,
    planUsage: { autoPercentUsed: 12, apiPercentUsed: 40, totalPercentUsed: 20 },
  }, { planInfo: { planName: 'Pro', billingCycleEnd: 1_800_000_000 } })
  assert.equal(usage.plan, 'Pro')
  assert.equal(usage.windows.length, 2)
  assert.equal(usage.windows[0].scope, 'Auto')
  assert.equal(usage.windows[0].usedPercent, 12)
  assert.equal(usage.windows[1].scope, 'API')
  assert.equal(usage.windows[1].usedPercent, 40)
  assert.equal(usage.windows[0].resetsAt, 1_800_000_000_000)
  assert.equal(usage.subscription.status, 'active')
})

test('AgentService run folds system text into the user turn and keeps history', () => {
  const payload = agentRunPayload({
    model: 'composer-2.5-fast',
    messages: [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'stored' },
      { role: 'user', content: 'second' },
    ],
    tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
  }, { conversationId: 'conv-1', messageId: 'msg-1' })
  const run = payload.runRequest
  assert.equal(run.conversationId, 'conv-1')
  assert.equal(run.customSystemPrompt, undefined)
  assert.equal(run.excludeWorkspaceContext, undefined)
  assert.equal(run.action.userMessageAction.userMessage.mode, 'AGENT_MODE_AGENT')
  assert.match(run.action.userMessageAction.userMessage.text, /\[SYSTEM\]\nbe brief/)
  assert.match(run.action.userMessageAction.userMessage.text, /User: first/)
  assert.match(run.action.userMessageAction.userMessage.text, /Assistant: stored/)
  assert.match(run.action.userMessageAction.userMessage.text, /second/)
  assert.equal(run.action.userMessageAction.conversationHistory.messages[0].user.content[0].text.text, 'first')
  assert.equal(run.mcpTools.mcpTools[0].toolName, 'read_file')
  assert.equal(splitAgentTurns([{ role: 'user', content: 'hi' }]).current, 'hi')
})

test('OpenAI image parts stay on the canonical message and enter the Cursor run', () => {
  const png = 'data:image/png;base64,aGVsbG8='
  const canonical = chatCompletionToCanonical({
    model: 'cursor/composer-2.5',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this' }, { type: 'image_url', image_url: { url: png } }] }],
  })
  assert.equal(canonical.messages[0].content, 'what is this')
  assert.equal(canonical.messages[0].images[0].url, png)
  const payload = agentRunPayload({
    model: 'composer-2.5',
    messages: [{ role: 'user', content: 'what is this', images: [{ mimeType: 'image/png', data: 'aGVsbG8=' }] }],
  }, { conversationId: 'conv-img', messageId: 'msg-img' })
  assert.equal(payload.runRequest.clientSupportsInlineImages, true)
  assert.equal(payload.runRequest.action.userMessageAction.userMessage.selectedContext.selectedImages[0].data, 'aGVsbG8=')
  assert.equal(payload.runRequest.action.userMessageAction.userMessage.selectedContext.selectedImages[0].mimeType, 'image/png')
})

test('reasoning_effort becomes a requested model parameter', () => {
  const catalog = parseCursorModels({
    models: [{
      name: 'grok-4.7',
      parameterDefinitions: [{ id: 'reasoning_effort', parameterType: { enumParameter: { values: [{ value: 'low' }, { value: 'high' }] } } }],
      variants: [{
        legacySlug: 'grok-4.7-high',
        isDefaultNonMaxConfig: true,
        parameterValues: [{ id: 'reasoning_effort', value: 'high' }, { id: 'fast', value: 'false' }],
      }],
    }],
  })
  assert.deepEqual(resolveCursorEffort('grok-4.7', 'high', catalog), { model: 'grok-4.7-high', parameters: undefined })
  assert.deepEqual(resolveCursorModel('grok-4.7', undefined, catalog), { model: 'grok-4.7-high', parameters: undefined })
  assert.deepEqual(resolveCursorModel('grok-4.7-high', undefined, catalog), { model: 'grok-4.7-high', parameters: undefined })
  catalog[0].variants.push({
    legacySlug: 'grok-4.7-low',
    parameterValues: [{ id: 'reasoning_effort', value: 'low' }, { id: 'fast', value: 'false' }],
  })
  assert.deepEqual(resolveCursorEffort('grok-4.7-high', 'low', catalog), { model: 'grok-4.7-low', parameters: undefined })
  assert.throws(() => resolveCursorEffort('grok-4.7', 'max', catalog), /не поддерживает reasoning_effort/)
  const payload = agentRunPayload({
    model: 'grok-4.7',
    modelParameters: [{ id: 'reasoning_effort', value: 'high' }],
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.deepEqual(payload.runRequest.requestedModel.parameters, [{ id: 'reasoning_effort', value: 'high' }])
})

test('local Cursor tools and interaction queries are rejected without failing the turn', () => {
  const replies = []
  const events = eventsFromAgent(Buffer.concat([
    connectJsonFrame({ execServerMessage: { id: 3, execId: 'exec-read', readArgs: { path: 'a.js' } } }),
    connectJsonFrame({ interactionQuery: { id: 9, askQuestionInteractionQuery: { toolCallId: 'q1' } } }),
    connectJsonFrame({ interactionUpdate: { textDelta: { text: 'ok' } } }),
    connectJsonFrame({ interactionUpdate: { turnEnded: { inputTokens: 4, outputTokens: 1 } } }),
  ]), { send: (value) => replies.push(value) })
  assert.equal(replies[0].execClientMessage.readResult.rejected.reason.includes('недоступен'), true)
  assert.equal(replies[1].interactionResponse.askQuestionInteractionResponse.result.rejected.reason.includes('недоступен'), true)
  assert.equal(events.some((event) => event.type === 'error'), false)
  assert.equal(events.find((event) => event.type === 'text')?.text, 'ok')
  assert.equal(events.at(-1).finishReason, 'stop')
  assert.equal(execClientReply({ readArgs: { path: 'b.js' } }).execClientMessage.readResult.rejected.path, 'b.js')
  assert.equal(interactionClientReply({ id: 1, webSearchRequestQuery: {} }).interactionResponse.webSearchRequestResponse.rejected.reason.includes('недоступен'), true)
})

test('Cursor catalog stays short until showAllModels is on', async () => {
  const session = { accessToken: 'token', refreshToken: 'refresh', expiresAt: Date.now() + 3_600_000, accountKey: 'a' }
  const state = {
    accounts: { cursor: { default: 'a', accounts: { a: session } } },
    settings: { providerOptions: { cursor: { showAllModels: false } } },
  }
  const provider = new CursorProvider({ read: async () => state, update: async () => {} })
  provider.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    const models = body.useModelParameters
      ? [
        { name: 'default', defaultOn: true, supportsImages: true },
        { name: 'composer-2.5', defaultOn: true, vendor: { id: 'MODEL_VENDOR_ID_CURSOR' }, vendorName: 'cursor' },
        { name: 'claude-opus-5-5', defaultOn: true, vendor: { id: 'MODEL_VENDOR_ID_ANTHROPIC' }, vendorName: 'anthropic' },
        { name: 'hidden-variant', defaultOn: false },
      ]
      : [
        { name: 'default', defaultOn: true, supportsImages: true },
        { name: 'composer-2.5', vendorName: 'cursor' },
        { name: 'claude-opus-5-5', vendorName: 'anthropic' },
        { name: 'hidden-variant' },
        { name: 'grok-4.7-high' },
      ]
    return { ok: true, json: async () => ({ models }) }
  }
  const api = new CursorApiProvider(provider)
  assert.deepEqual((await provider.listModels()).map((model) => model.id), ['default', 'composer-2.5'])
  assert.deepEqual((await api.listModels()).map((model) => model.id), ['claude-opus-5-5'])
  state.settings.providerOptions.cursor.showAllModels = true
  assert.deepEqual((await provider.listModels()).map((model) => model.id), ['default', 'composer-2.5', 'grok-4.7-high'])
  assert.deepEqual((await api.listModels()).map((model) => model.id), ['claude-opus-5-5', 'hidden-variant'])
})

test('Cursor usage keeps Auto quota and Cursor API keeps API quota', async () => {
  const session = { accessToken: 'token', refreshToken: 'refresh', expiresAt: Date.now() + 3_600_000, accountKey: 'a' }
  const state = { accounts: { cursor: { default: 'a', accounts: { a: session } } }, settings: {} }
  const provider = new CursorProvider({ read: async () => state, update: async () => {} })
  provider.fetch = async (url) => ({
    ok: true,
    json: async () => String(url).includes('GetPlanInfo')
      ? { planInfo: { planName: 'Pro', billingCycleEnd: 1_800_000_000 } }
      : { billingCycleEnd: 1_800_000_000, planUsage: { autoPercentUsed: 12, apiPercentUsed: 40 } },
  })
  const auto = await provider.usage()
  const api = await new CursorApiProvider(provider).usage()
  assert.deepEqual(auto.windows.map((window) => window.scope), ['Auto'])
  assert.equal(auto.windows[0].usedPercent, 12)
  assert.deepEqual(api.windows.map((window) => window.scope), ['API'])
  assert.equal(api.windows[0].usedPercent, 40)
})

test('Cursor models split Auto and API quota pools', () => {
  assert.equal(cursorQuotaPool({ id: 'default' }), 'auto')
  assert.equal(cursorQuotaPool({ id: 'grok-4.7', vendorId: 'MODEL_VENDOR_ID_CURSOR' }), 'auto')
  assert.equal(cursorQuotaPool({ id: 'claude-opus-5-5', vendorName: 'anthropic' }), 'api')
})

test('AgentService frames become reasoning, text, usage, and a tool call', () => {
  const text = eventsFromAgent(Buffer.concat([
    connectJsonFrame({ interactionUpdate: { thinkingDelta: { text: 'plan' } } }),
    connectJsonFrame({ interactionUpdate: { textDelta: { text: 'ok' } } }),
    connectJsonFrame({ interactionUpdate: { turnEnded: { inputTokens: 12, outputTokens: 3, cacheReadTokens: 4 } } }),
  ]))
  assert.deepEqual(text.map((event) => event.type), ['reasoning', 'text', 'usage', 'done'])
  assert.equal(text[1].text, 'ok')
  assert.equal(text[2].inputTokens, 12)
  assert.equal(text.at(-1).finishReason, 'stop')

  const tool = eventsFromAgent(connectJsonFrame({
    execServerMessage: { execId: 'exec-1', mcpArgs: { toolCallId: 'call-1', toolName: 'read_file', args: { path: 'a' } } },
  }))
  assert.equal(tool[0].type, 'tool_call')
  assert.equal(tool[0].name, 'read_file')
  assert.equal(tool[0].arguments, '{"path":"a"}')
  assert.equal(tool.at(-1).finishReason, 'tool_calls')

  const pending = eventsFromAgent(connectJsonFrame({
    execServerMessage: { id: 7, execId: 'exec-state', mcpStateExecArgs: { kickOnly: false } },
  }))
  assert.deepEqual(pending.map((event) => event.type), ['done'])
  const reply = execClientReply({ id: 7, execId: 'exec-state', mcpStateExecArgs: {} }, [
    { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
  ])
  assert.equal(reply.execClientMessage.mcpStateExecResult.success.servers[0].tools[0].toolName, 'read_file')
})

test('Cursor stays disconnected until its own login', async () => {
  const provider = new CursorProvider({ read: async () => ({ accounts: {} }), update: async () => {} })
  assert.deepEqual(await provider.listModels(), [])
  assert.equal((await provider.usage()).supported, false)
  const events = []
  for await (const event of provider.stream({ model: 'composer-2.5', messages: [{ role: 'user', content: 'hi' }] })) events.push(event)
  assert.equal(events[0].code, 'not_authenticated')
})
