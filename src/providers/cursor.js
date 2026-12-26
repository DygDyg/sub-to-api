import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { providerError } from '../auth/oauth.js'
import { SessionProvider } from './session-provider.js'
import { cursorChecksum, loginChallenge } from './grokbot-connect.js'
import { createDpopKey, isDpopSession, signDpopProof } from './cursor-dpop.js'
import { agentRunPayload, connectJsonFrame, resolveCursorModel, streamAgent } from './cursor-agent.js'

const API = 'https://api2.cursor.sh'
const LOGIN_MS = 180_000
const FALLBACK_VERSION = '3.35.11'

export class CursorProvider extends SessionProvider {
  #attempt

  constructor(store, options = {}) { super(store, options.id || 'cursor', options.label || 'Cursor'); this.kind = 'cursor' }

  async beginLogin() {
    this.cancelLogin()
    const verifier = randomBytes(32).toString('base64url')
    const attempt = {
      uuid: randomUUID(),
      verifier,
      challenge: loginChallenge(verifier),
      machineId: randomBytes(32).toString('hex'),
      sessionId: randomUUID(),
      clientKey: randomBytes(32).toString('hex'),
      controller: new AbortController(),
    }
    attempt.dpop = await createDpopKey()
    attempt.bound = await this.#bindLogin(attempt)
    if (!attempt.bound) attempt.dpop = undefined
    attempt.done = this.#poll(attempt)
    attempt.done.catch(() => undefined)
    this.#attempt = attempt
    return {
      authorizeUrl: cursorLoginUrl(attempt.challenge, attempt.uuid),
      instructions: 'Подтвердите вход Cursor в браузере. Вернитесь сюда и нажмите «Завершить вход»: поле callback оставьте пустым.',
    }
  }

  async completeLogin() {
    if (!this.#attempt) throw Object.assign(new Error('Сначала начните вход'), { status: 409 })
    const attempt = this.#attempt
    const payload = await attempt.done
    this.#attempt = undefined
    const accessToken = payload.accessToken || payload.access_token
    const refreshToken = payload.refreshToken || payload.refresh_token
    if (!accessToken || !refreshToken) throw new Error('Cursor не вернул токен')
    const tokenType = payload.token_type === 'DPoP' || payload.tokenType === 'DPoP' || String(refreshToken).startsWith('session_rt_') ? 'DPoP' : 'Bearer'
    const draft = {
      accessToken,
      refreshToken,
      tokenType,
      expiresAt: expiry(accessToken, payload),
      machineId: attempt.machineId,
      sessionId: attempt.sessionId,
      clientKey: attempt.clientKey,
      ...(tokenType === 'DPoP' && attempt.dpop ? { dpop: attempt.dpop.privateJwk, dpopJkt: attempt.dpop.thumbprint } : {}),
      ...(payload.selectedTeamId || payload.selected_team_id ? { teamId: String(payload.selectedTeamId || payload.selected_team_id) } : {}),
    }
    const profile = await this.#profile(draft).catch(() => ({}))
    const session = { ...draft, account: profile.email || subject(accessToken) || 'cursor', plan: profile.plan }
    const key = session.account
    await this.store.update((state) => {
      state.accounts[this.id] = { default: key, accounts: { [key]: { ...session, accountKey: key } } }
    })
    return { key, label: session.account, plan: session.plan, expiresAt: session.expiresAt, isDefault: true }
  }

  cancelLogin() {
    this.#attempt?.controller.abort()
    this.#attempt = undefined
  }

  async refresh(session) {
    if (isDpopSession(session) && !session.dpop?.d) {
      throw new Error('Cursor не может обновить сессию без ключа DPoP')
    }
    const url = `${API}/oauth/token`
    const body = JSON.stringify({ grant_type: 'refresh_token', refresh_token: session.refreshToken })
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json',
      ...loginPollHeaders(session),
    }
    if (session.dpop?.d) headers.dpop = await signDpopProof({ privateJwk: session.dpop, htm: 'POST', htu: url })
    const response = await this.fetch(url, { method: 'POST', headers, body })
    if (!response.ok) throw await providerError(response, 'Cursor refresh')
    const tokens = await response.json()
    const accessToken = tokens.access_token || tokens.accessToken
    if (!accessToken) throw new Error('Cursor не обновил токен')
    const refreshToken = tokens.refresh_token || tokens.refreshToken || session.refreshToken
    return {
      accessToken,
      refreshToken,
      tokenType: tokens.token_type === 'DPoP' || String(refreshToken).startsWith('session_rt_') ? 'DPoP' : (session.tokenType || 'Bearer'),
      expiresAt: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : expiry(accessToken, tokens),
    }
  }

