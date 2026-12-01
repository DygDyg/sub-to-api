import { setTimeout as delay } from 'node:timers/promises'
import { createProviderFetch } from '../proxy.js'
import { openAIBody, streamOpenAI } from './custom.js'
import { SessionProvider } from './session-provider.js'

const AUTH = 'https://auth.qwen.ai/api/oauth'
const API = 'https://api.qwen.ai/compatible-mode/v1'
const MEMBER_API = 'https://sg-member.qwen.com/api/member'
const ENTITLEMENT_API = 'https://sg-entitlement.qwen.com/api/entitlement'
const CHAT_QUERY = 'biz_id=ai_qwen&chat_client=h5&device=pc&fr=pc&pr=qwen-i18n'
const CLIENT_ID = 'qwen-code-cli'
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'

function failure(message, status, code) {
  return Object.assign(new Error(message), { status, code })
}

function authFailure(response, payload) {
  const messages = {
    authorization_pending: 'Qwen ожидает подтверждения входа.',
    slow_down: 'Qwen просит реже проверять подтверждение входа.',
    access_denied: 'Вход в Qwen не подтверждён.',
    expired_token: 'Время входа в Qwen истекло. Начните заново.',
    invalid_grant: 'Сессия Qwen истекла. Подключите аккаунт заново.',
  }
  const code = typeof payload?.error === 'string' && Object.hasOwn(messages, payload.error) ? payload.error : 'provider_error'
  const retryAfter = response.headers.get('retry-after')
  const seconds = Number(retryAfter)
  const retryAfterMs = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now()
  return Object.assign(failure(messages[code] ?? `Вход Qwen: HTTP ${response.status}`, code === 'invalid_grant' ? 401 : response.status, code), { retryAfterMs: Math.max(0, retryAfterMs || 0) })
}

function tokens(payload) {
  if (!payload?.access_token || typeof payload.access_token !== 'string' || !payload.refresh_token || typeof payload.refresh_token !== 'string' || !Number.isFinite(payload.expires_in) || payload.expires_in <= 0) {
    throw failure('Qwen вернул некорректные данные сессии.', 502, 'invalid_response')
  }
  return { accessToken: payload.access_token, refreshToken: payload.refresh_token, expiresAt: Date.now() + payload.expires_in * 1000 }
}

function notConnected() {
  return failure('Qwen Code не подключён.', 401, 'not_authenticated')
}

const PLAN_NAMES = { plus: 'Plus', pro: 'Pro' }

/** Разбирает 402 insufficient_quota от шлюза Qwen. @param {any} payload */
export function parseQwenQuota(payload) {
  const detail = payload?.error && typeof payload.error === 'object' ? payload.error : payload
  if (!detail || detail.code !== 'insufficient_quota') return undefined
  const quota = detail.quota && typeof detail.quota === 'object' ? detail.quota : {}
  const reset = Number(quota.reset_at)
  const resetsAt = Number.isInteger(reset) && Number.isFinite(reset * 1000) ? reset * 1000 : undefined
  const member = typeof quota.member_type === 'string' ? quota.member_type.toLowerCase() : undefined
  return {
    ...(resetsAt ? { resetsAt } : {}),
    ...(member ? { member } : {}),
  }
}

export function qwenQuotaMessage(quota) {
  if (!quota) return 'Недельные кредиты Qwen Code исчерпаны.'
  if (quota.resetsAt && quota.resetsAt > Date.now()) {
    return `Недельные кредиты Qwen Code исчерпаны. Сброс: ${new Date(quota.resetsAt).toLocaleString('ru-RU')}.`
  }
  return 'Недельные кредиты Qwen Code исчерпаны. Дождитесь сброса или смените тариф.'
}

export function qwenPlanName(memberType) {
  const key = String(memberType ?? '').trim().toLowerCase()
  return PLAN_NAMES[key] || (key ? key[0].toUpperCase() + key.slice(1) : undefined)
}