  async listModels(_account, signal, pool = 'auto') {
    const session = await this.session().catch(() => undefined)
    if (!session) return []
    const showAll = Boolean((await this.store.read()).settings?.providerOptions?.[this.id]?.showAllModels)
    const models = await this.#models(session, signal, showAll).catch(() => [])
    return models.filter((model) => cursorQuotaPool(model) === pool).map(publicCursorModel)
  }

  async usage(_account, signal, pool) {
    const session = await this.session().catch(() => undefined)
    if (!session) return { supported: false, windows: [], fetchedAt: Date.now() }
    const [period, plan] = await Promise.all([
      this.#json(session, '/aiserver.v1.DashboardService/GetCurrentPeriodUsage', {}, signal),
      this.#json(session, '/aiserver.v1.DashboardService/GetPlanInfo', {}, signal).catch(() => undefined),
    ])
    if (!period.ok) return { supported: true, windows: [], error: `HTTP ${period.status}`, fetchedAt: Date.now() }
    const snapshot = parseCursorUsage(period.payload, plan?.payload)
    if (pool === 'api') return { ...snapshot, windows: snapshot.windows.filter((window) => window.scope === 'API' || !window.scope) }
    if (pool === 'auto') return snapshot
    return snapshot
  }

  async *streamWithSession(request, session) {
    try {
      yield* this.#stream(request, session)
    } catch (error) {
      if (error.status !== 401) throw error
      yield* this.#stream(request, await this.session(session.accountKey, true))
    }
  }