/** @param {any} payload ответ sg-entitlement .../agent/usage */
export function parseQwenAgentUsage(payload) {
  const data = payload?.data && typeof payload.data === 'object' ? payload.data : payload
  if (!data || typeof data !== 'object') return undefined
  const remaining = Number(data.remainingPercent)
  const resetAt = Number(data.resetAt)
  const member = typeof data.memberType === 'string' ? data.memberType.toLowerCase() : undefined
  if (!Number.isFinite(remaining) && !Number.isFinite(resetAt) && !member) return undefined
  return {
    ...(Number.isFinite(remaining) ? { remainingPercent: Math.min(100, Math.max(0, remaining)) } : {}),
    ...(Number.isInteger(resetAt) && resetAt > 0 ? { resetAt } : {}),
    ...(member ? { member } : {}),
    ...(typeof data.status === 'string' ? { status: data.status } : {}),
  }
}

/** @param {any} payload ответ sg-member .../level/query */
export function parseQwenMemberLevel(payload) {
  const data = payload?.data && typeof payload.data === 'object' ? payload.data : payload
  if (!data || typeof data !== 'object') return undefined
  const expireTime = Number(data.expireTime)
  const member = typeof data.memberType === 'string' ? data.memberType.toLowerCase() : undefined
  if (!member && !Number.isFinite(expireTime)) return undefined
  return {
    ...(member ? { member } : {}),
    ...(typeof data.memberName === 'string' && data.memberName ? { memberName: data.memberName } : {}),
    ...(Number.isInteger(expireTime) && expireTime > 0 ? { expireTime } : {}),
    ...(typeof data.productId === 'string' ? { productId: data.productId } : {}),
  }
}

/** Недельные кредиты Agent/Qwen Code из .../credits/query. @param {any} payload */
export function parseQwenTaskCredits(payload) {
  const data = payload?.data && typeof payload.data === 'object' ? payload.data : payload
  const rows = data?.entitlements
  if (!Array.isArray(rows)) return undefined
  const row = rows.find((item) => item?.entitlementCode === 'task_assistant')
  if (!row) return undefined
  const balance = Number(row.balance)
  const total = Number(row.total)
  const expireAt = Number(row.expireAt)
  if (!Number.isFinite(balance) || !Number.isFinite(total) || total <= 0) return undefined
  return {
    balance,
    total,
    usedPercent: Math.min(100, Math.max(0, ((total - balance) / total) * 100)),
    ...(Number.isInteger(expireAt) && expireAt > 0 ? { resetAt: expireAt } : {}),
  }
}

export class QwenCodeProvider extends SessionProvider {
  loginKind = 'device'
  #attempt
  #refreshes = new Map()

  constructor(store, { fetch = createProviderFetch(store, 'qwen-code') } = {}) {
    super(store, 'qwen-code', 'Qwen Code')
    this.fetch = fetch
  }