  async *#stream(request, session) {
    const prepared = await this.#prepare(request, session)
    const url = `${API}/agent.v1.AgentService/Run`
    const headers = await cursorAuthHeaders(session, { url, method: 'POST', connect: true })
    headers['content-type'] = 'application/connect+json'
    headers.accept = 'application/connect+json'
    let controller
    const body = new ReadableStream({
      start(next) {
        controller = next
        next.enqueue(connectJsonFrame(agentRunPayload(prepared)))
      },
    })
    const closeBody = () => {
      try { controller?.close() } catch { /* already closed */ }
    }
    const response = await this.fetch(url, {
      method: 'POST',
      headers,
      body,
      duplex: 'half',
      signal: request.signal,
    })
    if (!response.ok) {
      closeBody()
      throw await providerError(response, 'Cursor')
    }
    try {
      yield* streamAgent(response.body, {
        tools: request.tools,
        send: (value) => controller.enqueue(connectJsonFrame(value)),
      })
    } finally {
      closeBody()
    }
  }

  async #bindLogin(attempt) {
    const url = `${API}/auth/login_intent`
    try {
      const response = await this.fetch(url, {
        method: 'POST',
        headers: { ...loginPollHeaders(attempt), 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ uuid: attempt.uuid, challenge: attempt.challenge, dpop_jkt: attempt.dpop.thumbprint, dpopOnly: true }),
        signal: AbortSignal.timeout(10_000),
      })
      return response.ok
    } catch {
      return false
    }
  }

  async #poll(attempt) {
    const deadline = Date.now() + LOGIN_MS
    while (Date.now() < deadline) {
      if (attempt.controller.signal.aborted) throw new Error('Вход отменён')
      const response = await this.#pollOnce(attempt)
      if (response.status === 404 || response.status === 204) {
        await delay(1000, attempt.controller.signal)
        continue
      }
      if (response.status === 403) throw new Error('Cursor отказал во входе')
      if (response.status === 401) {
        await delay(1000, attempt.controller.signal)
        continue
      }
      if (!response.ok) throw await providerError(response, 'Cursor login')
      const payload = await response.json().catch(() => ({}))
      if (payload.accessToken || payload.access_token) return payload
      await delay(1000, attempt.controller.signal)
    }
    throw new Error('Время входа истекло')
  }

  async #pollOnce(attempt) {
    if (attempt.bound && attempt.dpop) {
      const url = `${API}/auth/poll`
      const proof = await signDpopProof({ privateJwk: attempt.dpop.privateJwk, htm: 'POST', htu: url })
      return this.fetch(url, {
        method: 'POST',
        headers: { ...loginPollHeaders(attempt), 'content-type': 'application/json', accept: 'application/json', dpop: proof },
        body: JSON.stringify({ uuid: attempt.uuid, verifier: attempt.verifier }),
        signal: attempt.controller.signal,
      })
    }
    const url = new URL(`${API}/auth/poll`)
    url.searchParams.set('uuid', attempt.uuid)
    url.searchParams.set('verifier', attempt.verifier)
    return this.fetch(url, { headers: loginPollHeaders(attempt), signal: attempt.controller.signal })
  }

  async #profile(session) {
    const result = await this.#json(session, '/aiserver.v1.DashboardService/GetMe', {})
    if (!result.ok) return {}
    const payload = result.payload ?? {}
    return { email: payload.email, plan: payload.plan || payload.subscriptionStatus || payload.membershipType }
  }

  async #prepare(request, session) {
    const messages = []
    for (const message of request.messages ?? []) {
      messages.push({ ...message, images: await this.#images(message.images, request.signal) })
    }
    const catalog = await this.#models(session, request.signal, true, true).catch(() => [])
    const resolved = resolveCursorModel(request.model, request.reasoningEffort, catalog)
    return { ...request, model: resolved.model, messages, modelParameters: resolved.parameters }
  }

  async #images(images, signal) {
    if (!images?.length) return undefined
    const resolved = []
    for (const image of images) resolved.push(await this.#image(image, signal))
    return resolved
  }

  async #image(image, signal) {
    const url = String(image?.url ?? '')
    const data = /^data:([^;,]+)?(;base64)?,(.*)$/i.exec(url)
    if (data) {
      const mimeType = image.mimeType || data[1] || 'image/png'
      const bytes = data[2] ? Buffer.from(data[3], 'base64') : Buffer.from(decodeURIComponent(data[3]))
      if (!bytes.length || bytes.length > 8_000_000) throw Object.assign(new Error('Картинка пустая или больше 8 МБ'), { status: 400, code: 'invalid_request' })
      return { mimeType, data: bytes.toString('base64') }
    }
    if (!/^https?:\/\//i.test(url)) throw Object.assign(new Error('Картинка должна быть data URL или http(s)'), { status: 400, code: 'invalid_request' })
    const response = await this.fetch(url, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000) })
    if (!response.ok) throw Object.assign(new Error('Не удалось скачать картинку'), { status: 400, code: 'invalid_request' })
    const bytes = Buffer.from(await response.arrayBuffer())
    if (!bytes.length || bytes.length > 8_000_000) throw Object.assign(new Error('Картинка пустая или больше 8 МБ'), { status: 400, code: 'invalid_request' })
    const mimeType = image.mimeType || response.headers.get('content-type')?.split(';')[0] || 'image/png'
    return { mimeType, data: bytes.toString('base64') }
  }

  async #models(session, signal, showAll = false, parameters = !showAll) {
    const timeout = AbortSignal.timeout(8_000)
    const result = await this.#json(session, '/aiserver.v1.AiService/AvailableModels', parameters ? { useModelParameters: true } : {}, signal ? AbortSignal.any([signal, timeout]) : timeout)
    if (!result.ok) return []
    let models = parseCursorModels(result.payload)
    if (parameters && !models.length) {
      const fallback = await this.#json(session, '/aiserver.v1.AiService/AvailableModels', {}, signal ? AbortSignal.any([signal, timeout]) : timeout)
      if (fallback.ok) models = parseCursorModels(fallback.payload)
    }
    if (showAll || parameters === false) return models
    const picked = models.filter((model) => model.defaultOn || model.visibleInRoutedModelView)
    return picked.length ? picked : models
  }

  async #json(session, path, body, signal) {
    const url = `${API}${path}`
    const response = await this.fetch(url, {
      method: 'POST',
      headers: await cursorAuthHeaders(session, { url, method: 'POST' }),
      body: JSON.stringify(body),
      signal,
    })
    const payload = await response.json().catch(() => undefined)
    return { ok: response.ok, status: response.status, payload }
  }
}

/** @param {string} challenge @param {string} uuid */
export function cursorLoginUrl(challenge, uuid) {
  const url = new URL('https://cursor.com/loginDeepControl')
  url.searchParams.set('challenge', challenge)
  url.searchParams.set('uuid', uuid)
  url.searchParams.set('mode', 'login')
  url.searchParams.set('supportsSelectedTeamLogin', 'true')
  url.searchParams.set('surface', 'glass')
  url.searchParams.set('brand', 'grok-build')
  return url.toString()
}

export function parseCursorModels(payload) {
  const rows = payload?.models ?? payload?.data ?? []
  if (Array.isArray(rows) && rows.length) {
    return rows.flatMap((model) => {
      if (model?.isHidden || model?.is_hidden) return []
      const id = model.serverModelName || model.server_model_name || model.modelId || model.id || model.name
      if (!id) return []
      const effort = effortParam(model)
      return [{
        id,
        name: model.clientDisplayName || model.client_display_name || model.displayName || model.name || id,
        contextWindow: Number(model.contextTokenLimit || model.context_token_limit) || undefined,
        supportsTools: model.supportsAgent !== false && model.supports_agent !== false,
        supportsImages: Boolean(model.supportsImages ?? model.supports_images),
        defaultOn: Boolean(model.defaultOn ?? model.default_on),
        visibleInRoutedModelView: Boolean(model.visibleInRoutedModelView ?? model.visible_in_routed_model_view),
        vendorId: model.vendor?.id || model.vendor_id || '',
        vendorName: model.vendorName || model.vendor_name || model.vendor?.displayName || '',
        ...(effort.values.length ? { efforts: effort.values, effortId: effort.id } : {}),
        ...(model.variants?.length ? { variants: model.variants } : {}),
      }]
    })
  }
  const names = payload?.modelNames ?? payload?.model_names ?? []
  if (!Array.isArray(names)) return []
  return names.filter(Boolean).map((id) => ({ id, name: id, supportsTools: true, supportsImages: false }))
}

export function parseCursorUsage(period, planPayload) {
  const usage = period?.planUsage || period?.plan_usage || {}
  const plan = planPayload?.planInfo || planPayload?.plan_info || {}
  const cycleEnd = timeMs(period?.billingCycleEnd ?? period?.billing_cycle_end ?? plan.billingCycleEnd ?? plan.billing_cycle_end)
  const windows = []
  pushPercent(windows, 'Auto', pick(usage, 'autoPercentUsed', 'auto_percent_used'), cycleEnd)
  pushPercent(windows, 'API', pick(usage, 'apiPercentUsed', 'api_percent_used'), cycleEnd)
  if (!windows.length) pushPercent(windows, undefined, pick(usage, 'totalPercentUsed', 'total_percent_used'), cycleEnd)
  const snapshot = {
    supported: true,
    plan: plan.planName || plan.plan_name || period?.plan,
    windows,
    fetchedAt: Date.now(),
  }
  if (!windows.length) snapshot.error = 'Cursor не вернул квоту'
  const ends = timeMs(plan.cancelsAt ?? plan.cancels_at ?? plan.billingCycleEnd ?? plan.billing_cycle_end ?? cycleEnd)
  if (ends) {
    snapshot.subscription = {
      status: ends <= Date.now() ? 'expired' : 'active',
      expiresAt: ends,
      periodEndsAt: ends,
    }
  }
  return snapshot
}

export async function cursorAuthHeaders(session, request = {}) {
  const url = request.url || `${API}/`
  const method = request.method || 'POST'
  const headers = {
    ...clientHeaders(session),
    accept: request.connect ? 'application/connect+proto' : 'application/json',
    'content-type': request.connect ? 'application/connect+proto' : 'application/json',
    'connect-protocol-version': '1',
  }
  if (!session?.accessToken) return headers
  if (isDpopSession(session) && session.dpop?.d) {
    headers.authorization = `DPoP ${session.accessToken}`
    headers.dpop = await signDpopProof({
      privateJwk: session.dpop,
      htm: method,
      htu: url,
      accessToken: session.accessToken,
    })
  } else {
    headers.authorization = `Bearer ${session.accessToken}`
  }
  return headers
}