  async #auth(path, { form, accessToken, signal } = {}) {
    const timeout = AbortSignal.timeout(30_000)
    const response = await this.fetch(`${AUTH}/${path}`, {
      method: form ? 'POST' : 'GET',
      headers: {
        accept: 'application/json',
        ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      },
      ...(form ? { body: new URLSearchParams({ client_id: CLIENT_ID, ...form }) } : {}),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: 'error',
    })
    const payload = await response.json().catch(() => undefined)
    if (!response.ok) throw authFailure(response, payload)
    return payload
  }

  async beginLogin() {
    this.cancelLogin()
    const controller = new AbortController()
    const { signal } = controller
    const attempt = { controller }
    this.#attempt = attempt
    const issuedAt = Date.now()
    try {
      const device = await this.#auth('device/code', { form: { scope: 'model:invoke profile:read' }, signal })
      signal.throwIfAborted()
      if (typeof device?.device_code !== 'string' || !device.device_code || typeof device.user_code !== 'string' || !device.user_code || !Number.isFinite(device.expires_in) || device.expires_in <= 0) {
        throw failure('Qwen не вернул код для входа.', 502, 'invalid_response')
      }
      const expiresAt = issuedAt + Math.min(device.expires_in * 1000, 30 * 60_000)
      Object.assign(attempt, { code: device.device_code, expiresAt, interval: Math.max(1, Number(device.interval) || 5) * 1000 })
      const url = new URL('https://chat.qwen.ai/authorize')
      url.search = new URLSearchParams({ user_code: device.user_code, client: 'cli', entry: 'qwen_code', paywallScene: 'cli' }).toString()
      return { userCode: device.user_code, authorizeUrl: url.href, instructions: 'Подтвердите вход в браузере в аккаунте с Qwen Plus или Pro, затем нажмите «Завершить вход».' }
    } catch (error) {
      if (this.#attempt === attempt) this.#attempt = undefined
      throw error
    }
  }

  completeLogin() {
    const attempt = this.#attempt
    if (!attempt?.code) throw failure('Сначала начните вход в Qwen.', 409, 'login_required')
    attempt.pending ??= this.#finishLogin(attempt).finally(() => {
      if (this.#attempt === attempt) this.#attempt = undefined
    })
    return attempt.pending
  }

  async #finishLogin(attempt) {
    const remaining = () => attempt.expiresAt - Date.now()
    const expired = () => failure('Время входа в Qwen истекло. Начните заново.', 410, 'expired_token')
    if (remaining() <= 0) throw expired()
    const { controller } = attempt
    const deadline = AbortSignal.timeout(remaining())
    const signal = AbortSignal.any([controller.signal, deadline])
    let interval = attempt.interval
    let wait = interval
    let session
    try {
      while (!session) {
        await delay(Math.max(0, Math.min(wait, remaining())), undefined, { signal })
        signal.throwIfAborted()
        if (remaining() <= 0) throw expired()
        try {
          session = tokens(await this.#auth('token', { form: { grant_type: DEVICE_GRANT, device_code: attempt.code }, signal }))
        } catch (error) {
          signal.throwIfAborted()
          if (error.code === 'slow_down') interval += 5000
          if (error.code === 'authorization_pending' || error.code === 'slow_down') wait = interval
          else if (error.status === 429 || error.name === 'TimeoutError' || error instanceof TypeError || (error.status >= 500 && error.code === 'provider_error')) wait = Math.max(interval, wait * 2, error.retryAfterMs ?? 0)
          else throw error
        }
      }
      const profile = await this.#auth('userinfo', { accessToken: session.accessToken, signal: controller.signal })
      if (typeof profile?.sub !== 'string' || !profile.sub.trim()) throw failure('Qwen не вернул идентификатор аккаунта.', 502, 'invalid_response')
      const key = `qwen:${profile.sub}`
      const account = [profile.email, profile.name].find((item) => typeof item === 'string' && item.trim()) || 'Qwen Code'
      const membership = typeof profile.member_type === 'string' ? profile.member_type.toLowerCase() : ''
      if (membership !== 'plus' && membership !== 'pro') {
        void this.#auth('revoke', { form: { token: session.refreshToken, token_type_hint: 'refresh_token' }, signal: AbortSignal.timeout(5000) }).catch(() => undefined)
        throw failure('Для Qwen Code нужна активная подписка Qwen Plus или Pro.', 403, 'subscription_required')
      }
      const plan = membership === 'plus' ? 'Plus' : 'Pro'
      const state = await this.store.update((state) => {
        controller.signal.throwIfAborted()
        const bucket = state.accounts[this.id] ??= { default: key, accounts: {} }
        bucket.accounts[key] = { ...session, account, plan, accountKey: key }
        bucket.default ??= key
      })
      return { key, label: account, plan, expiresAt: session.expiresAt, isDefault: state.accounts[this.id].default === key }
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason
      if (!session && deadline.aborted) throw expired()
      throw error
    }
  }

  cancelLogin() {
    this.#attempt?.controller.abort(failure('Вход в Qwen отменён.', 409, 'login_cancelled'))
    this.#attempt = undefined
  }

  async removeAccount(key) {
    // Дожидаемся ротации, чтобы при выходе отзывать актуальный refresh token.
    await this.#refreshes.get(key)?.catch(() => undefined)
    let token
    await this.store.update((state) => {
      const bucket = state.accounts[this.id]
      if (!bucket || !Object.hasOwn(bucket.accounts, key)) return
      token = bucket.accounts[key].refreshToken
      delete bucket.accounts[key]
      if (bucket.default === key) bucket.default = Object.keys(bucket.accounts)[0]
    })
    if (token) await this.#auth('revoke', { form: { token, token_type_hint: 'refresh_token' }, signal: AbortSignal.timeout(5000) }).catch(() => undefined)
  }

  async #currentAccount(accountKey, rejectedToken) {
    const bucket = (await this.store.read()).accounts[this.id]
    const key = accountKey ?? bucket?.default
    if (!key || !Object.hasOwn(bucket?.accounts ?? {}, key)) throw notConnected()
    const session = bucket.accounts[key]
    if (session.expiresAt - Date.now() > 60_000 && session.accessToken !== rejectedToken) return { key, session }
    let refresh = this.#refreshes.get(key)
    if (!refresh) {
      refresh = this.#refresh(key, session).finally(() => this.#refreshes.delete(key))
      this.#refreshes.set(key, refresh)
    }
    return { key, session: await refresh }
  }

  async #refresh(key, session) {
    const latest = (await this.store.read()).accounts[this.id]?.accounts[key]
    if (!latest) throw notConnected()
    if (latest.refreshToken !== session.refreshToken) return latest
    const next = tokens(await this.#auth('token', { form: { grant_type: 'refresh_token', refresh_token: session.refreshToken } }))
    const state = await this.store.update((state) => {
      const bucket = state.accounts[this.id]
      if (bucket?.accounts[key]?.refreshToken === session.refreshToken) bucket.accounts[key] = { ...bucket.accounts[key], ...next }
    })
    const saved = state.accounts[this.id]?.accounts[key]
    if (!saved) throw notConnected()
    return saved
  }

  async #rememberQuota(key, quota) {
    if (!quota) return
    await this.store.update((state) => {
      const session = state.accounts[this.id]?.accounts[key]
      if (!session) return
      session.quota = {
        ...(quota.resetsAt ? { resetsAt: quota.resetsAt } : {}),
        ...(quota.member ? { member: quota.member } : {}),
        fetchedAt: Date.now(),
      }
      if (!quota.resetsAt) delete session.quota.resetsAt
    })
  }

  async #clearQuota(key) {
    await this.store.update((state) => {
      const session = state.accounts[this.id]?.accounts[key]
      if (session?.quota) delete session.quota
    })
  }

  async #rememberBilling(key, billing) {
    if (!billing) return
    await this.store.update((state) => {
      const session = state.accounts[this.id]?.accounts[key]
      if (!session) return
      session.billing = { ...billing, fetchedAt: Date.now() }
      if (billing.plan) session.plan = billing.plan
    })
  }

  async #chatJson(url, chatToken, deviceId, { method = 'GET', body, signal } = {}) {
    const response = await this.fetch(url, {
      method,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${chatToken}`,
        origin: 'https://chat.qwen.ai',
        referer: 'https://chat.qwen.ai/settings/usage-billing',
        ...(deviceId ? { 'x-device-id': deviceId } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal,
      redirect: 'error',
    })
    const payload = await response.json().catch(() => undefined)
    if (!response.ok || payload?.success === false) {
      const code = payload?.errorCode || 'provider_error'
      throw Object.assign(failure(payload?.errorMsg || `Qwen billing: HTTP ${response.status}`, response.status, code), { payload })
    }
    return payload
  }

  async #fetchBilling(session, signal) {
    const chatToken = typeof session.chatAccessToken === 'string' ? session.chatAccessToken : ''
    if (!chatToken) return undefined
    const expiresAt = Number(session.chatExpiresAt)
    if (Number.isFinite(expiresAt) && expiresAt - Date.now() < 15_000) return undefined
    const deviceId = typeof session.chatDeviceId === 'string' ? session.chatDeviceId : undefined
    const timeout = AbortSignal.timeout(15_000)
    const linked = signal ? AbortSignal.any([signal, timeout]) : timeout
    const [usagePayload, levelPayload, creditsPayload] = await Promise.all([
      this.#chatJson(`${ENTITLEMENT_API}/agent/usage?${CHAT_QUERY}`, chatToken, deviceId, { signal: linked }),
      this.#chatJson(`${MEMBER_API}/level/query?${CHAT_QUERY}`, chatToken, deviceId, { method: 'POST', body: {}, signal: linked }),
      this.#chatJson(`${ENTITLEMENT_API}/credits/query?${CHAT_QUERY}`, chatToken, deviceId, { signal: linked }).catch(() => undefined),
    ])
    const usage = parseQwenAgentUsage(usagePayload)
    const level = parseQwenMemberLevel(levelPayload)
    const credits = parseQwenTaskCredits(creditsPayload)
    if (!usage && !level && !credits) return undefined
    const remainingPercent = usage?.remainingPercent
    const usedPercent = credits
      ? credits.usedPercent
      : Number.isFinite(remainingPercent) ? Math.min(100, Math.max(0, 100 - remainingPercent)) : undefined
    const resetAt = credits?.resetAt || usage?.resetAt
    const member = level?.member || usage?.member
    return {
      ...(Number.isFinite(usedPercent) ? { usedPercent } : {}),
      ...(Number.isFinite(remainingPercent) ? { remainingPercent } : {}),
      ...(Number.isFinite(resetAt) ? { resetAt } : {}),
      ...(Number.isFinite(credits?.balance) ? { balance: credits.balance, total: credits.total } : {}),
      ...(member ? { member, plan: qwenPlanName(member) || level?.memberName } : {}),
      ...(level?.expireTime ? { expireTime: level.expireTime } : {}),
    }
  }

  #usageFromBilling(billing, { plan, notice } = {}) {
    const windows = []
    if (Number.isFinite(billing?.usedPercent)) {
      windows.push({
        kind: 'weekly',
        scope: 'Кредиты Qwen Code',
        usedPercent: billing.usedPercent,
        ...(billing.resetAt ? { resetsAt: billing.resetAt } : {}),
      })
    }
    const expireTime = Number(billing?.expireTime)
    const paid = Boolean(billing?.plan || plan)
    const subscription = !paid ? { status: 'none' }
      : Number.isFinite(expireTime) && expireTime > 0
        ? { status: expireTime <= Date.now() ? 'expired' : 'active', ...(expireTime > Date.now() ? { periodEndsAt: expireTime } : { expiresAt: expireTime }) }
        : { status: 'active' }
    return {
      supported: true,
      ...(billing?.plan || plan ? { plan: billing?.plan || plan } : {}),
      windows,
      subscription,
      ...(notice ? { notice } : {}),
      ...(Number.isFinite(billing?.balance) && Number.isFinite(billing?.total)
        ? { balanceNote: `Agent: ${Math.round(billing.balance)} / ${Math.round(billing.total)}` }
        : {}),
      fetchedAt: billing?.fetchedAt || Date.now(),
    }
  }

  async #request(path, accountKey, init) {
    init.signal?.throwIfAborted()
    const { key, session } = await this.#currentAccount(accountKey)
    const send = (accessToken) => this.fetch(`${API}${path}`, {
      ...init,
      headers: { ...init.headers, authorization: `Bearer ${accessToken}`, 'user-agent': `QwenCode/sub-to-api (${process.platform}; ${process.arch})` },
      redirect: 'error',
    })
    init.signal?.throwIfAborted()
    let response = await send(session.accessToken)
    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined)
      init.signal?.throwIfAborted()
      response = await send((await this.#currentAccount(key, session.accessToken)).session.accessToken)
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => undefined)
      if (response.status === 402) {
        const quota = parseQwenQuota(payload)
        await this.#rememberQuota(key, quota ?? {})
        throw Object.assign(failure(qwenQuotaMessage(quota), 402, 'insufficient_quota'), { quota })
      }
      const code = response.status === 429 ? 'rate_limit' : response.status === 401 ? 'not_authenticated' : 'provider_error'
      throw failure(`Qwen Code: HTTP ${response.status}`, response.status, code)
    }
    return response
  }

  async listModels(accountKey, signal) {
    const timeout = AbortSignal.timeout(15_000)
    try {
      const response = await this.#request('/models', accountKey, { headers: { accept: 'application/json' }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
      const payload = await response.json()
      if (!Array.isArray(payload?.data)) throw failure('Qwen вернул некорректный список моделей.', 502, 'invalid_response')
      return payload.data.filter((model) => typeof model?.id === 'string' && model.id.trim()).map((model) => ({
        id: model.id,
        name: model.id,
        ...(Number.isSafeInteger(model.context_window_tokens) && model.context_window_tokens > 0 ? { contextWindow: model.context_window_tokens } : {}),
        supportsTools: true,
      }))
    } catch (error) {
      if (error.code === 'not_authenticated' && !(await this.listAccounts()).length) return []
      throw error
    }
  }

  async usage(accountKey, signal) {
    try {
      const { key, session } = await this.#currentAccount(accountKey)
      const profile = await this.#auth('userinfo', { accessToken: session.accessToken, signal })
      const membership = typeof profile?.member_type === 'string' ? profile.member_type.toLowerCase() : ''
      const plan = qwenPlanName(membership) || session.plan
      if (plan && plan !== session.plan) {
        await this.store.update((state) => {
          if (state.accounts[this.id]?.accounts[key]) state.accounts[this.id].accounts[key].plan = plan
        })
      }

      let billing
      try {
        billing = await this.#fetchBilling(session, signal)
        if (billing) await this.#rememberBilling(key, billing)
      } catch {
        billing = undefined
      }

      const latest = (await this.store.read()).accounts[this.id]?.accounts[key] ?? session
      billing ??= latest.billing
      if (billing && Number.isFinite(billing.usedPercent)) {
        const chatLive = Boolean(session.chatAccessToken) && (!Number.isFinite(Number(session.chatExpiresAt)) || Number(session.chatExpiresAt) > Date.now())
        const stale = !chatLive && billing.fetchedAt && Date.now() - billing.fetchedAt > 6 * 60 * 60_000
        return this.#usageFromBilling(billing, {
          plan,
          notice: stale
            ? 'Остаток взят из последнего снимка chat.qwen.ai. Для живого процента нужна свежая сессия чата.'
            : undefined,
        })
      }

      const resetsAt = Number(latest.quota?.resetsAt)
      if (Number.isFinite(resetsAt) && resetsAt > Date.now()) {
        return this.#usageFromBilling(
          { usedPercent: 100, resetAt: resetsAt, expireTime: latest.billing?.expireTime, plan },
          { plan },
        )
      }
      if (Number.isFinite(resetsAt)) await this.#clearQuota(key)

      const paid = membership === 'plus' || membership === 'pro' || plan === 'Plus' || plan === 'Pro'
      const expireTime = Number(latest.billing?.expireTime)
      return {
        supported: true,
        ...(plan ? { plan } : {}),
        windows: [],
        ...(paid
          ? {
              subscription: Number.isFinite(expireTime) && expireTime > 0
                ? { status: expireTime <= Date.now() ? 'expired' : 'active', ...(expireTime > Date.now() ? { periodEndsAt: expireTime } : { expiresAt: expireTime }) }
                : { status: 'active' },
            }
          : { subscription: { status: 'none' } }),
        notice: 'Остаток недельных кредитов берётся из chat.qwen.ai, а не из входа Qwen Code. Пока снимка нет — здесь появится время сброса после 402.',
        fetchedAt: Date.now(),
      }
    } catch (error) {
      if (error.code === 'not_authenticated') return { supported: false, windows: [], fetchedAt: Date.now() }
      return { supported: true, windows: [], error: error.message || 'Квота недоступна', fetchedAt: Date.now() }
    }
  }

  /** Сохраняет chat.qwen.ai access token для чтения billing API. */
  async setChatSession(accountKey, input = {}) {
    const { key } = await this.#currentAccount(accountKey)
    const token = typeof input.accessToken === 'string' ? input.accessToken.trim() : ''
    const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim() : ''
    const expiresAt = Number(input.expiresAt)
    if (!token) {
      await this.store.update((state) => {
        const session = state.accounts[this.id]?.accounts[key]
        if (!session) return
        delete session.chatAccessToken
        delete session.chatDeviceId
        delete session.chatExpiresAt
      })
      return { ok: true, cleared: true }
    }
    await this.store.update((state) => {
      const session = state.accounts[this.id]?.accounts[key]
      if (!session) return
      session.chatAccessToken = token
      if (deviceId) session.chatDeviceId = deviceId
      else delete session.chatDeviceId
      if (Number.isFinite(expiresAt) && expiresAt > 0) session.chatExpiresAt = expiresAt
      else delete session.chatExpiresAt
    })
    try {
      const session = (await this.store.read()).accounts[this.id].accounts[key]
      const billing = await this.#fetchBilling(session, AbortSignal.timeout(15_000))
      if (billing) await this.#rememberBilling(key, billing)
      return { ok: true, ...(billing ? { billing } : {}) }
    } catch (error) {
      return { ok: true, error: error.message || 'Не удалось прочитать billing' }
    }
  }

  async *stream(request, accountKey) {
    try {
      const body = openAIBody({ ...request, reasoningEffort: undefined }, false)
      const response = await this.#request('/chat/completions', accountKey, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify(body),
        signal: request.signal,
      })
      yield* streamOpenAI(response.body, request.signal)
    } catch (error) {
      const aborted = request.signal?.aborted
      yield { type: 'error', text: error.message, status: aborted ? 499 : error.status ?? 502, code: aborted ? 'aborted' : error.code ?? 'provider_error' }
    }
  }
}