function loginPollHeaders(session) {
  return {
    ...clientHeaders(session),
    accept: 'application/json',
  }
}

function clientHeaders(session = {}) {
  const headers = {
    'x-cursor-client-type': 'glass',
    'x-cursor-client-version': clientVersion(),
    'x-cursor-client-os': process.platform,
    'x-cursor-client-device-type': 'desktop',
    'x-cursor-client-layout': 'glass',
    'x-glass-brand': 'grok-build',
    'x-ghost-mode': 'true',
    'x-request-id': randomUUID(),
    'x-session-id': session.sessionId || randomUUID(),
    accept: 'application/json',
  }
  if (session.machineId) headers['x-cursor-checksum'] = cursorChecksum(session.machineId)
  if (session.clientKey) headers['x-client-key'] = session.clientKey
  if (session.teamId) headers['x-cursor-team-id'] = String(session.teamId)
  return headers
}

function effortParam(model) {
  const defs = model.parameterDefinitions ?? model.parameter_definitions ?? []
  const effort = defs.find((item) => /effort/i.test(item?.id || item?.name || ''))
  const values = effort?.parameterType?.enumParameter?.values
    ?? effort?.parameter_type?.enum_parameter?.values
    ?? effort?.parameterType?.enum_parameter?.values
    ?? []
  return { id: effort?.id || 'reasoning_effort', values: values.map((item) => item.value).filter(Boolean) }
}

export function cursorQuotaPool(model) {
  const id = String(model?.id ?? '')
  const vendor = String(model?.vendorId || model?.vendorName || '').toLowerCase()
  if (id === 'default' || vendor === 'model_vendor_id_cursor' || vendor === 'cursor') return 'auto'
  if (!vendor && /^(grok-|composer-|cursor-grok-|cursor-composer-)/.test(id)) return 'auto'
  return 'api'
}

function publicCursorModel(model) {
  const { defaultOn, visibleInRoutedModelView, variants, effortId, vendorId, vendorName, ...rest } = model
  return rest
}

function clientVersion() {
  const candidates = [
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs', 'cursor', 'resources', 'app', 'package.json'),
    join(homedir(), '.local', 'share', 'cursor', 'resources', 'app', 'package.json'),
    '/usr/share/cursor/resources/app/package.json',
    '/opt/cursor/resources/app/package.json',
    '/opt/Cursor/resources/app/package.json',
  ].filter(Boolean)
  for (const file of candidates) {
    if (!existsSync(file)) continue
    try {
      const version = JSON.parse(readFileSync(file, 'utf8')).version
      if (typeof version === 'string' && version) return version
    } catch { /* next path */ }
  }
  return FALLBACK_VERSION
}

function pushPercent(windows, scope, value, resetsAt) {
  const used = Number(value)
  if (!Number.isFinite(used)) return
  windows.push({
    kind: 'other',
    usedPercent: used,
    ...(scope ? { scope } : {}),
    ...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
  })
}

function pick(object, camel, snake) {
  return object?.[camel] ?? object?.[snake]
}

function timeMs(value) {
  if (value == null || value === '') return undefined
  const numeric = Number(value)
  if (Number.isFinite(numeric) && numeric > 0) return numeric < 1e12 ? numeric * 1000 : numeric
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function expiry(token, payload) {
  if (payload?.expires_in) return Date.now() + Number(payload.expires_in) * 1000
  const exp = Number(subjectPayload(token)?.exp)
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : Date.now() + 60 * 60_000
}

function subject(token) {
  const payload = subjectPayload(token)
  return payload?.email || payload?.sub
}

function subjectPayload(token) {
  const part = String(token).split('.')[1]
  if (!part) return undefined
  try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) } catch { return undefined }
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(new Error('Вход отменён'))
    }, { once: true })
  })
}
