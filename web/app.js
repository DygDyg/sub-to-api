const tabNames = { home: 'Главная', settings: 'Настройки', models: 'Модели', pools: 'Пулы', chat: 'Чат', journal: 'Журнал', stats: 'Статистика', docs: 'Документация' }
const providers = document.querySelector('#providers')
let poolCatalog = []
let poolMembers = []
let poolIgnoreLimits = new Set()
let poolEditingId = null
let poolDragIndex = -1
let customProviderList = []
const requests = document.querySelector('#requests')
const journalPending = document.querySelector('#journal-pending')
let journalWatch = false
let appReady = false
let loadSeq = 0
let journalSeq = 0
let pendingJournal = null
let journalReleaseTimer = 0
let journalQuietUntil = 0

const themeButton = document.querySelector('#theme')
applyTheme(localStorage.getItem('theme') || 'light')
themeButton.onclick = () => applyTheme(document.documentElement.dataset.bsTheme === 'dark' ? 'light' : 'dark')
document.querySelector('#refresh').onclick = () => {
  load({ refreshUsage: true }).catch(() => undefined)
  if (document.querySelector('#tab-models').classList.contains('active')) loadCatalog(true)
  if (document.querySelector('#tab-chat').classList.contains('active')) loadChatModels(true)
}
const tabNav = document.querySelector('nav.tabs')
const savedTab = localStorage.getItem('tab')
localStorage.removeItem('tab')
if (!location.hash && tabNames[savedTab]) history.replaceState(null, '', `${location.pathname}${location.search}#${savedTab}`)
window.addEventListener('wheel', (event) => {
  if (tabNav.scrollWidth <= tabNav.clientWidth) return
  if (!event.target.closest('.sidebar')) return
  tabNav.scrollLeft += event.deltaY || event.deltaX
  event.preventDefault()
}, { passive: false })
window.addEventListener('hashchange', () => showTab(tabFromHash()))

function tabFromHash() {
  const name = decodeURIComponent(location.hash.slice(1))
  return tabNames[name] ? name : 'home'
}

function showTab(name, { chatModel = '' } = {}) {
  if (!tabNames[name]) name = 'home'
  if (location.hash !== `#${name}`) history.replaceState(null, '', `${location.pathname}${location.search}#${name}`)
  document.querySelectorAll('[data-tab]').forEach((button) => {
    const selected = button.dataset.tab === name
    button.setAttribute('aria-selected', String(selected))
    button.classList.toggle('active', selected)
  })
  document.querySelector('#crumb').textContent = tabNames[name] || name
  document.querySelector(`[data-tab="${name}"]`)?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
  document.querySelectorAll('.tab').forEach((tab) => tab.classList.toggle('active', tab.id === `tab-${name}`))
  journalWatch = name === 'journal'
  if (!journalWatch) setPending(0)
  if (name === 'settings' && appReady) load().catch(() => undefined)
  if (name === 'models') loadCatalog(false)
  if (name === 'pools') loadPools()
  if (name === 'chat') loadChatTab(chatModel)
  if (name === 'stats') loadStats()
  if (journalWatch) refreshJournal()
}

function applyTheme(theme) {
  document.documentElement.dataset.bsTheme = theme
  localStorage.setItem('theme', theme)
  themeButton.title = theme === 'dark' ? 'Светлая тема' : 'Тёмная тема'
  themeButton.setAttribute('aria-label', themeButton.title)
  themeButton.innerHTML = theme === 'dark'
    ? '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>'
    : '<svg viewBox="0 0 24 24"><path d="M21 14.5A8.5 8.5 0 1 1 9.5 3 7 7 0 0 0 21 14.5z"/></svg>'
}

/** @type {any} */
let docsSettingsCache = null

function providersReady() {
  return [...providers.children].some((node) => node.classList?.contains('provider'))
}

function showProvidersLoading() {
  if (providersReady()) return
  providers.innerHTML = '<p class="text-body-secondary mb-0" data-providers-loading>Загрузка провайдеров…</p>'
}

function showProvidersError(message) {
  if (providersReady()) return
  providers.innerHTML = `<p class="error mb-0" data-providers-error>${escape(message)}</p>`
}

async function load({ refreshUsage = false } = {}) {
  const loadId = ++loadSeq
  const seq = ++journalSeq
  showProvidersLoading()
  const overview = await api('/api/overview')
  if (loadId !== loadSeq) return
  docsSettingsCache = overview.settings
  const pageBase = `${(location.origin || overview.settings.url).replace(/\/$/, '')}/v1`
  document.querySelector('#base-url').textContent = pageBase
  syncDocsHostControls(overview.settings)
  applyDocsLinks(overview.settings)
  document.querySelector('#port').value = overview.settings.port
  document.querySelector('#exposure').value = overview.settings.exposure || 'localhost'
  document.querySelector('#api-key-scope').value = overview.settings.apiKeyScope || 'localhost'
  document.querySelector('#settings-exposure').value = overview.settings.settingsExposure || 'localhost'
  document.querySelector('#settings-key-scope').value = overview.settings.settingsKeyScope || 'internet'
  document.querySelector('#settings-key').value = overview.settings.settingsKey || ''
  const saveFull = document.querySelector('#save-full')
  saveFull.checked = Boolean(overview.settings.saveFullRequest)
  if (seq === journalSeq) syncJournal(overview.requests)
  document.querySelector('#network-note').textContent = networkNote(overview.settings)
  syncSettingsAccess()
  if (overview.settings.effectivePort && overview.settings.effectivePort !== overview.settings.port) {
    document.querySelector('#port-status').textContent = `Сейчас открыт ${overview.settings.effectivePort}: порт ${overview.settings.port} занят.`
  }
  document.querySelector('#active').textContent = String(overview.activeRequests)
  renderProxy(overview)
  renderCustomProviders(overview.customProviders ?? [])
  document.querySelector('#app-version').textContent = overview.version ? `v${overview.version}` : ''
  document.querySelector('#update-check').checked = overview.settings.updateCheck !== false
  loadCodexVersions().catch((error) => { document.querySelector('#codex-version-status').textContent = error.message })
  applyComplexity(overview.settings.complexity)
  loadUpdate().catch(() => undefined)
  const open = new Set(JSON.parse(localStorage.getItem('provider-open') || '[]'))
  const connected = overview.providers.filter((provider) => provider.custom || provider.accounts.length)
  const available = connectKinds(overview.providers)
  providers.replaceChildren(...connected.map((provider) => renderProvider(provider, open.has(provider.id))))
  document.querySelector('#open-connect').onclick = () => openConnect(available)
  limitsSeq += 1
  const usage = api(`/api/usage${refreshUsage ? '?refresh=1' : ''}`).catch((error) => ({ providers: [], error: error.message }))
  const cardsReady = Promise.all([
    renderSideLimits(usage),
    ...[...providers.children].map((card, index) => Promise.all([
      fillUsage(card, connected[index], usage),
      fillModels(card, connected[index], refreshUsage),
    ])),
  ])
  renderTiersPrompt(overview.settings)
  await renderApiKeys(overview.settings.apiKeys ?? [], overview.keyUsage ?? [])
  if (loadId !== loadSeq) return
  syncApiKeyScope()
  await cardsReady
  if (refreshUsage && document.querySelector('#tab-stats').classList.contains('active')) loadStats({ refresh: true })
}

function requestKey(request) {
  return request.id || `${request.started}:${request.model}`
}

function noteJournalActivity() {
  journalQuietUntil = Date.now() + 1200
  clearTimeout(journalReleaseTimer)
  journalReleaseTimer = setTimeout(releaseJournal, 1200)
}

function journalReading() {
  if (Date.now() < journalQuietUntil) return true
  if (document.querySelector('#full-log')?.open) return true
  const selection = document.getSelection()
  if (selection && !selection.isCollapsed && requests.contains(selection.anchorNode)) return true
  if (requests.querySelector('details[open]')) return true
  return window.scrollY > 32
}

function sameJournal(items) {
  const wanted = items.map(requestKey)
  const have = [...requests.children].map((card) => card.dataset.id)
  return wanted.length === have.length && wanted.every((id, index) => id === have[index])
}

function newLabel(count) {
  return `Показать новые (${count})`
}

function setPending(count) {
  journalPending.hidden = count < 1
  if (count > 0) journalPending.textContent = newLabel(count)
}

function syncJournal(items) {
  const openFull = document.querySelector('#open-full')
  const disabled = !items.some((request) => request.hasFull)
  if (openFull.disabled !== disabled) openFull.disabled = disabled
  if (sameJournal(items)) {
    pendingJournal = null
    setPending(0)
    return
  }
  if (journalReading()) {
    const have = new Set([...requests.children].map((card) => card.dataset.id))
    const added = items.filter((request) => !have.has(requestKey(request))).length
    pendingJournal = added ? items : null
    setPending(added)
    return
  }
  applyJournal(items)
}

function applyJournal(items) {
  const existing = new Map([...requests.children].map((card) => [card.dataset.id, card]))
  const next = items.map((request) => existing.get(requestKey(request)) ?? row(request))
  if (next.length !== requests.children.length || next.some((card, index) => card !== requests.children[index])) {
    requests.replaceChildren(...next)
  }
  pendingJournal = null
  setPending(0)
}

function releaseJournal() {
  if (!pendingJournal) return
  if (journalReading()) {
    const wait = journalQuietUntil - Date.now()
    if (wait > 0) {
      clearTimeout(journalReleaseTimer)
      journalReleaseTimer = setTimeout(releaseJournal, wait)
    }
    return
  }
  applyJournal(pendingJournal)
}

async function refreshJournal() {
  if (!appReady || !journalWatch || document.hidden) return
  const seq = ++journalSeq
  try {
    const payload = await api('/api/journal')
    if (seq === journalSeq) syncJournal(payload.requests ?? [])
  } catch { /* следующая попытка подхватит журнал */ }
}

function row(request) {
  const card = document.createElement('details')
  card.className = 'card journal shadow-sm'
  card.dataset.id = requestKey(request)
  const cached = Number.isFinite(request.cacheReadTokens) && request.cacheReadTokens > 0
    ? formatTokens(request.cacheReadTokens)
    : ''
  const cacheLabel = cached ? `Кеш сработал: ${cached} входных токенов из кеша` : ''
  const cacheIcon = cached ? `<span class="badge rounded-pill d-inline-flex align-items-center text-bg-info" title="${escape(cacheLabel)}"><span class="visually-hidden">${escape(cacheLabel)}</span><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m13 2-9 12h7l-1 8 10-12h-8l1-8Z"/></svg></span>` : ''
  const facts = [
    Number.isFinite(request.inputTokens) ? `вход ${request.inputTokens}` : '',
    Number.isFinite(request.outputTokens) ? `выход ${request.outputTokens}` : '',
    cached ? `токенов из кеша: ${cached}` : request.cacheHit === false ? 'без попадания в кеш' : 'нет данных о чтении кеша',
    request.cacheWriteTokens > 0 ? `запись кеша ${formatTokens(request.cacheWriteTokens)}` : '',
    request.cost ?? '',
    request.durationMs ? `${Math.round(request.durationMs / 100) / 10} с` : '',
  ].filter(Boolean)
  const kind = request.status === 'ok' ? 'ok' : 'error'
  const badge = kind === 'ok' ? 'text-bg-success' : 'text-bg-danger'
  const keyName = request.keyLabel ? ` (${request.keyLabel})` : ''
  const requestProvider = providerOfDisplayModel(request.model)
  card.innerHTML = `<summary class="card-header d-flex flex-wrap align-items-center gap-2">${requestProvider ? providerMark(requestProvider) : ''}<code>${escape(request.model || '—')}${escape(keyName)}</code><span class="d-inline-flex align-items-center gap-2 ms-auto"><time class="text-body-secondary small">${new Date(request.started).toLocaleString()}</time>${cacheIcon}<span class="badge ${badge}">${escape(request.status || 'ошибка')}</span></span></summary><div class="card-body vstack gap-2">${request.error ? `<p class="error mb-0">${escape(request.error)}</p>` : ''}${facts.length ? `<p class="text-body-secondary small mb-0">${escape(facts.join(' · '))}</p>` : ''}${request.request ? `<strong>Запрос</strong><pre>${escape(request.request)}</pre>` : '<p class="text-body-secondary mb-0">Текст этого запроса не сохранён</p>'}${request.response ? `<strong>Ответ</strong><pre>${escape(request.response)}</pre>` : ''}</div>`
  return card
}

function renderProvider(provider, opened) {
  const card = document.createElement('details')
  card.className = `card provider shadow-sm${provider.enabled === false ? ' provider-disabled' : ''}`
  card.dataset.id = provider.id
  card.dataset.kind = provider.kind || provider.id
  card.open = opened
  card.ontoggle = () => localStorage.setItem('provider-open', JSON.stringify([...providers.querySelectorAll('details[open]')].map((item) => item.dataset.id)))
  const connected = provider.accounts.length > 0
  const accounts = connected
    ? provider.accounts.map((account) => `<li class="list-group-item d-flex justify-content-between align-items-center gap-2"><span>${escape(account.label ?? account.key)}${account.isDefault ? ' · основной' : ''}</span><button type="button" class="btn btn-outline-danger btn-sm" data-logout="${escape(account.key)}">Выйти</button></li>`).join('')
    : '<li class="list-group-item text-body-secondary">Нет аккаунтов</li>'
  card.innerHTML = `
    <summary class="card-header d-flex align-items-center gap-2"><div class="d-flex flex-grow-1 justify-content-between align-items-center gap-3 min-w-0"><div class="min-w-0"><h3 class="h6 mb-0">${providerMark(provider.id, provider.label)}${escape(provider.label)}</h3><p class="text-body-secondary small mb-0 text-truncate" data-summary>${provider.enabled === false ? 'отключён' : provider.accounts.length ? 'подключён' : provider.loginKind}</p></div><label class="form-check form-switch switch-end d-flex align-items-center gap-2 mb-0 flex-none" data-provider-toggle><input class="form-check-input" type="checkbox" role="switch" aria-label="Включить ${escape(provider.label)}" ${provider.enabled === false ? '' : 'checked'}><span class="small">Включён</span></label></div></summary>
    <div class="card-body vstack gap-3">
      <ul class="list-group">${accounts}</ul>
      <div data-usage class="vstack gap-3"><p class="text-body-secondary mb-0">Квота загружается…</p></div>
      ${providerLimitsSpoiler(provider)}
      ${(provider.kind || provider.id) === 'grokbot' ? `<label class="form-check form-switch mb-0"><input class="form-check-input" type="checkbox" role="switch" data-show-all ${provider.showAllModels ? 'checked' : ''}><span class="form-check-label">Показать все модели Cursor <span class="text-body-secondary">для теста, это не список Grok Bot</span></span></label>` : ''}
      ${(provider.kind || provider.id) === 'cursor' ? `<label class="form-check form-switch mb-0"><input class="form-check-input" type="checkbox" role="switch" data-show-all ${provider.showAllModels ? 'checked' : ''}><span class="form-check-label">Показать все модели <span class="text-body-secondary">включая варианты усилия</span></span></label>` : ''}
      <div data-models><p class="text-body-secondary mb-0">Модели загружаются…</p></div>
      <p class="error small mb-0" data-status></p>
      ${provider.custom ? '<div class="d-flex gap-2"><button type="button" class="btn btn-outline-secondary btn-sm" data-custom-edit>Изменить</button><button type="button" class="btn btn-outline-danger btn-sm" data-custom-remove>Удалить</button></div>' : ''}
      ${(provider.kind || provider.id) === 'antigravity' && !provider.alias ? `<input class="form-control" name="clientId" placeholder="Google OAuth client ID" value="${escape(provider.clientId ?? '')}">` : ''}
      <form hidden class="vstack gap-2">
        <input class="form-control" name="callback" placeholder="Callback URL или код">
        <div class="d-flex gap-2"><button class="btn btn-primary" type="submit">Завершить вход</button><button type="button" class="btn btn-outline-secondary" data-cancel>Отмена</button></div>
        <p class="text-body-secondary small mb-0" data-instructions></p>
      </form>
    </div>`
  const form = card.querySelector('form')
  const toggle = card.querySelector('[data-provider-toggle]')
  toggle.onclick = (event) => event.stopPropagation()
  toggle.querySelector('input').onchange = async (event) => {
    const input = event.currentTarget
    const enabled = input.checked
    input.disabled = true
    try {
      await api(`/api/providers/${provider.id}/enabled`, { method: 'POST', body: JSON.stringify({ enabled }) })
      await load()
    } catch (error) {
      input.checked = !enabled
      input.disabled = false
      card.querySelector('[data-status]').textContent = error.message
    }
  }
  if (provider.custom || provider.alias) {
    card.querySelectorAll('[data-logout]').forEach((button) => button.remove())
  }
  if (provider.custom) {
    card.querySelector('[data-custom-edit]').onclick = () => openCustomForm(customProviderList.find((item) => item.id === provider.id))
    card.querySelector('[data-custom-remove]').onclick = async () => {
      if (!confirm(`Удалить провайдера «${provider.label}»?`)) return
      await api(`/api/custom-providers/${encodeURIComponent(provider.id)}`, { method: 'DELETE' })
      await load()
    }
  }
  card.querySelector('[data-show-all]')?.addEventListener('change', async (event) => {
    const input = event.currentTarget
    input.disabled = true
    try {
      await api(`/api/providers/${provider.id}/options`, { method: 'POST', body: JSON.stringify({ showAllModels: input.checked }) })
      provider.showAllModels = input.checked
      await fillModels(card, provider, true)
    } catch (error) {
      input.checked = !input.checked
      card.querySelector('[data-status]').textContent = error.message
    } finally { input.disabled = false }
  })
  const saveDate = card.querySelector('[data-save-subscription-date]')
  if (saveDate) saveDate.onclick = async () => {
    const input = card.querySelector(`#${CSS.escape(provider.id)}-subscription-date`)
    const status = card.querySelector('[data-status]')
    const accountKey = provider.accounts.find((account) => account.isDefault)?.key
    saveDate.disabled = input.disabled = true
    status.textContent = ''
    try {
      await api(`/api/providers/${encodeURIComponent(provider.id)}/options`, { method: 'POST', body: JSON.stringify({ accountKey, subscriptionDate: input.value }) })
      await refreshLimits()
    } catch (error) {
      status.textContent = error.message
    } finally { saveDate.disabled = input.disabled = false }
  }
  const saveQwenChat = card.querySelector('[data-save-qwen-chat-session]')
  const clearQwenChat = card.querySelector('[data-clear-qwen-chat-session]')
  if (saveQwenChat || clearQwenChat) {
    const tokenInput = card.querySelector('#qwen-code-chat-token')
    const deviceInput = card.querySelector('#qwen-code-chat-device')
    const status = card.querySelector('[data-status]')
    const accountKey = provider.accounts.find((account) => account.isDefault)?.key
    const sendChatSession = async (body) => {
      status.textContent = ''
      saveQwenChat.disabled = clearQwenChat.disabled = tokenInput.disabled = deviceInput.disabled = true
      try {
        await api(`/api/providers/${encodeURIComponent(provider.id)}/options`, { method: 'POST', body: JSON.stringify({ accountKey, ...body }) })
        tokenInput.value = ''
        await refreshLimits({ force: true })
        await fillUsage(card, provider)
      } catch (error) {
        status.textContent = error.message
      } finally {
        saveQwenChat.disabled = clearQwenChat.disabled = tokenInput.disabled = deviceInput.disabled = false
      }
    }
    if (saveQwenChat) saveQwenChat.onclick = async () => {
      const accessToken = tokenInput.value.trim()
      if (!accessToken) {
        status.textContent = 'Вставьте token из localStorage chat.qwen.ai'
        return
      }
      let expiresAt
      try {
        const payload = JSON.parse(atob(accessToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')))
        expiresAt = Number(payload.exp) * 1000
      } catch { expiresAt = undefined }
      await sendChatSession({ chatAccessToken: accessToken, chatDeviceId: deviceInput.value.trim(), chatExpiresAt: expiresAt })
    }
    if (clearQwenChat) clearQwenChat.onclick = async () => {
      deviceInput.value = ''
      await sendChatSession({ chatAccessToken: '' })
    }
  }
  card.querySelectorAll('[data-logout]').forEach((logout) => {
    logout.onclick = async () => {
      await api(`/api/providers/${provider.id}/accounts/${encodeURIComponent(logout.dataset.logout)}`, { method: 'DELETE' })
      await load()
    }
  })
  bindLimitsView(card, provider.id)
  return card
}

function suffixHint(kind, suffix) {
  if (kind === 'cursor') return `Модели будут называться cursor${suffix}/… и cursor_api${suffix}/…`
  return `Модели будут называться ${kind}${suffix}/…`
}

function connectKinds(list) {
  const kinds = []
  const seen = new Set()
  for (const provider of list) {
    if (provider.custom || provider.alias) continue
    const kind = provider.kind || provider.id
    if (seen.has(kind) || kind !== provider.id) continue
    seen.add(kind)
    const connected = list.some((item) => !item.alias && (item.kind || item.id) === kind && item.accounts.length)
    kinds.push({ ...provider, id: kind, connected, nextSuffix: provider.nextSuffix || '2' })
  }
  return kinds
}

function openConnect(available) {
  const dialog = document.querySelector('#connect-dialog')
  const list = document.querySelector('#connect-list')
  const status = document.querySelector('#connect-status')
  const form = document.querySelector('#connect-form')
  const suffixWrap = document.querySelector('#connect-suffix-wrap')
  const suffixInput = document.querySelector('#connect-suffix')
  let current = ''
  let pendingKind = ''
  status.textContent = ''
  form.hidden = true
  suffixWrap.hidden = true
  const oauth = available.map((provider) => `<div class="d-flex justify-content-between align-items-center gap-3 border rounded p-3"><div><strong class="model-with-provider">${providerMark(provider.id, provider.label)}<span>${escape(provider.label)}</span></strong><br><span class="text-body-secondary small">${provider.loginKind === 'disabled' ? 'вход через подписку запрещён' : provider.connected ? 'можно добавить ещё один аккаунт' : provider.loginKind}</span></div><button type="button" class="btn btn-primary btn-sm" data-connect="${provider.id}" data-connected="${provider.connected ? '1' : ''}" data-suffix="${escape(provider.nextSuffix || '2')}">${provider.connected ? 'Добавить' : 'Подключить'}</button></div>`).join('')
  const custom = '<div class="d-flex justify-content-between align-items-center gap-3 border rounded p-3"><div><strong>OpenAI-совместимый API</strong><br><span class="text-body-secondary small">api key · OpenAI, OpenRouter, DeepSeek, Ollama, Anthropic</span></div><button type="button" class="btn btn-primary btn-sm" data-custom>Подключить</button></div>'
  list.innerHTML = oauth + custom
  list.querySelector('[data-custom]').onclick = () => {
    dialog.close()
    openCustomForm()
  }
  const startLogin = async (kind, suffix) => {
    current = kind
    status.textContent = ''
    const login = await api(`/api/providers/${kind}/login`, { method: 'POST', body: JSON.stringify({ clientId: form.querySelector('[name="clientId"]').value, suffix }) })
    current = login.providerId || kind
    const url = login.authorizeUrl || login.verificationUrl
    const authLink = form.querySelector('[data-auth-link]')
    authLink.hidden = !url
    if (url) {
      authLink.href = url
      window.open(url, '_blank', 'noopener')
    } else authLink.removeAttribute('href')
    form.querySelector('[name="callback"]').hidden = Boolean(login.userCode)
    form.querySelector('[name="clientId"]').hidden = kind !== 'antigravity'
    suffixWrap.hidden = true
    form.hidden = false
    form.querySelector('[data-instructions]').textContent = login.userCode ? `Код: ${login.userCode}. ${login.instructions}` : login.instructions
  }
  list.querySelectorAll('[data-connect]').forEach((button) => {
    button.onclick = async () => {
      pendingKind = button.dataset.connect
      status.textContent = ''
      try {
        if (button.dataset.connected) {
          current = ''
          suffixInput.value = button.dataset.suffix || '2'
          suffixWrap.hidden = false
          form.querySelector('[name="callback"]').hidden = true
          form.querySelector('[name="clientId"]').hidden = pendingKind !== 'antigravity'
          form.querySelector('[data-auth-link]').hidden = true
          form.querySelector('[data-instructions]').textContent = 'Укажите суффикс и продолжите вход. Второй аккаунт получит свои ссылки на модели.'
          document.querySelector('#connect-suffix-hint').textContent = suffixHint(pendingKind, suffixInput.value || '2')
          form.hidden = false
          suffixInput.focus()
          return
        }
        await startLogin(pendingKind, '')
      } catch (error) { status.textContent = error.message }
    }
  })
  suffixInput.oninput = () => {
    document.querySelector('#connect-suffix-hint').textContent = suffixHint(pendingKind, suffixInput.value.trim() || '2')
  }
  document.querySelector('#connect-cancel').onclick = async () => {
    if (current) await api(`/api/providers/${current}/cancel`, { method: 'POST', body: '{}' }).catch(() => undefined)
    form.hidden = true
    suffixWrap.hidden = true
  }
  document.querySelector('#connect-finish').onclick = async () => {
    const button = document.querySelector('#connect-finish')
    button.disabled = true
    status.textContent = current ? 'Жду подтверждение входа…' : 'Открываю вход…'
    try {
      if (!current) {
        await startLogin(pendingKind, suffixInput.value.trim())
        status.textContent = ''
        return
      }
      await api(`/api/providers/${current}/complete`, { method: 'POST', body: JSON.stringify({ callback: form.querySelector('[name="callback"]').value }) })
      dialog.close()
      await load()
    } catch (error) { status.textContent = error.message }
    finally { button.disabled = false }
  }
  dialog.showModal()
}

let catalogRows = []
const collapsedCatalogProviders = new Set()
async function loadCatalog(refresh = false) {
  const target = document.querySelector('#catalog')
  const [catalog, tiers] = await Promise.all([
    api(`/api/catalog${refresh ? '?refresh=1' : ''}`).catch((error) => ({ data: [], error: error.message })),
    api('/api/model-tiers').catch(() => ({ assigned: {} })),
  ])
  modelTiers = tiers.assigned ?? {}
  const all = catalog.data ?? []
  catalogRows = all.filter((model) => model.enabled !== false)
  if (!catalogRows.length) {
    target.innerHTML = all.length
      ? '<p class="text-body-secondary">Нет включённых моделей. Включите нужные на главной в настройках провайдера.</p>'
      : '<p class="text-body-secondary">Модели появятся после входа в провайдера</p>'
    return
  }
  renderCatalog()
}
document.querySelector('#model-search').oninput = renderCatalog

function renderCatalog() {
  const query = document.querySelector('#model-search').value.trim().toLowerCase()
  const rows = catalogRows.filter((model) => model.enabled !== false && `${model.id} ${model.name} ${model.description ?? ''}`.toLowerCase().includes(query))
  const groups = new Map()
  for (const model of rows) {
    const id = providerOfModel(model.id)
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(model)
  }
  const sections = [...groups].map(([id, models]) => {
    const name = models[0].provider || 'Другие'
    const section = document.createElement('details')
    section.className = 'card catalog-group shadow-sm'
    section.open = Boolean(query) || !collapsedCatalogProviders.has(id)
    section.innerHTML = `<summary class="card-header d-flex align-items-center gap-2"><strong class="model-with-provider">${providerMark(id, name)}<span>${escape(name)}</span></strong><span class="ms-auto small text-body-secondary">${escape(pluralModels(models.length))}</span></summary>`
    if (!query) section.addEventListener('toggle', () => {
      if (section.open) collapsedCatalogProviders.delete(id)
      else collapsedCatalogProviders.add(id)
    })
    const list = document.createElement('div')
    list.className = 'list-group list-group-flush'
    list.append(...models.map(catalogItem))
    section.append(list)
    return section
  })
  const target = document.querySelector('#catalog')
  if (sections.length) target.replaceChildren(...sections)
  else target.innerHTML = '<p class="text-body-secondary">Модели не найдены</p>'
}

function providerId(value) {
  return String(value ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'custom'
}

function providerKindOf(value) {
  const id = providerId(value)
  if (id === 'cursor_api' || id.startsWith('cursor_api')) return 'cursor'
  for (const kind of ['qwen-code', 'antigravity', 'grokbot', 'cursor', 'copilot', 'claude', 'codex', 'grok']) {
    if (id === kind || (id.startsWith(kind) && /^[a-z0-9][a-z0-9_-]{0,15}$/.test(id.slice(kind.length)))) return kind
  }
  return id
}

function providerMark(provider, label = provider) {
  const id = providerId(provider)
  const kind = providerKindOf(id)
  const custom = customProviderList.find((item) => item.id === id)
  const glyph = { codex: 'O', claude: 'A', grok: 'X', grokbot: 'B', cursor: 'G', copilot: 'C', antigravity: 'G', 'qwen-code': 'Q' }[kind] ?? 'API'
  const builtInLogo = ['codex', 'claude', 'grok', 'grokbot', 'cursor', 'copilot', 'antigravity'].includes(kind) ? `/providers/${kind}.png` : ''
  let favicon = builtInLogo ? `<img src="${builtInLogo}" alt="" aria-hidden="true">` : ''
  if (!favicon && custom?.baseUrl) favicon = `<img src="/api/providers/${encodeURIComponent(id)}/favicon" alt="" aria-hidden="true">`
  const title = custom?.label || label || provider || 'Провайдер'
  return `<span class="provider-mark ${custom ? 'custom' : escape(kind)}${builtInLogo ? ' has-logo' : ''}" title="${escape(title)}" aria-label="${escape(title)}"><b>${glyph}</b>${favicon}</span>`
}

function providerOfModel(model) {
  return String(model ?? '').split('/', 1)[0] || 'custom'
}

/** Последний provider/model — фактически выбранная модель после pool/... → provider/model. */
function providerOfDisplayModel(model) {
  const matches = [...String(model ?? '').matchAll(/(?:^|[\s→(])([a-z][a-z0-9_-]*)\/\S+/gi)]
  return matches.at(-1)?.[1]?.toLowerCase() || ''
}

// Ошибка загрузки favicon не должна оставлять значок «битого» изображения: под ним уже есть API-заглушка.
document.addEventListener('error', (event) => {
  if (event.target instanceof HTMLImageElement && event.target.closest('.provider-mark')) event.target.remove()
}, true)

const icon = {
  provider: '<svg viewBox="0 0 24 24"><path d="M20 21a8 8 0 0 0-16 0"/><circle cx="12" cy="8" r="4"/></svg>',
  chat: '<svg viewBox="0 0 24 24"><path d="M21 12a8 8 0 0 1-8 8H7l-4 3V12a8 8 0 1 1 18 0z"/></svg>',
  image: '<svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/></svg>',
  video: '<svg viewBox="0 0 24 24"><rect x="2" y="6" width="14" height="12" rx="2"/><path d="m16 10 6-3v10l-6-3z"/></svg>',
  hidden: '<svg viewBox="0 0 24 24"><path d="M3 3l18 18"/><path d="M10.6 6.1A10 10 0 0 1 22 12s-3.5 6-10 6a9 9 0 0 1-4.2-1"/><path d="M6.1 6.1A10 10 0 0 0 2 12s3.5 6 10 6"/></svg>',
  context: '<svg viewBox="0 0 24 24"><path d="M4 19V5M4 19h16"/><path d="M8 15V9M12 15V7M16 15v-3"/></svg>',
  vision: '<svg viewBox="0 0 24 24"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
  tools: '<svg viewBox="0 0 24 24"><path d="M14.7 6.3a4 4 0 0 0-5.6 5.6L3 18l3 3 6.1-6.1a4 4 0 0 0 5.6-5.6l-3 3-2-2z"/></svg>',
  reasoning: '<svg viewBox="0 0 24 24"><path d="M9 18h6M10 22h4"/><path d="M8 14a6 6 0 1 1 8 0c-.8.8-1.5 1.5-1.5 3h-5c0-1.5-.7-2.2-1.5-3z"/></svg>',
  price: '<svg viewBox="0 0 24 24"><path d="M12 2v20"/><path d="M16 7.5c0-1.5-1.8-2.5-4-2.5s-4 1-4 2.5 1.8 2.5 4 2.5 4 1 4 2.5-1.8 2.5-4 2.5-4-1-4-2.5"/></svg>',
}

function catalogItem(model) {
  const card = document.createElement('article')
  card.className = 'list-group-item catalog-item d-flex justify-content-between gap-3'
  const tags = [
    ['provider', providerMark(providerOfModel(model.id), model.provider), model.provider],
    [model.capability, model.capability === 'image' ? icon.image : model.capability === 'video' ? icon.video : icon.chat, model.capability === 'image' ? 'изображение' : model.capability === 'video' ? 'видео' : 'чат'],
    model.contextWindow ? ['context', icon.context, `${Math.round(model.contextWindow / 1000)}K контекст`] : null,
    model.supportsImages ? ['vision', icon.vision, 'принимает изображения'] : null,
    model.supportsTools ? ['tools', icon.tools, 'инструменты'] : null,
    model.efforts?.length ? ['reasoning', icon.reasoning, model.efforts.join(', ')] : null,
  ].filter(Boolean)
  const price = model.price?.input
    ? `<span>за 100K</span><div>вход <strong>${escape(model.price.input)}</strong></div><div>выход <strong>${escape(model.price.output)}</strong></div>`
    : model.price?.unit ? `<strong>${escape(model.price.unit)}</strong>` : ''
  const chatButton = (model.capability || 'chat') === 'chat'
    ? `<button type="button" class="btn btn-outline-secondary btn-icon" data-chat title="Открыть в чате" aria-label="Открыть в чате">${icon.chat}</button>`
    : ''
  card.innerHTML = `<div class="min-w-0"><strong class="model-with-provider">${providerMark(providerOfModel(model.id), model.provider)}<span>${escape(model.name)}</span></strong><div class="catalog-id"><code>${escape(model.id)}</code><button type="button" class="btn btn-outline-secondary btn-icon" data-copy title="Копировать идентификатор" aria-label="Копировать идентификатор"><svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5h10"/></svg></button>${chatButton}</div>${model.description ? `<p class="text-body-secondary small mb-0">${escape(model.description)}</p>` : ''}<div class="tags">${tags.map(([kind, mark, text]) => `<span class="badge rounded-pill ${kind === 'hidden' ? 'text-bg-danger' : 'bg-body-tertiary text-body-secondary border'}">${mark}${escape(text)}</span>`).join('')}</div></div>${price ? `<div class="price-col" title="${escape(model.price.title)}">${price}</div>` : ''}`
  card.querySelector('[data-copy]').onclick = (event) => copyText(model.id, event.currentTarget)
  card.querySelector('[data-chat]')?.addEventListener('click', () => openModelChat(model.id))
  if (model.capability === 'chat') card.querySelector('.tags').insertAdjacentHTML('afterend', tierSelect(model.id))
  const select = card.querySelector('[data-tier]')
  if (select) select.onchange = () => saveModelTier(model.id, select)
  return card
}

function tierSelect(id) {
  const current = modelTiers[id] || ''
  const options = [['', 'уровень не задан'], ['light', 'light — быстрые'], ['medium', 'medium — обычные'], ['heavy', 'heavy — сильные']]
    .map(([value, label]) => `<option value="${value}"${value === current ? ' selected' : ''}>${label}</option>`).join('')
  return `<label class="d-inline-flex align-items-center gap-2 mt-2 small">Уровень<select class="form-select form-select-sm" data-tier style="width:auto">${options}</select><span data-tier-status class="text-body-secondary"></span></label>`
}

async function saveModelTier(id, select) {
  const status = select.parentElement.querySelector('[data-tier-status]')
  status.textContent = '…'
  try {
    const saved = await api('/api/model-tiers', { method: 'POST', body: JSON.stringify({ tiers: { [id]: select.value || null } }) })
    modelTiers = saved.tiers ?? {}
    status.textContent = 'сохранено'
  } catch (error) {
    status.textContent = error.message
  }
}

async function fillModels(card, provider, refresh = false) {
  const target = card.querySelector('[data-models]')
  const payload = await api(`/api/providers/${provider.id}/models${refresh ? '?refresh=1' : ''}`).catch((error) => ({ data: [], error: error.message }))
  if (!payload.data?.length) {
    target.innerHTML = `<p class="text-body-secondary mb-0">${escape(payload.error || 'Модели появятся после входа')}</p>`
    return
  }
  const enabled = payload.data.filter((model) => model.enabled).length
  card.querySelector('[data-summary]').textContent = `${provider.accounts.length ? 'подключён' : 'не подключён'} · модели ${enabled}/${payload.data.length}`
  const rows = payload.data.map((model) => `<label class="model-option form-switch py-2"><input class="form-check-input" type="checkbox" role="switch" value="${escape(model.id)}" ${model.enabled ? 'checked' : ''}><span class="model-option-text"><strong class="model-with-provider">${providerMark(provider.id, provider.label)}<span>${escape(model.name || model.id)}</span></strong>${model.description ? `<small class="text-body-secondary">${escape(model.description)}</small>` : ''}</span></label>`)
  target.innerHTML = `<details class="border rounded model-picker">
    <summary class="d-flex justify-content-between align-items-center gap-2 px-3 py-2"><strong>Доступные модели</strong><span class="text-body-secondary small">${enabled} из ${payload.data.length}</span></summary>
    <div class="p-3 vstack gap-2">
      <input class="form-control form-control-sm" type="search" data-model-filter placeholder="Поиск по моделям" aria-label="Поиск моделей: ${escape(provider.label)}" autocomplete="off">
      <div class="d-flex flex-wrap gap-2"><button type="button" class="btn btn-outline-secondary btn-sm" data-all>Все</button><button type="button" class="btn btn-outline-secondary btn-sm" data-none>Ничего</button></div>
      <div class="model-list">${rows.join('')}</div>
      <p class="text-body-secondary small mb-0" data-no-models role="status" hidden>Модели не найдены</p>
      <button type="button" class="btn btn-primary btn-sm" data-save-models>Сохранить модели</button>
    </div>
  </details>`
  const search = target.querySelector('[data-model-filter]')
  const list = target.querySelector('.model-list')
  const options = [...list.children].map((row, index) => {
    const model = payload.data[index]
    return { row, input: row.querySelector('input'), text: `${model.id} ${model.name ?? ''} ${model.description ?? ''}`.toLowerCase() }
  })
  const noModels = target.querySelector('[data-no-models]')
  const all = target.querySelector('[data-all]')
  const none = target.querySelector('[data-none]')
  const save = target.querySelector('[data-save-models]')
  search.oninput = () => {
    const query = search.value.trim().toLowerCase()
    let matches = 0
    for (const { row, text } of options) {
      row.hidden = !text.includes(query)
      if (!row.hidden) matches += 1
    }
    list.scrollTop = 0
    noModels.hidden = matches > 0
    all.disabled = none.disabled = matches === 0
    all.textContent = query ? 'Включить найденные' : 'Все'
    none.textContent = query ? 'Выключить найденные' : 'Ничего'
  }
  function setVisibleModels(checked) {
    for (const { row, input } of options) if (!row.hidden) input.checked = checked
    save.textContent = 'Сохранить модели'
  }
  all.onclick = () => setVisibleModels(true)
  none.onclick = () => setVisibleModels(false)
  list.onchange = () => { save.textContent = 'Сохранить модели' }
  save.onclick = async () => {
    const ids = options.filter(({ input }) => input.checked).map(({ input }) => input.value)
    await api(`/api/providers/${provider.id}/models`, { method: 'POST', body: JSON.stringify({ ids }) })
    save.textContent = 'Сохранено'
  }
}

const limitsViewKeys = ['plan', 'subscription', 'amount', 'percent', 'reset', 'balance', 'notes']
const limitsViewLabels = {
  plan: 'Тариф подписки',
  subscription: 'Срок подписки и даты продления',
  amount: 'Остаток в числах (токены, $)',
  percent: 'Процент остатка',
  reset: 'Время до сброса лимита',
  balance: 'Баланс счёта',
  notes: 'Примечания: откуда взят остаток, ошибки',
  hideFromLimits: 'Скрыть из боковой панели «Лимиты»',
}
const defaultLimitsView = Object.fromEntries(limitsViewKeys.map((key) => [key, true]))

function readLimitsViewStore() {
  try {
    const saved = JSON.parse(localStorage.getItem('limits-view') || '{}')
    return saved && typeof saved === 'object' ? saved : {}
  } catch { return {} } // повреждённые настройки — показываем всё
}

// Настройки отображения: { default: {…}, providers: { id: {…} } }.
// Старый плоский формат из первой версии становится общим дефолтом.
let limitsViewStore = readLimitsViewStore()
if (limitsViewKeys.some((key) => typeof limitsViewStore[key] === 'boolean')) {
  const flat = {}
  for (const key of limitsViewKeys) if (typeof limitsViewStore[key] === 'boolean') flat[key] = limitsViewStore[key]
  limitsViewStore = { default: flat }
}
if (!limitsViewStore.default || typeof limitsViewStore.default !== 'object') limitsViewStore.default = {}
if (!limitsViewStore.providers || typeof limitsViewStore.providers !== 'object') limitsViewStore.providers = {}

function limitsViewFor(providerId) {
  const override = providerId ? limitsViewStore.providers[providerId] : undefined
  const view = { ...defaultLimitsView }
  for (const source of [limitsViewStore.default, override]) {
    for (const key of limitsViewKeys) if (typeof source?.[key] === 'boolean') view[key] = source[key]
  }
  view.hideFromLimits = providerKindOf(providerId) === 'qwen-code' && override?.hideFromLimits === true
  return view
}

function saveLimitsView() {
  localStorage.setItem('limits-view', JSON.stringify(limitsViewStore))
}

function limitsViewSpoiler(providerId) {
  const view = limitsViewFor(providerId)
  const keys = providerKindOf(providerId) === 'qwen-code' ? [...limitsViewKeys, 'hideFromLimits'] : limitsViewKeys
  const switches = keys.map((key) => `<label class="form-check form-switch mb-0"><input class="form-check-input" type="checkbox" role="switch" data-limits-view="${key}" ${view[key] ? 'checked' : ''}><span class="form-check-label small">${escape(limitsViewLabels[key])}</span></label>`).join('')
  const hasOverride = Boolean(limitsViewStore.providers[providerId])
  const scope = providerId
    ? `Галочки действуют только на этого провайдера. <button type="button" class="btn btn-link btn-sm p-0 align-baseline small" data-limits-view-reset ${hasOverride ? '' : 'disabled'}>Сбросить к общим</button>`
    : 'Значения по умолчанию для провайдеров без своих настроек.'
  return `<details class="provider-limits-spoiler"><summary class="small text-body-secondary">Отображение лимитов</summary><div class="vstack gap-2 mt-2">${switches}<div class="small text-body-secondary">${scope} Настройка хранится в этом браузере.</div></div></details>`
}

function bindLimitsView(card, providerId) {
  card.querySelectorAll('[data-limits-view]').forEach((input) => {
    input.onchange = () => {
      const bucket = providerId ? (limitsViewStore.providers[providerId] ??= {}) : limitsViewStore.default
      bucket[input.dataset.limitsView] = input.checked
      saveLimitsView()
      syncLimitsViewInputs()
      rerenderLimits()
    }
  })
  const reset = card.querySelector('[data-limits-view-reset]')
  if (reset) reset.onclick = () => {
    delete limitsViewStore.providers[providerId]
    saveLimitsView()
    syncLimitsViewInputs()
    rerenderLimits()
  }
}

function syncLimitsViewInputs() {
  for (const card of providers.children) {
    const view = limitsViewFor(card.dataset.id)
    card.querySelectorAll('[data-limits-view]').forEach((input) => { input.checked = view[input.dataset.limitsView] !== false })
    const reset = card.querySelector('[data-limits-view-reset]')
    if (reset) reset.disabled = !limitsViewStore.providers[card.dataset.id]
  }
  const defaults = limitsViewFor()
  document.querySelectorAll('#limits-view-defaults [data-limits-view]').forEach((input) => { input.checked = defaults[input.dataset.limitsView] !== false })
}

const limitsViewDefaults = document.querySelector('[data-limits-view-defaults]')
if (limitsViewDefaults) {
  const view = limitsViewFor()
  limitsViewDefaults.innerHTML = limitsViewKeys.map((key) => `<label class="form-check form-switch mb-0"><input class="form-check-input" type="checkbox" role="switch" data-limits-view="${key}" ${view[key] ? 'checked' : ''}><span class="form-check-label small">${escape(limitsViewLabels[key])}</span></label>`).join('') + '<div class="small text-body-secondary">Для провайдеров без своих галочек. Свои настройки задаются в карточке провайдера. Хранится в этом браузере.</div>'
  bindLimitsView(limitsViewDefaults, '')
}

let lastUsagePayload = null
function rerenderLimits() {
  if (!lastUsagePayload) return
  limitsSignature = ''
  renderSideLimits(Promise.resolve(lastUsagePayload)).catch(() => undefined)
  for (const card of providers.children) fillUsage(card, { id: card.dataset.id }, Promise.resolve(lastUsagePayload)).catch(() => undefined)
}

const sideLimits = document.querySelector('#side-limits')
const sideLimitRows = document.querySelector('#side-limit-rows')
const sideLimitsRefresh = document.querySelector('#side-limits-refresh')
const sideLimitsUpdated = document.querySelector('#side-limits-updated')
const sideLimitsStatus = document.querySelector('#side-limits-status')
const USAGE_REFRESH_MS = 5 * 60 * 1000
let limitsTimer = 0
let limitsSeq = 0
let limitsDue = false
let limitsSignature = ''
let limitsFetchedAt = 0

function scheduleLimitsRefresh() {
  clearTimeout(limitsTimer)
  limitsDue = false
  limitsTimer = setTimeout(() => {
    limitsTimer = 0
    if (document.hidden) {
      limitsDue = true
      return
    }
    refreshLimits()
  }, USAGE_REFRESH_MS + 1000)
}

async function refreshLimits({ force = false } = {}) {
  if (document.hidden) {
    limitsDue = true
    return
  }
  const seq = ++limitsSeq
  if (force) {
    sideLimitsRefresh.disabled = true
    sideLimitsStatus.textContent = ''
  }
  try {
    const payload = await api(`/api/usage${force ? '?refresh=1' : ''}`)
    if (seq !== limitsSeq) return
    sideLimitsStatus.textContent = ''
    await renderSideLimits(Promise.resolve(payload))
    await Promise.all([...providers.children].map((card) => fillUsage(card, { id: card.dataset.id }, Promise.resolve(payload))))
  } catch (error) {
    if (seq !== limitsSeq) return
    if (force) sideLimitsStatus.textContent = `Не удалось обновить лимиты: ${error.message}`
    clearTimeout(limitsTimer)
    limitsTimer = setTimeout(refreshLimits, 60 * 1000)
  } finally {
    if (force) sideLimitsRefresh.disabled = false
  }
}

sideLimitsRefresh.onclick = () => refreshLimits({ force: true })

async function renderSideLimits(usageRequest) {
  const payload = await usageRequest
  lastUsagePayload = payload
  limitsFetchedAt = Number(payload.fetchedAt) || 0
  if (limitsFetchedAt) paintLimitsUpdated()
  else {
    sideLimitsUpdated.textContent = 'дата неизвестна'
    sideLimitsUpdated.removeAttribute('title')
  }
  scheduleLimitsRefresh()
  const rows = (payload.providers ?? [])
    .map((provider) => ({ ...provider, usage: provider.usage ?? {} }))
    .filter(({ id, usage }) => !limitsViewFor(id).hideFromLimits && (
      usage.paymentBlocked || manualSubscriptionProviders.has(providerKindOf(id)) || usage.windows?.length || usage.balance || usage.balanceNote || usage.notice || usage.subscription
    ))
  const signature = JSON.stringify([limitsViewStore, rows.map(({ id, label, usage, subscriptionDate }) => [id, label, usage.windows, usage.balance, usage.balanceNote, usage.notice, usage.subscription, usage.paymentBlocked, manualSubscriptionProviders.has(providerKindOf(id)) ? usage.plan : undefined, subscriptionDate])])
  sideLimits.hidden = false
  sideLimitRows.hidden = !rows.length
  if (!rows.length) {
    limitsSignature = ''
    sideLimitRows.replaceChildren()
    return
  }
  if (signature === limitsSignature) return
  limitsSignature = signature
  sideLimitRows.replaceChildren(...rows.map(sideLimit))
}

function sideLimit(provider) {
  const section = document.createElement('section')
  section.className = 'side-limit'
  section.dataset.id = provider.id
  section.dataset.kind = providerKindOf(provider.id)
  const name = document.createElement('div')
  name.className = 'side-limit-name'
  const label = document.createElement('span')
  label.innerHTML = `${providerMark(provider.id, provider.label)}<span>${escape(provider.label)}</span>`
  label.className = 'model-with-provider'
  name.append(label)
  const view = limitsViewFor(provider.id)
  section.append(name, ...usageStatusLines(provider.usage, provider.id, provider.subscriptionDate, view))
  if (provider.usage.balance && view.balance) {
    const balance = document.createElement('div')
    balance.className = 'small text-body-secondary'
    balance.textContent = `Баланс: ${formatMoney(provider.usage.balance.amount)} $`
    section.append(balance)
  }
  section.append(...(provider.usage.windows ?? []).map((item) => sideMeter(item, view)))
  for (const message of view.notes ? [provider.usage.balanceNote, provider.usage.notice].filter(Boolean) : []) {
    const note = document.createElement('div')
    note.className = 'small text-body-secondary'
    note.textContent = message
    section.append(note)
  }
  return section
}

const manualSubscriptionProviders = new Set(['codex', 'qwen-code'])
function manualSubscriptionKind(provider) {
  return providerKindOf(provider?.kind || provider?.id || provider)
}
const manualSubscriptionHints = {
  codex: 'Укажите дату из настроек оплаты ChatGPT. Чтобы удалить её, очистите поле и сохраните.',
  'qwen-code': 'Если срок Plus/Pro не подтянулся из chat.qwen.ai, укажите дату вручную. Чтобы удалить, очистите поле и сохраните.',
}

function providerLimitsSpoiler(provider) {
  if (!provider.accounts.some((account) => account.isDefault)) return ''
  const blocks = []
  if (manualSubscriptionProviders.has(manualSubscriptionKind(provider))) {
    blocks.push(`<div class="vstack gap-1"><label class="small" for="${escape(provider.id)}-subscription-date">Дата продления или окончания подписки</label><div class="d-flex flex-wrap gap-2"><input id="${escape(provider.id)}-subscription-date" class="form-control form-control-sm w-auto" type="date" value="${escape(provider.subscriptionDate || '')}"><button type="button" class="btn btn-outline-secondary btn-sm" data-save-subscription-date>Сохранить дату</button></div><div class="small text-body-secondary">${escape(manualSubscriptionHints[manualSubscriptionKind(provider)] || 'Укажите дату из настроек оплаты. Чтобы удалить её, очистите поле и сохраните.')}</div></div>`)
  }
  if (manualSubscriptionKind(provider) === 'qwen-code') {
    blocks.push(`<div class="vstack gap-1"><label class="small" for="qwen-code-chat-token">Сессия chat.qwen.ai для лимитов</label><input id="qwen-code-chat-token" class="form-control form-control-sm" type="password" autocomplete="off" placeholder="localStorage.token"><input id="qwen-code-chat-device" class="form-control form-control-sm" type="text" autocomplete="off" placeholder="localStorage.qwen_chat_device_id (необязательно)"><div class="d-flex flex-wrap gap-2"><button type="button" class="btn btn-outline-secondary btn-sm" data-save-qwen-chat-session>Подтянуть лимиты</button><button type="button" class="btn btn-outline-secondary btn-sm" data-clear-qwen-chat-session>Очистить сессию</button></div><div class="small text-body-secondary">Токен живёт ~15 минут. Скопируйте из DevTools → Application → Local Storage на chat.qwen.ai.</div></div>`)
  }
  let html = limitsViewSpoiler(provider.id)
  if (blocks.length) {
    const title = manualSubscriptionKind(provider) === 'qwen-code' ? 'Настройки лимитов и подписки' : 'Дата подписки'
    html += `<details class="provider-limits-spoiler"><summary class="small text-body-secondary">${escape(title)}</summary><div class="vstack gap-3 mt-2">${blocks.join('')}</div></details>`
  }
  return html
}

function usageStatusLines(usage, providerId, subscriptionDate, view = limitsViewFor(providerId)) {
  const lines = []
  if (manualSubscriptionProviders.has(providerId)) {
    const planName = Object.hasOwn(codexPlanNames, usage.plan) ? codexPlanNames[usage.plan] : usage.plan
    if (planName && view.plan) {
      const plan = document.createElement('div')
      plan.className = 'small text-body-secondary mb-0'
      plan.textContent = `Тариф: ${planName}`
      lines.push(plan)
    }
    if (subscriptionDate && view.subscription) {
      const date = document.createElement('div')
      date.className = 'small text-body-secondary mb-0'
      date.dataset.manualSubscriptionDate = subscriptionDate
      paintManualSubscriptionDate(date)
      lines.push(date)
    }
  }
  if (usage.subscription && view.subscription) {
    const { status, expiresAt, periodEndsAt } = usage.subscription
    const at = Number(expiresAt ?? periodEndsAt ?? '')
    const hasDate = Number.isFinite(at) && at > 0
    // Без даты «активна» / «нет подписки» только раздувает карточку лимитов.
    if (status === 'active' && !hasDate) {
      // skip
    } else if (status === 'none' && !hasDate) {
      // skip
    } else {
      const node = document.createElement('div')
      node.className = 'small mb-0'
      node.dataset.subscriptionStatus = status
      node.dataset.subscriptionDate = String(expiresAt ?? periodEndsAt ?? '')
      paintSubscription(node)
      if (!node.hidden) lines.push(node)
    }
  }
  if (usage.paymentBlocked) {
    const node = document.createElement('div')
    node.className = 'small text-warning mb-0'
    node.textContent = 'Grok отклонил запрос: недостаточно кредитов или нет доступа по подписке. '
    const link = document.createElement('a')
    link.href = 'https://grok.com/?_s=usage'
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    link.textContent = 'Проверить в Grok'
    node.append(link)
    lines.push(node)
  }
  return lines
}

const codexPlanNames = { free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro', team: 'Business', business: 'Business', enterprise: 'Enterprise', edu: 'Edu' }
const subscriptionDayCount = new Intl.PluralRules('ru-RU')

function paintManualSubscriptionDate(node) {
  const value = node.dataset.manualSubscriptionDate
  const now = new Date()
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  const days = (Date.parse(value) - today) / 86400000
  if (!Number.isFinite(days)) {
    node.hidden = true
    node.textContent = ''
    return
  }
  node.hidden = false
  const date = value.split('-').reverse().join('.')
  const units = { one: 'день', few: 'дня', many: 'дней', other: 'дней' }
  const text = (days < 0 ? `Указанная дата прошла · ${date}` : days === 0 ? `Указанная дата — сегодня · ${date}` : `До указанной даты: ${days} ${units[subscriptionDayCount.select(days)]} · ${date}`) + ' (вручную)'
  if (node.textContent !== text) node.textContent = text
}

function paintSubscription(node) {
  const status = node.dataset.subscriptionStatus
  const at = Number(node.dataset.subscriptionDate)
  const expired = status === 'expired' || (status === 'expiring' && at > 0 && at <= Date.now())
  const end = at > 0 ? new Date(at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }) : ''
  const text = expired ? `Подписка закончилась${end ? ` · ${end}` : ''}`
    : status === 'expiring' ? (end ? `До окончания подписки: ${resetShort(at)} · ${end}` : 'Подписка без продления · дата окончания неизвестна')
      : status === 'active' ? (at > Date.now() ? `До конца оплаченного периода: ${resetShort(at)} · ${end}` : end ? 'Оплаченный период истёк · ожидаем обновления' : '')
        : status === 'none' ? '' : 'Нет активной платной подписки'
  node.hidden = !text
  if (node.textContent !== text) node.textContent = text
  node.classList.toggle('text-warning', Boolean(text) && (expired || status === 'expiring'))
  node.classList.toggle('text-body-secondary', Boolean(text) && !expired && status !== 'expiring')
}

function sideMeter(item, view) {
  const remaining = Math.max(0, Math.min(100, 100 - item.usedPercent))
  const rounded = Math.round(remaining)
  const meter = document.createElement('div')
  meter.className = 'side-meter'
  const amount = view.amount ? usageAmount(item) : ''
  const caption = document.createElement('span')
  if (item.unit === '$' && amount) {
    caption.className = 'side-meter-money'
    caption.textContent = `${sideWindowLabel(item)} · ${amount}`
  } else caption.textContent = amount || sideWindowLabel(item)
  const reset = document.createElement('span')
  reset.className = 'side-reset'
  if (item.resetsAt && view.reset) {
    reset.dataset.reset = String(item.resetsAt)
    reset.textContent = resetShort(item.resetsAt)
  }
  const value = document.createElement('strong')
  value.textContent = view.percent ? `${rounded}%` : ''
  const bar = document.createElement('div')
  bar.className = 'progress'
  bar.setAttribute('role', 'progressbar')
  bar.setAttribute('aria-valuenow', String(rounded))
  bar.setAttribute('aria-valuemin', '0')
  bar.setAttribute('aria-valuemax', '100')
  const fill = document.createElement('div')
  fill.className = `progress-bar ${usageBar(item.usedPercent)}`
  fill.style.width = `${remaining}%`
  bar.append(fill)
  meter.title = [`${rounded}% осталось`, usageAmount(item), item.resetsAt ? resetAbsolute(item.resetsAt) : ''].filter(Boolean).join('. ')
  meter.append(caption, reset, value, bar)
  return meter
}

function resetShort(timestamp) {
  const left = timestamp - Date.now()
  if (left <= 0) return 'сейчас'
  const minutes = Math.ceil(left / 60000)
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const mins = minutes % 60
  if (days) return hours ? `${days}д ${hours}ч` : `${days}д`
  if (hours) return mins ? `${hours}ч ${mins}м` : `${hours}ч`
  return `${mins || 1}м`
}

function elapsedSince(timestamp) {
  const passed = Date.now() - timestamp
  if (passed < 5000) return 'только что'
  const seconds = Math.floor(passed / 1000)
  if (seconds < 60) return `${seconds} с назад`
  const minutes = Math.floor(seconds / 60)
  const secs = seconds % 60
  if (minutes < 60) return secs ? `${minutes} мин ${secs} с назад` : `${minutes} мин назад`
  const hours = Math.floor(minutes / 60)
  const mins = minutes % 60
  if (hours < 24) return mins ? `${hours} ч ${mins} мин назад` : `${hours} ч назад`
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours ? `${days} д ${remHours} ч назад` : `${days} д назад`
}

function paintLimitsUpdated() {
  if (!limitsFetchedAt) return
  sideLimitsUpdated.textContent = elapsedSince(limitsFetchedAt)
  sideLimitsUpdated.title = `Обновлено ${new Date(limitsFetchedAt).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}`
}

function tickSideResets() {
  paintLimitsUpdated()
  if (document.hidden) return
  document.querySelectorAll('[data-subscription-status]').forEach(paintSubscription)
  document.querySelectorAll('[data-manual-subscription-date]').forEach(paintManualSubscriptionDate)
  if (sideLimits.hidden) return
  sideLimits.querySelectorAll('[data-reset]').forEach((node) => {
    const at = Number(node.dataset.reset)
    if (Number.isFinite(at)) node.textContent = resetShort(at)
  })
}

function sideWindowLabel(item) {
  const kind = item.kind === 'session' ? '5 ч' : item.kind === 'weekly' ? '7 д' : ''
  if (item.scope) return kind ? `${item.scope} · ${kind}` : item.scope
  return kind || 'Лимит'
}

function formatMoney(value) {
  return new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(value)
}

function usageAmount(item) {
  const limit = Number(item?.limit)
  if (!Number.isFinite(limit) || limit < 0 || (limit === 0 && item?.unit !== '$')) return ''
  const rawRemaining = Number(item?.remaining)
  const used = Number(item?.used)
  const remaining = Number.isFinite(rawRemaining) ? rawRemaining : Number.isFinite(used) ? Math.max(0, limit - used) : NaN
  if (!Number.isFinite(remaining)) return ''
  const format = item.unit === '$' ? formatMoney : formatTokens
  return `${format(remaining)} из ${format(limit)} ${item.unit || ''}`.trim()
}

async function fillUsage(card, provider, usageRequest) {
  const payload = await usageRequest
  const info = payload.providers?.find((item) => item.id === provider.id)
  const usage = info?.usage ?? { windows: [], error: info?.error || payload.error || 'Нет данных о квоте' }
  const target = card.querySelector('[data-usage]')
  if (!target) return
  const view = limitsViewFor(provider.id)
  const notes = []
  if (usage.balance && view.balance) notes.push(`Баланс счёта: ${formatMoney(usage.balance.amount)} $`)
  if (view.notes) {
    if (usage.balanceNote) notes.push(usage.balanceNote)
    if (usage.notice) notes.push(usage.notice)
  }
  if (usage.windows?.length || notes.length) {
    target.innerHTML = notes.map((note) => `<p class="text-body-secondary small mb-0">${escape(note)}</p>`).join('') + (usage.windows ?? []).map((item) => {
      const remaining = Math.max(0, Math.min(100, 100 - item.usedPercent))
      const amount = view.amount ? usageAmount(item) : ''
      const label = amount ? `${windowLabel(item)} · ${amount}` : windowLabel(item)
      const percentText = view.percent ? `${Math.round(remaining)}% осталось` : ''
      const resetPart = view.reset ? resetText(item) : ''
      const summary = percentText + (percentText ? resetPart : resetPart.replace(/^ · /, ''))
      return `<div><div class="d-flex justify-content-between gap-2 small mb-1"><span class="text-body-secondary">${escape(label)}</span><strong${item.resetsAt ? ` title="${escape(resetAbsolute(item.resetsAt))}"` : ''}>${summary}</strong></div><div class="progress" role="progressbar" aria-valuenow="${Math.round(remaining)}" aria-valuemin="0" aria-valuemax="100" style="height:8px"><div class="progress-bar ${usageBar(item.usedPercent)}" style="width:${remaining}%"></div></div></div>`
    }).join('')
  } else if (usage.subscription || usage.paymentBlocked) {
    target.replaceChildren()
  } else {
    target.innerHTML = `<p class="text-body-secondary mb-0">${escape(usage.error || 'Нет данных о квоте')}</p>`
  }
  target.prepend(...usageStatusLines(usage, provider.id, info?.subscriptionDate ?? provider.subscriptionDate, view))
}

async function api(path, options = {}) {
  const headers = { 'content-type': 'application/json', ...options.headers }
  const settingsKey = sessionStorage.getItem('settingsKey')
  if (settingsKey) headers['x-settings-key'] = settingsKey
  const response = await fetch(path, { ...options, headers })
  const payload = await response.json().catch(() => ({}))
  if (response.status === 401 && payload.error?.code === 'settings_auth') {
    const entered = await askSettingsKey(payload.error.message)
    if (!entered) throw new Error('Вход отменён')
    sessionStorage.setItem('settingsKey', entered)
    return api(path, options)
  }
  if (!response.ok) throw new Error(payload.error?.message ?? response.statusText)
  return payload
}

let settingsLogin
function askSettingsKey(message) {
  if (settingsLogin) return settingsLogin
  const dialog = document.querySelector('#settings-login')
  const input = document.querySelector('#settings-login-key')
  const status = document.querySelector('#settings-login-status')
  const cancel = document.querySelector('#settings-login-cancel')
  const form = dialog.querySelector('form')
  status.textContent = message === 'Неверный ключ настроек' ? message : ''
  input.value = ''
  settingsLogin = new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      form.onsubmit = null
      cancel.onclick = null
      dialog.removeEventListener('close', onClose)
      if (dialog.open) dialog.close()
      resolve(value)
    }
    const onClose = () => finish('')
    form.onsubmit = (event) => {
      event.preventDefault()
      const key = input.value.trim()
      if (!key) return
      finish(key)
    }
    cancel.onclick = () => finish('')
    dialog.addEventListener('close', onClose)
    dialog.showModal()
    input.focus()
  }).finally(() => { settingsLogin = null })
  return settingsLogin
}

function resetText(item) {
  if (!item.resetsAt) return ''
  const left = item.resetsAt - Date.now()
  if (left <= 0) return ' · сброс сейчас'
  const minutes = Math.floor(left / 60000)
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const parts = []
  if (days) parts.push(`${days}д`)
  if (hours) parts.push(`${hours}ч`)
  if (!days && minutes % 60) parts.push(`${minutes % 60}м`)
  return ` · сброс через ${parts.join(' ') || 'меньше минуты'}`
}

function resetAbsolute(timestamp) {
  return `Сброс ${new Date(timestamp).toLocaleString()}`
}

function windowLabel(item) {
  const base = item.kind === 'session' ? 'Окно 5 часов' : item.kind === 'weekly' ? 'Неделя' : 'Окно'
  return item.scope ? `${base} · ${item.scope}` : base
}

function usageBar(percent) {
  if (percent >= 95) return 'bg-danger'
  if (percent >= 80) return 'bg-warning'
  return 'bg-success'
}

function networkNote(settings) {
  const port = settings.effectivePort || settings.port
  const page = settings.settingsExposure || 'localhost'
  if (settings.exposure === 'lan') {
    const addresses = settings.lanAddresses?.length ? settings.lanAddresses.map((ip) => `http://${ip}:${port}/v1`).join(', ') : 'адрес локальной сети не найден'
    return `Для других компьютеров сети: ${addresses}. Брандмауэр Windows может запросить разрешение.`
  }
  if (settings.exposure === 'internet') {
    return `Сервер слушает все сетевые интерфейсы. Проброс порта и брандмауэр настраиваются отдельно. ${settingsNote(settings)}`
  }
  if (page !== 'localhost') {
    const addresses = settings.lanAddresses?.length ? settings.lanAddresses.map((ip) => `http://${ip}:${port}/`).join(', ') : 'адрес локальной сети не найден'
    return `API отвечает только на этом компьютере. Страница настроек: ${addresses}.`
  }
  return 'Сервер отвечает только на этом компьютере.'
}

function settingsNote(settings) {
  return settingsAccessNote(settings.settingsExposure || 'localhost', settings.settingsKeyScope || 'internet')
}

function settingsAccessNote(exposure, scope) {
  if (exposure === 'localhost') return 'Страница настроек доступна только с этого компьютера. Ключ с него не спрашивается.'
  if (exposure === 'lan' && scope === 'lan') return 'Страница настроек открыта в локальной сети. С других компьютеров сети нужен ключ, с этого — нет.'
  if (exposure === 'lan') return 'Страница настроек открыта в локальной сети без ключа. Из интернета она не откроется.'
  if (scope === 'lan') return 'Страница настроек открыта из интернета. Ключ нужен и из локальной сети, и из интернета. С этого компьютера — нет.'
  return 'Страница настроек открыта из интернета. Ключ нужен только оттуда: в локальной сети и на этом компьютере он не спрашивается.'
}

function syncSettingsAccess() {
  const exposure = document.querySelector('#settings-exposure').value
  const scope = document.querySelector('#settings-key-scope').value
  const key = document.querySelector('#settings-key').value.trim()
  const needsKey = exposure === 'internet' || (exposure === 'lan' && scope === 'lan')
  document.querySelector('#remote-note').textContent = settingsAccessNote(exposure, scope)
  document.querySelector('#settings-key-note').textContent = needsKey && !key
    ? 'Укажите ключ: без него такой доступ к настройкам не сохранится.'
    : 'С этого компьютера ключ не спрашивается, чтобы нельзя было закрыть себе вход.'
}
document.querySelector('#settings-exposure').onchange = syncSettingsAccess
document.querySelector('#settings-key-scope').onchange = syncSettingsAccess
document.querySelector('#settings-key').oninput = syncSettingsAccess

function apiKeyScopeNote(scope) {
  if (scope === 'none') return 'Ключ API не спрашивается ни с этого компьютера, ни из сети.'
  if (scope === 'internet') return 'Ключ нужен только из интернета. На этом компьютере и в локальной сети запрос проходит без него.'
  if (scope === 'lan') return 'Ключ нужен из локальной сети и из интернета. На этом компьютере не спрашивается.'
  return 'Ключ нужен отовсюду, включая этот компьютер. Подойдёт любой ключ из списка.'
}

function syncApiKeyScope() {
  const scope = document.querySelector('#api-key-scope').value
  const missing = scope !== 'none' && !document.querySelector('#api-keys').children.length
  document.querySelector('#api-key-note').textContent = missing
    ? 'Добавьте хотя бы один ключ: без него такой режим не сохранится.'
    : apiKeyScopeNote(scope)
}
document.querySelector('#api-key-scope').onchange = syncApiKeyScope

function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(8))
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function newApiKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return `sta_${[...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

let keyModelCatalog = []
let keyUsageByLabel = new Map()
let pendingStatsKey = null

async function loadKeyModelCatalog() {
  const [catalog, pools] = await Promise.all([
    api('/api/catalog').catch(() => ({ data: [] })),
    api('/api/pools').catch(() => ({ data: [] })),
  ])
  const models = (catalog.data ?? []).filter((model) => model.enabled !== false).map((model) => ({
    id: model.id,
    name: model.name || model.id,
    provider: model.provider || '',
    capability: model.capability || 'chat',
  }))
  const poolRows = (pools.data ?? []).map((pool) => ({ id: `pool/${pool.id}`, name: pool.id, provider: 'Пул', capability: 'chat' }))
  keyModelCatalog = [...poolRows, ...models]
}

async function renderApiKeys(keys, usage = []) {
  keyUsageByLabel = new Map((usage ?? []).map((item) => [item.key, item]))
  await loadKeyModelCatalog().catch(() => { keyModelCatalog = [] })
  document.querySelector('#api-keys').replaceChildren(...keys.map((item) => apiKeyRow(item)))
  syncApiKeyScope()
}

function apiKeyUsageText(label) {
  const usage = keyUsageByLabel.get(label)
  if (!usage || !usage.requests) return 'Пока нет запросов'
  return `${usage.requests} ${pluralRequests(usage.requests)} · ${formatTokens(usage.total)} токенов`
}

function pluralRequests(count) {
  const mod10 = count % 10
  const mod100 = count % 100
  if (mod10 === 1 && mod100 !== 11) return 'запрос'
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'запроса'
  return 'запросов'
}

function apiKeyModelsOf(item) {
  return Array.isArray(item.models) ? item.models : null
}

function apiKeyModelOptions(selected) {
  const seen = new Set(keyModelCatalog.map((model) => model.id))
  const extra = (selected ?? []).filter((id) => !seen.has(id)).map((id) => ({ id, name: id, provider: '', capability: 'chat' }))
  return [...keyModelCatalog, ...extra]
}

function apiKeyRow(item) {
  const row = document.createElement('div')
  row.className = 'settings-key-card'
  row.dataset.id = item.id || newId()
  const selected = apiKeyModelsOf(item)
  const restricted = Boolean(selected)
  const options = apiKeyModelOptions(selected)
  const checked = new Set(selected ?? [])
  const modelRows = options.map((model) => `<label class="model-option py-1"><input class="form-check-input" type="checkbox" data-model value="${escape(model.id)}" ${checked.has(model.id) ? 'checked' : ''}><span class="model-option-text"><strong class="model-with-provider">${model.provider && model.provider !== 'Пул' ? providerMark(providerIdOfCatalog(model), model.provider) : ''}<span>${escape(model.name)}</span></strong><small class="text-body-secondary"><code>${escape(model.id)}</code>${model.capability && model.capability !== 'chat' ? ` · ${escape(model.capability)}` : ''}</small></span></label>`).join('')
  row.innerHTML = `<div class="settings-key"><input class="form-control" data-label placeholder="Для кого" maxlength="80" autocomplete="off" value="${escape(item.label || '')}"><div class="input-group"><input class="form-control" data-key type="password" autocomplete="off" spellcheck="false" value="${escape(item.key || '')}"><button type="button" class="btn btn-outline-secondary btn-icon" data-show title="Показать" aria-label="Показать"><svg viewBox="0 0 24 24"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg></button><button type="button" class="btn btn-outline-secondary btn-icon" data-copy title="Копировать" aria-label="Копировать"><svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5h10"/></svg></button><button type="button" class="btn btn-outline-secondary btn-icon" data-new title="Новый ключ" aria-label="Новый ключ"><svg viewBox="0 0 24 24"><path d="M21 4v6h-6"/><path d="M3 20v-6h6"/><path d="M20 10a8 8 0 0 0-14-3L3 10"/><path d="M4 14a8 8 0 0 0 14 3l3-3"/></svg></button><button type="button" class="btn btn-outline-secondary btn-icon" data-remove title="Удалить" aria-label="Удалить"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button></div></div>
    <div class="d-flex flex-wrap justify-content-between align-items-center gap-2">
      <span class="small text-body-secondary" data-usage>${escape(apiKeyUsageText(item.label || ''))}</span>
      <button type="button" class="btn btn-outline-secondary btn-sm" data-stats>Статистика</button>
    </div>
    <label class="form-check mb-0"><input class="form-check-input" type="checkbox" data-all-models ${restricted ? '' : 'checked'}><span class="form-check-label">Все модели</span></label>
    <details class="border rounded settings-key-models" data-models-picker ${restricted ? '' : 'hidden'} ${restricted ? 'open' : ''}>
      <summary class="d-flex justify-content-between align-items-center gap-2 px-3 py-2"><strong>Доступные модели</strong><span class="text-body-secondary small" data-model-count>${restricted ? `${checked.size} из ${options.length}` : 'все'}</span></summary>
      <div class="p-3 vstack gap-2">
        <input class="form-control form-control-sm" type="search" data-model-filter placeholder="Поиск по моделям" aria-label="Поиск моделей ключа" autocomplete="off">
        <div class="d-flex flex-wrap gap-2"><button type="button" class="btn btn-outline-secondary btn-sm" data-all>Все</button><button type="button" class="btn btn-outline-secondary btn-sm" data-none>Ничего</button></div>
        <div class="model-list">${modelRows || '<p class="text-body-secondary small mb-0">Модели появятся после входа в подписку</p>'}</div>
        <p class="text-body-secondary small mb-0" data-no-models role="status" hidden>Модели не найдены</p>
      </div>
    </details>`
  const allModels = row.querySelector('[data-all-models]')
  const picker = row.querySelector('[data-models-picker]')
  const count = row.querySelector('[data-model-count]')
  const search = row.querySelector('[data-model-filter]')
  const list = row.querySelector('.model-list')
  const noModels = row.querySelector('[data-no-models]')
  const modelInputs = () => [...row.querySelectorAll('[data-model]')]
  const syncModels = () => {
    const limited = !allModels.checked
    picker.hidden = !limited
    if (limited) picker.open = true
    const picked = modelInputs().filter((input) => input.checked).length
    count.textContent = limited ? `${picked} из ${modelInputs().length}` : 'все'
  }
  allModels.onchange = syncModels
  row.querySelector('[data-all]').onclick = () => {
    for (const input of modelInputs()) input.checked = true
    syncModels()
  }
  row.querySelector('[data-none]').onclick = () => {
    for (const input of modelInputs()) input.checked = false
    syncModels()
  }
  list.onchange = syncModels
  search.oninput = () => {
    const query = search.value.trim().toLowerCase()
    let matches = 0
    for (const option of list.querySelectorAll('.model-option')) {
      option.hidden = Boolean(query) && !option.textContent.toLowerCase().includes(query)
      if (!option.hidden) matches += 1
    }
    noModels.hidden = !query || matches > 0
  }
  row.querySelector('[data-label]').oninput = () => {
    row.querySelector('[data-usage]').textContent = apiKeyUsageText(row.querySelector('[data-label]').value.trim())
  }
  row.querySelector('[data-stats]').onclick = () => {
    pendingStatsKey = row.querySelector('[data-label]').value.trim()
    location.hash = '#stats'
  }
  row.querySelector('[data-show]').onclick = () => {
    const input = row.querySelector('[data-key]')
    const button = row.querySelector('[data-show]')
    const hidden = input.type === 'password'
    input.type = hidden ? 'text' : 'password'
    button.title = hidden ? 'Скрыть' : 'Показать'
    button.setAttribute('aria-label', button.title)
  }
  row.querySelector('[data-copy]').onclick = async (event) => {
    const ok = await copyText(row.querySelector('[data-key]').value, event.currentTarget)
    document.querySelector('#port-status').textContent = ok ? 'Ключ скопирован' : 'Не удалось скопировать ключ'
  }
  row.querySelector('[data-new]').onclick = () => {
    row.querySelector('[data-key]').value = newApiKey()
  }
  row.querySelector('[data-remove]').onclick = () => {
    row.remove()
    syncApiKeyScope()
  }
  syncModels()
  return row
}

function providerIdOfCatalog(model) {
  const id = String(model.id || '')
  return id.includes('/') ? id.slice(0, id.indexOf('/')) : ''
}

function collectApiKeys() {
  return [...document.querySelectorAll('#api-keys > .settings-key-card')].map((row) => {
    const all = row.querySelector('[data-all-models]').checked
    const models = all ? undefined : [...row.querySelectorAll('[data-model]:checked')].map((input) => input.value)
    if (!all && !models.length) throw new Error(`У ключа «${row.querySelector('[data-label]').value.trim() || 'без подписи'}» выберите хотя бы одну модель или включите «Все модели»`)
    return {
      id: row.dataset.id,
      label: row.querySelector('[data-label]').value.trim(),
      key: row.querySelector('[data-key]').value.trim(),
      ...(models ? { models } : {}),
    }
  })
}
document.querySelector('#add-api-key').onclick = () => {
  document.querySelector('#api-keys').append(apiKeyRow({ id: newId(), label: '', key: newApiKey() }))
  syncApiKeyScope()
}

function bindReveal(inputId, buttonId) {
  document.querySelector(buttonId).onclick = () => {
    const input = document.querySelector(inputId)
    const button = document.querySelector(buttonId)
    const hidden = input.type === 'password'
    input.type = hidden ? 'text' : 'password'
    button.title = hidden ? 'Скрыть' : 'Показать'
    button.setAttribute('aria-label', button.title)
  }
}
bindReveal('#settings-key', '#show-settings-key')
document.querySelector('#copy-settings-key').onclick = async (event) => {
  const ok = await copyText(document.querySelector('#settings-key').value, event.currentTarget)
  document.querySelector('#port-status').textContent = ok ? 'Ключ настроек скопирован' : 'Не удалось скопировать ключ настроек'
}
document.querySelector('#regenerate-settings-key').onclick = async () => {
  const status = document.querySelector('#port-status')
  status.textContent = 'Создаю ключ настроек…'
  try {
    const saved = await api('/api/settings', { method: 'POST', body: JSON.stringify({ regenerateSettingsKey: true }) })
    document.querySelector('#settings-key').value = saved.settingsKey
    syncSettingsAccess()
    status.textContent = 'Новый ключ настроек сохранён'
  } catch (error) {
    status.textContent = error.message
  }
}
document.querySelector('#apply-port').onclick = async () => {
  const button = document.querySelector('#apply-port')
  const status = document.querySelector('#port-status')
  const port = Number(document.querySelector('#port').value.trim())
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    status.textContent = 'Порт должен быть числом от 1 до 65535'
    return
  }
  button.disabled = true
  status.textContent = 'Проверяю порт…'
  try {
    const saved = await api('/api/settings', { method: 'POST', body: JSON.stringify({ port }) })
    const target = pageUrlForPort(saved.port)
    const unchanged = target === pageUrlForPort(currentPagePort())
    status.textContent = unchanged ? 'Этот порт уже используется приложением. Изменения не нужны.' : 'Порт свободен. Переключаю…'
    if (!unchanged) setTimeout(() => { location.href = target }, 400)
  } catch (error) {
    status.textContent = error.message
  } finally {
    button.disabled = false
  }
}
const strategyName = { 'most-remaining': 'Где больше остаток', 'first-available': 'Первая с лимитом', 'by-complexity': 'По сложности запроса' }
const classifierName = { heuristic: 'Эвристики', llm: 'LLM-классификатор', auto: 'LLM, при сбое эвристики' }
const tierName = { light: 'light', medium: 'medium', heavy: 'heavy' }
let complexitySettings = null
let modelTiers = {}

function applyComplexity(complexity) {
  complexitySettings = complexity || { heuristic: { enabled: false, mediumAt: 1, heavyAt: 3 }, llm: { enabled: false, model: '', timeoutMs: 1500 } }
  const heuristic = complexitySettings.heuristic || {}
  const llm = complexitySettings.llm || {}
  document.querySelector('#cx-heuristic').checked = Boolean(heuristic.enabled)
  document.querySelector('#cx-medium-at').value = heuristic.mediumAt ?? 1
  document.querySelector('#cx-heavy-at').value = heuristic.heavyAt ?? 3
  document.querySelector('#cx-llm').checked = Boolean(llm.enabled)
  document.querySelector('#cx-llm-timeout').value = llm.timeoutMs ?? 1500
  fillClassifierModels()
}

function complexityEnabled() {
  const cfg = complexitySettings
  return Boolean(cfg?.heuristic?.enabled || (cfg?.llm?.enabled && cfg?.llm?.model))
}

function enabledClassifierOptions() {
  const options = []
  if (complexitySettings?.heuristic?.enabled) options.push('heuristic')
  if (complexitySettings?.llm?.enabled && complexitySettings?.llm?.model) options.push('llm')
  if (options.length === 2) options.push('auto')
  return options
}

async function fillClassifierModels() {
  const select = document.querySelector('#cx-llm-model')
  if (!select) return
  const payload = await api('/api/model-tiers').catch(() => ({ models: [] }))
  if (payload.assigned) modelTiers = payload.assigned
  const current = complexitySettings?.llm?.model || ''
  const rows = (payload.models ?? []).filter((model) => model.enabled !== false)
  select.replaceChildren(...(rows.length ? rows.map((model) => new Option(`${model.provider}: ${model.name || model.id}`, model.id, false, model.id === current)) : [new Option('Сначала войдите в провайдера', '')]))
  if (current && !rows.some((model) => model.id === current)) select.add(new Option(current, current, false, true), 0)
  select.value = current
  const mark = document.querySelector('#cx-llm-mark')
  const syncMark = () => { mark.innerHTML = select.value ? providerMark(providerOfModel(select.value)) : '' }
  select.onchange = syncMark
  syncMark()
}
document.querySelector('#cx-save').onclick = async () => {
  const status = document.querySelector('#cx-status')
  status.textContent = 'Сохраняю…'
  try {
    const saved = await api('/api/settings', {
      method: 'POST',
      body: JSON.stringify({
        complexity: {
          heuristic: {
            enabled: document.querySelector('#cx-heuristic').checked,
            mediumAt: Number(document.querySelector('#cx-medium-at').value),
            heavyAt: Number(document.querySelector('#cx-heavy-at').value),
          },
          llm: {
            enabled: document.querySelector('#cx-llm').checked,
            model: document.querySelector('#cx-llm-model').value,
            timeoutMs: Number(document.querySelector('#cx-llm-timeout').value),
          },
        },
      }),
    })
    applyComplexity(saved.complexity)
    status.textContent = 'Сохранено'
  } catch (error) {
    status.textContent = error.message
  }
}
const poolIcons = {
  grip: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="7" r="1.4"/><circle cx="15" cy="7" r="1.4"/><circle cx="9" cy="12" r="1.4"/><circle cx="15" cy="12" r="1.4"/><circle cx="9" cy="17" r="1.4"/><circle cx="15" cy="17" r="1.4"/></svg>',
  up: '<svg viewBox="0 0 24 24"><path d="m6 14 6-6 6 6"/></svg>',
  down: '<svg viewBox="0 0 24 24"><path d="m6 10 6 6 6-6"/></svg>',
  remove: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  pencil: '<svg viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
}
function poolModelName(id) {
  return poolCatalog.find((model) => model.id === id)?.name || ''
}
function poolIgnoreSet(pool) {
  if (Array.isArray(pool?.ignoreLimits)) return new Set(pool.ignoreLimits)
  if (pool?.ignoreLimit) return new Set(pool.members ?? [])
  return new Set()
}
function pluralModels(count) {
  const mod10 = count % 10
  const mod100 = count % 100
  if (mod10 === 1 && mod100 !== 11) return `${count} модель`
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} модели`
  return `${count} моделей`
}
function setPoolPicker(open) {
  document.querySelector('#pool-picker').hidden = !open
  document.querySelector('#pool-add-toggle').setAttribute('aria-expanded', String(open))
  if (open) document.querySelector('#pool-search').focus()
}
function movePoolMember(from, to) {
  if (from === to || from < 0 || to < 0 || from >= poolMembers.length || to >= poolMembers.length) return
  const [item] = poolMembers.splice(from, 1)
  poolMembers.splice(from < to ? to - 1 : to, 0, item)
  renderPoolPicked()
}
function renderPoolMembers() {
  const query = document.querySelector('#pool-search').value.trim().toLowerCase()
  const selected = new Set(poolMembers)
  const models = poolCatalog.filter((model) => !selected.has(model.id) && `${model.id} ${model.name} ${model.provider || ''} ${modelTiers[model.id] || ''}`.toLowerCase().includes(query))
  const box = document.querySelector('#pool-members')
  if (!models.length) {
    const empty = document.createElement('p')
    empty.className = 'text-body-secondary small mb-0 px-2 py-2'
    empty.textContent = poolCatalog.length && poolCatalog.every((model) => selected.has(model.id)) ? 'Все подходящие модели уже в пуле' : 'Ничего не найдено'
    box.replaceChildren(empty)
    return
  }
  box.replaceChildren(...models.map((model) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'list-group-item list-group-item-action text-start d-flex align-items-center gap-2'
    const tier = modelTiers[model.id]
    button.innerHTML = `<span class="min-w-0 flex-grow-1"><span class="model-with-provider">${providerMark(providerOfModel(model.id), model.provider)}<code>${escape(model.id)}</code></span><small class="d-block text-body-secondary">${escape(model.name || model.provider || '')}</small></span>${tier ? `<span class="badge rounded-pill border tier-${tier}">${tierName[tier]}</span>` : ''}`
    button.onclick = () => {
      poolMembers.push(model.id)
      renderPoolPicked()
      renderPoolMembers()
    }
    return button
  }))
}
function renderPoolPicked() {
  renderPoolPickedRows()
  if (document.querySelector('#pool-strategy').value === 'by-complexity') syncPoolStrategy()
}
function renderPoolPickedRows() {
  const box = document.querySelector('#pool-picked')
  if (!poolMembers.length) {
    const empty = document.createElement('p')
    empty.className = 'text-body-secondary border rounded p-3 mb-0'
    empty.textContent = 'Добавьте хотя бы две модели'
    box.replaceChildren(empty)
    return
  }
  box.replaceChildren(...poolMembers.map((id, index) => {
    const row = document.createElement('div')
    row.className = 'list-group-item d-flex align-items-center gap-2 pool-member'
    const name = poolModelName(id)
    const tier = tierBadge(id)
    row.innerHTML = `<span class="pool-grip" title="Перетащите, чтобы изменить порядок">${poolIcons.grip}</span><span class="text-body-secondary small" style="width:1.25rem">${index + 1}</span><span class="min-w-0 flex-grow-1"><span class="model-with-provider">${providerMark(providerOfModel(id))}<code>${escape(id)}</code></span>${name ? `<small class="d-block text-body-secondary">${escape(name)}</small>` : ''}<label class="form-check pool-ignore mt-1 mb-0"><input class="form-check-input" type="checkbox" data-ignore-limit ${poolIgnoreLimits.has(id) ? 'checked' : ''}><span class="form-check-label small">Игнорировать конец лимита</span></label></span>${tier}<span class="pool-actions"><button type="button" class="btn btn-outline-secondary btn-icon" data-up title="Выше" aria-label="Выше"${index === 0 ? ' disabled' : ''}>${poolIcons.up}</button><button type="button" class="btn btn-outline-secondary btn-icon" data-down title="Ниже" aria-label="Ниже"${index === poolMembers.length - 1 ? ' disabled' : ''}>${poolIcons.down}</button><button type="button" class="btn btn-outline-secondary btn-icon" data-remove title="Убрать" aria-label="Убрать">${poolIcons.remove}</button></span>`
    const grip = row.querySelector('.pool-grip')
    grip.draggable = true
    grip.ondragstart = (event) => {
      poolDragIndex = index
      row.classList.add('dragging')
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', String(index))
    }
    grip.ondragend = () => {
      poolDragIndex = -1
      row.classList.remove('dragging')
    }
    row.ondragover = (event) => {
      if (poolDragIndex < 0) return
      event.preventDefault()
      row.classList.add('drag-over')
    }
    row.ondragleave = () => row.classList.remove('drag-over')
    row.ondrop = (event) => {
      event.preventDefault()
      row.classList.remove('drag-over')
      const from = poolDragIndex >= 0 ? poolDragIndex : Number(event.dataTransfer.getData('text/plain'))
      movePoolMember(from, index)
    }
    row.querySelector('[data-up]').onclick = () => movePoolMember(index, index - 1)
    row.querySelector('[data-down]').onclick = () => movePoolMember(index, index + 1)
    row.querySelector('[data-ignore-limit]').onchange = (event) => {
      if (event.currentTarget.checked) poolIgnoreLimits.add(id)
      else poolIgnoreLimits.delete(id)
    }
    row.querySelector('[data-remove]').onclick = () => {
      poolMembers.splice(index, 1)
      poolIgnoreLimits.delete(id)
      renderPoolPicked()
      renderPoolMembers()
    }
    return row
  }))
}
function tierBadge(id) {
  if (!complexityEnabled()) return ''
  const tier = modelTiers[id]
  const label = tierName[tier] || 'без уровня'
  const kind = tier || 'unset'
  return `<span class="badge rounded-pill border tier-${kind}">${label}</span>`
}
function syncPoolStrategy() {
  const select = document.querySelector('#pool-strategy')
  const option = select.querySelector('option[value="by-complexity"]')
  const enabled = complexityEnabled()
  option.hidden = !enabled
  option.disabled = !enabled
  const box = document.querySelector('#pool-complexity')
  const note = document.querySelector('#pool-complexity-note')
  if (select.value !== 'by-complexity') {
    box.hidden = true
    return
  }
  box.hidden = false
  const classifier = document.querySelector('#pool-classifier')
  const options = enabledClassifierOptions()
  classifier.replaceChildren(...options.map((value) => new Option(classifierName[value], value)))
  const wanted = classifier.dataset.value
  classifier.value = options.includes(wanted) ? wanted : options[0] || ''
  if (!poolMembers.length) {
    note.textContent = ''
    return
  }
  const missing = ['light', 'medium', 'heavy'].filter((tier) => !poolMembers.some((id) => (modelTiers[id] || 'medium') === tier))
  note.className = `small mb-0 ${missing.length ? 'text-warning' : 'text-body-secondary'}`
  note.textContent = missing.length
    ? `Нет моделей уровня ${missing.join(', ')}: такие запросы уйдут на соседний уровень. Уровень задаётся во вкладке «Модели».`
    : 'Каждый уровень представлен хотя бы одной моделью.'
}
function openPoolDialog(pool) {
  const form = document.querySelector('#pool-form')
  poolEditingId = pool?.id ?? null
  poolMembers = pool ? [...pool.members] : []
  poolIgnoreLimits = poolIgnoreSet(pool)
  form.reset()
  form.elements.id.value = pool?.id ?? ''
  const strategy = pool?.strategy === 'first-available' || pool?.strategy === 'by-complexity' ? pool.strategy : 'most-remaining'
  form.elements.strategy.value = strategy
  document.querySelector('#pool-classifier').dataset.value = pool?.classifier || ''
  document.querySelector('#pool-dialog-title').textContent = pool ? 'Редактировать пул' : 'Новый пул'
  document.querySelector('#pool-status').textContent = ''
  document.querySelector('#pool-search').value = ''
  setPoolPicker(false)
  renderPoolPicked()
  renderPoolMembers()
  syncPoolStrategy()
  document.querySelector('#pool-dialog').showModal()
  if (!pool) form.elements.id.focus()
}
async function loadPools() {
  const [catalog, pools, tiers] = await Promise.all([api('/api/catalog').catch(() => null), api('/api/pools'), api('/api/model-tiers').catch(() => ({ assigned: {}, models: [] }))])
  // каталог падает целиком, если один провайдер ответил ошибкой; тогда берём список из model-tiers
  poolCatalog = catalog
    ? catalog.data.filter((model) => model.capability === 'chat' && model.enabled)
    : (tiers.models ?? []).filter((model) => model.enabled !== false).map((model) => ({ ...model, capability: 'chat' }))
  modelTiers = tiers.assigned ?? modelTiers
  const list = document.querySelector('#pool-list')
  list.replaceChildren(...(pools.data.length ? pools.data.map((pool) => {
    const card = document.createElement('article')
    card.className = 'card shadow-sm pool-card'
    const warn = pool.strategy === 'by-complexity' && !complexityEnabled() ? '<small class="d-block text-warning">Режим выбора по сложности выключен в настройках — пул работает по остатку лимита.</small>' : ''
    const via = pool.strategy === 'by-complexity' && pool.classifier ? ` · ${classifierName[pool.classifier] || pool.classifier}` : ''
    const ignored = poolIgnoreSet(pool)
    card.innerHTML = `<div class="card-body d-flex justify-content-between align-items-start gap-3"><div class="min-w-0"><code>pool/${escape(pool.id)}</code><small class="d-block text-body-secondary">${escape(strategyName[pool.strategy] || pool.strategy)}${escape(via)} · ${pluralModels(pool.members.length)}</small>${warn}<ol class="small text-body-secondary mb-0 mt-2 ps-3">${pool.members.map((id) => `<li><span class="model-with-provider">${providerMark(providerOfModel(id))}<code>${escape(id)}</code></span>${ignored.has(id) ? ' · лимит по ошибке модели' : ''}${pool.strategy === 'by-complexity' ? ` ${tierBadge(id)}` : ''}</li>`).join('')}</ol></div><div class="d-flex gap-2 flex-none"><button type="button" class="btn btn-outline-secondary btn-icon" data-edit title="Редактировать" aria-label="Редактировать">${poolIcons.pencil}</button><button type="button" class="btn btn-outline-secondary btn-sm" data-delete>Удалить</button></div></div>`
    card.querySelector('[data-edit]').onclick = () => openPoolDialog(pool)
    card.querySelector('[data-delete]').onclick = async () => {
      await api(`/api/pools/${encodeURIComponent(pool.id)}`, { method: 'DELETE' })
      await loadPools()
    }
    return card
  }) : [Object.assign(document.createElement('p'), { className: 'text-body-secondary border rounded p-3 mb-0', textContent: 'Пока нет сохранённых пулов' })]))
}
document.querySelector('#open-pool').onclick = () => openPoolDialog()
document.querySelector('[data-pool-close]').onclick = () => document.querySelector('#pool-dialog').close()
document.querySelector('#pool-add-toggle').onclick = () => setPoolPicker(document.querySelector('#pool-picker').hidden)
document.querySelector('#pool-strategy').onchange = () => syncPoolStrategy()
document.querySelector('#pool-search').oninput = () => renderPoolMembers()
document.querySelector('#pool-search').onkeydown = (event) => {
  if (event.key === 'Enter') event.preventDefault()
}
document.addEventListener('click', (event) => {
  const picker = document.querySelector('#pool-picker')
  if (!picker || picker.hidden) return
  if (event.target.closest('#pool-picker, #pool-add-toggle')) return
  setPoolPicker(false)
})
document.querySelector('#pool-dialog').addEventListener('close', () => setPoolPicker(false))
document.querySelector('#pool-form').onsubmit = async (event) => {
  event.preventDefault()
  const status = document.querySelector('#pool-status')
  const form = new FormData(event.currentTarget)
  if (poolMembers.length < 2) {
    status.textContent = 'В пуле нужны хотя бы две модели'
    return
  }
  try {
    const saved = await api('/api/pools', {
      method: 'POST',
      body: JSON.stringify({
        id: form.get('id'),
        strategy: form.get('strategy'),
        ignoreLimits: poolMembers.filter((id) => poolIgnoreLimits.has(id)),
        ...(form.get('strategy') === 'by-complexity' ? { classifier: form.get('classifier') } : {}),
        members: poolMembers,
      }),
    })
    if (poolEditingId && poolEditingId !== saved.id) await api(`/api/pools/${encodeURIComponent(poolEditingId)}`, { method: 'DELETE' })
    status.textContent = ''
    document.querySelector('#pool-dialog').close()
    await loadPools()
  } catch (error) {
    status.textContent = error.message
  }
}
document.querySelector('#save-full').onchange = async (event) => {
  const enabled = event.currentTarget.checked
  try {
    await api('/api/settings', { method: 'POST', body: JSON.stringify({ saveFullRequest: enabled }) })
    if (!enabled) document.querySelector('#open-full').disabled = true
  } catch (error) {
    event.currentTarget.checked = !enabled
    document.querySelector('#port-status').textContent = error.message
  }
}
let updateInstalling = false

function formatCheckedAt(value) {
  if (!value) return ''
  return new Date(value).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })
}

function formatPublishedAt(value) {
  if (!value) return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('ru-RU')
}

function renderUpdate(update) {
  if (update.platform) updatePlatformId = update.platform
  const banner = document.querySelector('#update-banner')
  const info = document.querySelector('#update-info')
  const checkNow = document.querySelector('#update-check-now')
  const toggle = document.querySelector('#update-check')
  const homeCheck = document.querySelector('#home-update-check')
  const checkedAt = update.checkedAt ? formatCheckedAt(update.checkedAt) : 'ещё не проверялась'
  const publishedAt = formatPublishedAt(update.publishedAt)
  const availability = update.error && update.state === 'error'
    ? `Ошибка проверки: ${update.error}.`
    : update.available
      ? `Доступна v${update.latest} (установлена v${update.current}).`
      : update.latest
        ? `Установлена последняя версия v${update.current}.`
        : `Установлена v${update.current}.`
  const summary = `${availability} Последняя проверка: ${checkedAt}.${publishedAt ? ` Дата публикации последнего релиза: ${publishedAt}.` : ''}`
  info.textContent = summary
  const checking = update.state === 'checking' || updateInstalling
  for (const button of [checkNow, homeCheck]) button.disabled = checking
  if (!update.supported) {
    banner.hidden = true
    toggle.disabled = true
    return
  }
  toggle.disabled = false
  if (!updateInstalling) {
    banner.hidden = !update.available
    document.querySelector('#update-version').textContent = update.latest ? `v${update.latest}` : ''
    const notes = document.querySelector('#update-notes')
    notes.href = update.url || '#'
    notes.title = update.notes || ''
  }
}

let updatePlatformId = 'win'

function updateRestartHint(platform = updatePlatformId) {
  if (platform === 'linux') return 'Сервер не вернулся. Запустите ./start.sh или systemctl start sub-to-api и проверьте settings/update.log.'
  return 'Сервер не вернулся. Запустите start.bat и проверьте settings/update.log.'
}

function paintUpdateStatus(nodes, text, kind = 'info') {
  const color = kind === 'error' ? 'text-danger' : kind === 'ok' ? 'text-success' : 'text-body-secondary'
  for (const node of nodes) {
    if (!node) continue
    node.textContent = text
    node.className = node.id === 'update-status' ? `small mt-1 ${color}` : `small mb-0 ${color}`
  }
}

async function loadUpdate() {
  renderUpdate(await api('/api/update'))
}

async function waitForRestart(expected, statuses = [document.querySelector('#update-status')]) {
  const deadline = Date.now() + 120_000
  await new Promise((resolve) => setTimeout(resolve, 2000))
  while (Date.now() < deadline) {
    try {
      const update = await fetch('/api/update', { headers: sessionStorage.getItem('settingsKey') ? { 'x-settings-key': sessionStorage.getItem('settingsKey') } : {} }).then((response) => response.json())
      if (update.platform) updatePlatformId = update.platform
      if (update.current === expected) {
        paintUpdateStatus(statuses, 'Готово, перезагружаю…', 'ok')
        location.reload()
        return
      }
      if (update.current) {
        paintUpdateStatus(statuses, 'Обновление не применилось, см. settings/update.log', 'error')
        updateInstalling = false
        document.querySelectorAll('#update-install, #ud-install').forEach((node) => { node.disabled = false })
        return
      }
    } catch { /* сервер ещё перезапускается */ }
    await new Promise((resolve) => setTimeout(resolve, 1500))
  }
  paintUpdateStatus(statuses, updateRestartHint(), 'error')
  updateInstalling = false
  document.querySelectorAll('#update-install, #ud-install').forEach((node) => { node.disabled = false })
}

async function installUpdate(button, version, ...statuses) {
  if (!confirm(`Установить ${version}? Программа перезапустится, текущие запросы прервутся.`)) return
  document.querySelectorAll('#update-install, #ud-install').forEach((node) => { node.disabled = true })
  updateInstalling = true
  paintUpdateStatus(statuses, 'Скачиваю…')
  try {
    const result = await api('/api/update/install', { method: 'POST', body: '{}' })
    paintUpdateStatus(statuses, 'Перезапуск…')
    await waitForRestart(result.version, statuses)
  } catch (error) {
    updateInstalling = false
    document.querySelectorAll('#update-install, #ud-install').forEach((node) => { node.disabled = false })
    paintUpdateStatus(statuses, error.message, 'error')
  }
}
document.querySelector('#update-install').onclick = (event) => installUpdate(event.currentTarget, document.querySelector('#update-version').textContent, document.querySelector('#update-status'))

function renderUpdateDialog(update, note) {
  const dialog = document.querySelector('#update-dialog')
  const status = dialog.querySelector('#ud-status')
  dialog.querySelector('#ud-current').textContent = update.current ? `v${update.current}` : '—'
  dialog.querySelector('#ud-latest').textContent = update.latest ? `v${update.latest}` : '—'
  dialog.querySelector('#ud-checked').textContent = update.checkedAt ? formatCheckedAt(update.checkedAt) : 'ещё не проверялось'
  const link = dialog.querySelector('#ud-link')
  link.hidden = !update.url
  link.href = update.url || '#'
  const notes = dialog.querySelector('#ud-notes')
  notes.hidden = !(update.available && update.notes)
  notes.textContent = update.notes || ''
  const install = dialog.querySelector('#ud-install')
  install.hidden = !(update.supported && update.available)
  install.disabled = updateInstalling
  dialog.querySelector('#ud-check').disabled = update.state === 'checking' || updateInstalling
  if (note) paintUpdateStatus([status], note)
  else if (!update.supported) paintUpdateStatus([status], 'Автообновление работает в портативной сборке. При запуске из исходников обновляйте папку через git.')
  else if (update.state === 'error' && update.error) paintUpdateStatus([status], `Ошибка: ${update.error}`, 'error')
  else if (update.available) paintUpdateStatus([status], `Доступна новая версия v${update.latest}.`, 'ok')
  else if (update.latest) paintUpdateStatus([status], 'Установлена последняя версия.')
  else paintUpdateStatus([status], '')
}

async function checkUpdateInDialog() {
  const dialog = document.querySelector('#update-dialog')
  const check = dialog.querySelector('#ud-check')
  check.disabled = true
  paintUpdateStatus([dialog.querySelector('#ud-status')], 'Проверяю…')
  try {
    const update = await api('/api/update/check', { method: 'POST', body: '{}' })
    renderUpdate(update)
    renderUpdateDialog(update)
  } catch (error) {
    paintUpdateStatus([dialog.querySelector('#ud-status')], error.message, 'error')
  } finally {
    check.disabled = updateInstalling
  }
}

document.querySelector('#app-version').onclick = async () => {
  const dialog = document.querySelector('#update-dialog')
  if (!dialog.open) dialog.showModal()
  if (updateInstalling) return
  try {
    const update = await api('/api/update')
    renderUpdateDialog(update)
    if (update.supported) await checkUpdateInDialog()
  } catch (error) {
    dialog.querySelector('#ud-status').textContent = error.message
  }
}
document.querySelector('#ud-check').onclick = () => checkUpdateInDialog()
document.querySelector('#ud-install').onclick = (event) => installUpdate(event.currentTarget, document.querySelector('#ud-latest').textContent, document.querySelector('#ud-status'), document.querySelector('#update-status'))
async function forceUpdateCheck() {
  const buttons = ['#update-check-now', '#home-update-check'].map((selector) => document.querySelector(selector))
  document.querySelector('#update-info').textContent = 'Проверяю обновления…'
  buttons.forEach((button) => { button.disabled = true })
  try {
    renderUpdate(await api('/api/update/check', { method: 'POST', body: '{}' }))
  } catch (error) {
    document.querySelector('#update-info').textContent = `Ошибка проверки: ${error.message}`
  } finally {
    buttons.forEach((button) => { button.disabled = updateInstalling })
  }
}

async function loadCodexVersions(refresh = false) {
  const select = document.querySelector('#codex-version')
  const status = document.querySelector('#codex-version-status')
  const payload = await api(`/api/codex/versions${refresh ? '?refresh=1' : ''}`)
  const versions = Array.isArray(payload.versions) ? payload.versions : []
  const selected = payload.selected || 'auto'
  select.replaceChildren(new Option('Последняя с GitHub', 'auto'), ...versions.map((version) => new Option(version, version)))
  if (selected !== 'auto' && ![...select.options].some((option) => option.value === selected)) select.add(new Option(`${selected} (сохранённая)`, selected))
  select.value = [...select.options].some((option) => option.value === selected) ? selected : 'auto'
  status.textContent = payload.effective ? `Сейчас используется ${payload.effective}${selected === 'auto' ? ', последняя известная' : ''}.` : 'Список версий ещё не получен.'
}

document.querySelector('#codex-version').onchange = async (event) => {
  const status = document.querySelector('#codex-version-status')
  event.currentTarget.disabled = true
  try {
    const payload = await api('/api/codex/version', { method: 'POST', body: JSON.stringify({ version: event.currentTarget.value }) })
    status.textContent = `Сохранено. Сейчас используется ${payload.effective}.`
    if (document.querySelector('#tab-models').classList.contains('active')) loadCatalog(true)
  } catch (error) {
    status.textContent = error.message
  } finally { event.currentTarget.disabled = false }
}
document.querySelector('#codex-version-refresh').onclick = async (event) => {
  event.currentTarget.disabled = true
  try { await loadCodexVersions(true) } catch (error) { document.querySelector('#codex-version-status').textContent = error.message }
  finally { event.currentTarget.disabled = false }
}
document.querySelector('#backup-export').onclick = async (event) => {
  const status = document.querySelector('#backup-status')
  const button = event.currentTarget
  button.disabled = true
  status.textContent = 'Готовлю файл…'
  status.className = 'small mb-0 text-body-secondary'
  try {
    const payload = await api('/api/backup')
    const backup = payload.backup
    const filename = payload.filename || 'sub-to-api-backup.json'
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    link.click()
    URL.revokeObjectURL(url)
    const accounts = Object.keys(backup.accounts || {}).length
    const pools = Array.isArray(backup.pools) ? backup.pools.length : 0
    status.textContent = `Сохранено: ${filename}. Учёток провайдеров: ${accounts}, пулов: ${pools}.`
    status.className = 'small mb-0 text-success'
  } catch (error) {
    status.textContent = error.message
    status.className = 'small mb-0 error'
  } finally {
    button.disabled = false
  }
}

document.querySelector('#backup-import').onclick = () => {
  document.querySelector('#backup-file').value = ''
  document.querySelector('#backup-file').click()
}

document.querySelector('#backup-file').onchange = async (event) => {
  const status = document.querySelector('#backup-status')
  const input = event.currentTarget
  const file = input.files?.[0]
  if (!file) return
  const keepListen = document.querySelector('#backup-keep-port').checked
  if (!confirm(`Импортировать «${file.name}»?\n\nНастройки, ключи, учётки и пулы на этом сервере будут заменены данными из файла.${keepListen ? '\nПорт текущего сервера сохранится.' : '\nПорт тоже возьмётся из файла.'}\nЖурнал и статистика не изменятся.`)) {
    input.value = ''
    return
  }
  status.textContent = 'Импортирую…'
  status.className = 'small mb-0 text-body-secondary'
  document.querySelector('#backup-export').disabled = true
  document.querySelector('#backup-import').disabled = true
  try {
    const text = await file.text()
    let backup
    try { backup = JSON.parse(text) } catch { throw new Error('Файл не похож на JSON') }
    const result = await api('/api/backup/import', {
      method: 'POST',
      body: JSON.stringify({ backup, keepListen }),
    })
    const summary = result.summary || {}
    status.textContent = `Импорт выполнен. Пулов: ${summary.pools ?? 0}, своих API: ${summary.customProviders ?? 0}, провайдеров с учётками: ${(summary.accountProviders || []).length}.`
    status.className = 'small mb-0 text-success'
    await load({ refreshUsage: true })
  } catch (error) {
    status.textContent = error.message
    status.className = 'small mb-0 error'
  } finally {
    input.value = ''
    document.querySelector('#backup-export').disabled = false
    document.querySelector('#backup-import').disabled = false
  }
}

document.querySelector('#update-check-now').onclick = forceUpdateCheck
document.querySelector('#home-update-check').onclick = forceUpdateCheck
document.querySelector('#update-check').onchange = async (event) => {
  const enabled = event.currentTarget.checked
  try {
    await api('/api/settings', { method: 'POST', body: JSON.stringify({ updateCheck: enabled }) })
  } catch (error) {
    event.currentTarget.checked = !enabled
    document.querySelector('#update-info').textContent = error.message
  }
}
document.querySelector('#open-full').onclick = async () => {
  const full = await api('/api/requests/last')
  document.querySelector('#full-request').textContent = full.request || 'Пусто'
  document.querySelector('#full-response').textContent = full.response || 'Пусто'
  document.querySelector('#full-log').showModal()
}
function renderProxy(overview) {
  const proxy = overview.settings.proxy ?? {}
  document.querySelector('#proxy-enabled').checked = Boolean(proxy.enabled)
  document.querySelector('#proxy-url').value = proxy.url || ''
  const per = overview.settings.providerProxies ?? {}
  const rows = overview.providerIds ?? overview.providers.map((provider) => ({ id: provider.id, label: provider.label }))
  const box = document.querySelector('#provider-proxies')
  box.replaceChildren(...rows.map((provider) => {
    const row = document.createElement('div')
    row.className = 'row g-2 align-items-center'
    row.dataset.provider = provider.id
    const value = per[provider.id] || ''
    const mode = value === 'direct' ? 'direct' : value ? 'custom' : ''
    row.innerHTML = `
      <div class="col-md-3"><span class="small model-with-provider">${providerMark(provider.id, provider.label)}<span>${escape(provider.label)}</span></span></div>
      <div class="col-md-3">
        <select class="form-select form-select-sm" data-mode>
          <option value="">Глобальный</option>
          <option value="direct">Без прокси</option>
          <option value="custom">Свой URL</option>
        </select>
      </div>
      <div class="col-md-6"><input class="form-control form-control-sm" data-url placeholder="socks5://host:1080" spellcheck="false" autocomplete="off"></div>`
    row.querySelector('[data-mode]').value = mode
    row.querySelector('[data-url]').value = mode === 'custom' ? value : ''
    row.querySelector('[data-mode]').onchange = () => { row.querySelector('[data-url]').disabled = row.querySelector('[data-mode]').value !== 'custom' }
    row.querySelector('[data-url]').disabled = mode !== 'custom'
    return row
  }))
}

function collectProviderProxies() {
  const result = {}
  for (const row of document.querySelectorAll('#provider-proxies [data-provider]')) {
    const mode = row.querySelector('[data-mode]').value
    const url = row.querySelector('[data-url]').value.trim()
    if (mode === 'direct') result[row.dataset.provider] = 'direct'
    else if (mode === 'custom' && url) result[row.dataset.provider] = url
    else result[row.dataset.provider] = ''
  }
  return result
}

async function saveProxy(status) {
  status.textContent = 'Сохраняю…'
  const saved = await api('/api/settings', {
    method: 'POST',
    body: JSON.stringify({
      proxy: { enabled: document.querySelector('#proxy-enabled').checked, url: document.querySelector('#proxy-url').value.trim() },
      providerProxies: collectProviderProxies(),
    }),
  })
  status.textContent = saved.proxy?.enabled ? `Прокси включён: ${saved.proxy.url}` : 'Прокси выключен'
  return saved
}

document.querySelector('#proxy-save').onclick = async () => {
  const status = document.querySelector('#proxy-status')
  try { await saveProxy(status) } catch (error) { status.textContent = error.message }
}
document.querySelector('#proxy-test').onclick = async () => {
  const status = document.querySelector('#proxy-status')
  status.textContent = 'Проверяю…'
  try {
    const result = await api('/api/proxy/test', { method: 'POST', body: JSON.stringify({ url: document.querySelector('#proxy-url').value.trim() }) })
    status.textContent = result.ok ? `Работает, внешний IP ${result.ip} (${result.ms} мс)` : `Не работает: ${result.error}`
  } catch (error) { status.textContent = error.message }
}

function renderCustomProviders(list) {
  customProviderList = list
}

let customOriginalId = ''
let customUsageMode = ''

function openCustomForm(provider) {
  document.querySelector('#custom-dialog').showModal()
  customOriginalId = provider?.id || ''
  customUsageMode = provider?.usageMode || ''
  document.querySelector('#custom-label').value = provider?.label || ''
  document.querySelector('#custom-id').value = provider?.id || ''
  document.querySelector('#custom-protocol').value = provider?.protocol || 'openai'
  document.querySelector('#custom-base').value = provider?.baseUrl || ''
  document.querySelector('#custom-management-key').value = ''
  document.querySelector('#custom-management-key').placeholder = provider?.hasManagementKey ? 'Ключ сохранён. Пусто — не менять' : ''
  document.querySelector('#custom-clear-management').checked = false
  document.querySelector('#custom-clear-management-wrap').hidden = !provider?.hasManagementKey
  document.querySelector('#custom-key').value = ''
  document.querySelector('#custom-key').placeholder = provider?.hasKey ? `Сохранён: ${provider.apiKey}. Пусто — не менять` : ''
  document.querySelector('#custom-models').value = (provider?.models ?? []).join('\n')
  document.querySelector('#custom-headers').value = provider?.headers && Object.keys(provider.headers).length ? JSON.stringify(provider.headers, null, 2) : ''
  document.querySelector('#custom-cache').checked = provider?.promptCache !== false
  document.querySelector('#custom-status').textContent = ''
  document.querySelector('#custom-label').focus()
}

function customPayload() {
  return {
    originalId: customOriginalId,
    label: document.querySelector('#custom-label').value.trim(),
    id: document.querySelector('#custom-id').value.trim(),
    protocol: document.querySelector('#custom-protocol').value,
    baseUrl: document.querySelector('#custom-base').value.trim(),
    apiKey: document.querySelector('#custom-key').value.trim(),
    managementKey: document.querySelector('#custom-management-key').value.trim(),
    clearManagementKey: document.querySelector('#custom-clear-management').checked,
    models: document.querySelector('#custom-models').value,
    headers: document.querySelector('#custom-headers').value.trim(),
    usageMode: customUsageMode,
    promptCache: document.querySelector('#custom-cache').checked,
  }
}

document.querySelector('#custom-cancel').onclick = () => document.querySelector('#custom-dialog').close()
document.querySelector('#custom-save').onclick = async () => {
  const status = document.querySelector('#custom-status')
  status.textContent = 'Сохраняю…'
  try {
    await api('/api/custom-providers', { method: 'POST', body: JSON.stringify(customPayload()) })
    document.querySelector('#custom-dialog').close()
    await load()
  } catch (error) { status.textContent = error.message }
}
document.querySelector('#custom-test').onclick = async () => {
  const status = document.querySelector('#custom-status')
  status.textContent = 'Проверяю /models…'
  try {
    const result = await api('/api/custom-providers/test', { method: 'POST', body: JSON.stringify(customPayload()) })
    customUsageMode = result.usageMode || ''
    const window = result.usage?.windows?.[0]
    const limits = customUsageMode
      ? ` Лимиты: ${result.usageLabel || customUsageMode}${window ? `, ${usageAmount(window)}` : ''}.`
      : ' Схема лимитов не найдена.'
    status.textContent = result.ok
      ? `Доступно моделей: ${result.count}${result.models?.length ? ` (${result.models.slice(0, 8).join(', ')})` : ''} за ${result.ms} мс.${limits}`
      : `Модели не отвечают: ${result.error}.${limits}`
  } catch (error) { status.textContent = error.message }
}

document.querySelector('#settings-form').onsubmit = async (event) => {
  event.preventDefault()
  const status = document.querySelector('#port-status')
  status.textContent = 'Сохраняю…'
  try {
    const form = new FormData(event.currentTarget)
    const saved = await api('/api/settings', {
      method: 'POST',
      body: JSON.stringify({
        exposure: form.get('exposure'),
        apiKeyScope: form.get('apiKeyScope'),
        apiKeys: collectApiKeys(),
        settingsExposure: form.get('settingsExposure'),
        settingsKeyScope: form.get('settingsKeyScope'),
        settingsKey: form.get('settingsKey'),
      }),
    })
    status.textContent = 'Сохранено'
    const target = saved.port ? pageUrlForPort(saved.port) : ''
    if (target && target !== pageUrlForPort(currentPagePort())) setTimeout(() => { location.href = target }, 400)
    else await load()
  } catch (error) {
    status.textContent = error.message
  }
}

let statsPayload = null
let statsRequestId = 0

async function loadStats({ refresh = false } = {}) {
  const select = document.querySelector('#stats-key')
  const chosen = pendingStatsKey == null ? select.value : pendingStatsKey
  pendingStatsKey = null
  const params = new URLSearchParams()
  if (chosen && chosen !== '*') params.set('key', chosen === '-' ? '' : chosen)
  if (refresh) params.set('refresh', '1')
  const query = params.size ? `?${params}` : ''
  const requestId = ++statsRequestId
  const button = document.querySelector('#stats-refresh')
  const status = document.querySelector('#stats-updated')
  button.disabled = true
  status.textContent = refresh ? 'Обновляю статистику…' : 'Загружаю статистику…'
  try {
    const stats = await api(`/api/stats${query}`)
    if (requestId !== statsRequestId) return
    const options = ['<option value="*">Общий</option>']
    if (stats.anonymous) options.push('<option value="-">Без ключа</option>')
    for (const key of stats.keys ?? []) options.push(`<option value="${escape(key)}">${escape(key)}</option>`)
    select.innerHTML = options.join('')
    const wanted = !chosen || chosen === '*' ? '*' : chosen === '-' ? '-' : chosen
    const next = [...select.options].some((option) => option.value === wanted) ? wanted : '*'
    select.value = next
    if (next !== wanted) {
      pendingStatsKey = next
      return loadStats({ refresh })
    }
    renderStats(stats, next)
    statsPayload = stats
    const updatedAt = new Date(stats.updatedAt || Date.now())
    status.textContent = `Последнее обновление: ${updatedAt.toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}`
  } catch (error) {
    if (requestId !== statsRequestId) return
    statsPayload = null
    document.querySelector('#stats-charts').replaceChildren()
    document.querySelector('#stats-table').replaceChildren()
    status.textContent = `Не удалось загрузить статистику: ${error.message}`
  } finally {
    if (requestId === statsRequestId) button.disabled = false
  }
}

function renderStats(stats, key = document.querySelector('#stats-key').value) {
  const charts = document.querySelector('#stats-charts')
  const table = document.querySelector('#stats-table')
  const mode = cacheMode()
  const keys = key === '*' || !key ? statsKeysTable(stats.byKey ?? [], mode) : ''
  if (!stats.models?.length) {
    charts.replaceChildren()
    table.innerHTML = `${keys}<p class="text-body-secondary mb-0">${keys ? 'У этого ключа пока нет запросов к моделям.' : 'Пока нет запросов. Цифры появятся после первых вызовов.'}</p>`
    return
  }
  charts.innerHTML = statsCharts(stats.models, mode)
  table.innerHTML = `${keys}${statsTable(stats.models, mode)}`
}

function cacheMode() {
  const mode = document.querySelector('#stats-cache').value
  return mode === 'hide' || mode === 'include' ? mode : 'split'
}

function freshInput(model) {
  return Math.max(0, (model.input || 0) - (model.cacheRead || 0) - (model.cacheWrite || 0))
}

function viewTotal(model, mode) {
  if (mode === 'hide') return freshInput(model) + (model.output || 0)
  return (model.input || 0) + (model.output || 0)
}

function statsKeysTable(rows, mode) {
  if (!rows.length) return ''
  const body = rows.map((row) => {
    const name = row.key ? row.key : 'Без ключа'
    const input = mode === 'include' ? row.input : freshInput(row)
    return `<tr data-stats-key="${escape(row.key || '-')}"><td>${escape(name)}</td><td class="text-end">${formatTokens(row.requests)}</td><td class="text-end">${formatTokens(input)}</td><td class="text-end">${formatTokens(row.output)}</td><td class="text-end">${formatTokens(viewTotal(row, mode))}</td></tr>`
  }).join('')
  return `<div class="table-responsive card shadow-sm mb-3"><table class="table align-middle mb-0"><thead><tr><th>Ключ</th><th class="text-end">Запросы</th><th class="text-end">Вход</th><th class="text-end">Выход</th><th class="text-end">Всего</th></tr></thead><tbody>${body}</tbody></table></div>`
}

function statsTable(models, mode) {
  const metered = models.some((model) => model.actualCost > 0)
  const cacheHead = mode === 'split' ? '<th class="text-end">Кеш</th>' : ''
  const moneyHead = metered ? '<th class="text-end">Списали</th><th class="text-end">Оценка</th><th class="text-end">Коэфф.</th>' : ''
  const rows = models.map((model) => {
    const input = mode === 'include' ? model.input : freshInput(model)
    const cacheCell = mode === 'split' ? `<td class="text-end">${cacheCellText(model)}</td>` : ''
    return `<tr><td><span class="model-with-provider">${providerMark(model.provider)}<code>${escape(model.model)}</code></span></td><td class="text-end">${formatTokens(input)}</td>${cacheCell}<td class="text-end">${formatTokens(model.output)}</td><td class="text-end">${formatTokens(viewTotal(model, mode))}</td>${metered ? moneyCells(model) : ''}<td>${limitCell(model.windows)}</td></tr>`
  }).join('')
  return `<div class="table-responsive card shadow-sm"><table class="table align-middle mb-0"><thead><tr><th>Модель</th><th class="text-end">Вход</th>${cacheHead}<th class="text-end">Выход</th><th class="text-end">Всего</th>${moneyHead}<th>Лимит</th></tr></thead><tbody>${rows}</tbody></table></div>`
}

function moneyCells(model) {
  const actual = model.actualCost > 0 ? `${moneyFormat(model.actualCost, model.actualCurrency)}${model.actualCurrency === 'USD' ? '' : ` ${model.actualCurrency}`}` : '—'
  const estimated = model.estimatedCost > 0 ? `≈ ${moneyFormat(model.estimatedCost, 'USD')}` : '—'
  const coefficient = model.coefficient ? `×${model.coefficient}` : '—'
  return `<td class="text-end">${actual}</td><td class="text-end">${estimated}</td><td class="text-end">${coefficient}</td>`
}

function moneyFormat(value, currency = 'USD') {
  const digits = value > 0 && value < 0.1 ? 4 : 2
  const number = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: digits }).format(value)
  return currency === 'USD' ? `$${number}` : currency === 'RUB' ? `${number} ₽` : number
}

function cacheCellText(model) {
  const read = model.cacheRead || 0
  const write = model.cacheWrite || 0
  if (!read && !write) return '0'
  return write ? `${formatTokens(read)} · зап. ${formatTokens(write)}` : formatTokens(read)
}

document.querySelector('#stats-refresh').onclick = () => loadStats({ refresh: true })
document.querySelector('#stats-key').onchange = () => loadStats()
document.querySelector('#stats-table').onclick = (event) => {
  const row = event.target.closest('[data-stats-key]')
  if (!row) return
  document.querySelector('#stats-key').value = row.dataset.statsKey
  loadStats()
}
document.querySelector('#stats-cache').onchange = () => {
  localStorage.setItem('stats-cache', document.querySelector('#stats-cache').value)
  if (statsPayload) renderStats(statsPayload)
}
const savedCacheMode = localStorage.getItem('stats-cache')
if (savedCacheMode) document.querySelector('#stats-cache').value = savedCacheMode

const chartColors = ['#0d6efd', '#198754', '#fd7e14', '#6f42c1', '#d63384', '#20c997', '#ffc107', '#dc3545']

function statsCharts(models, mode) {
  return `${chartCard('Доля токенов', shareChart(models, mode), 'col-12')}${chartCard('Вход и выход', barChart(models, mode), 'col-12')}${limitChart(models)}`
}

function chartCard(title, body, width) {
  return `<div class="${width}"><article class="card shadow-sm"><div class="card-body"><h2 class="h6">${title}</h2>${body}</div></article></div>`
}

function chartSlices(models, mode) {
  const ranked = models.map((model) => ({ ...model, total: viewTotal(model, mode) })).sort((left, right) => right.total - left.total)
  const head = ranked.slice(0, 7)
  const rest = ranked.slice(7).reduce((sum, model) => sum + model.total, 0)
  const slices = head.map((model, index) => ({ label: model.model, provider: model.provider, total: model.total, color: chartColors[index % chartColors.length] }))
  if (rest) slices.push({ label: 'Остальные', total: rest, color: '#6c757d' })
  return slices.filter((slice) => slice.total > 0)
}

function shareChart(models, mode) {
  const slices = chartSlices(models, mode)
  const total = slices.reduce((sum, slice) => sum + slice.total, 0)
  if (!total) return `<p class="text-body-secondary mb-0">${mode === 'hide' ? 'Без кеша токенов пока нет.' : 'Токенов пока нет.'}</p>`
  const bar = slices.map((slice) => `<span style="width:${(slice.total / total) * 100}%;background:${slice.color}" title="${escape(slice.label)}: ${formatTokens(slice.total)}"></span>`).join('')
  const legend = slices.map((slice) => `<span class="small model-with-provider"><i class="stats-swatch" style="background:${slice.color}"></i>${slice.provider ? providerMark(slice.provider) : ''}<span>${escape(slice.label)} · ${Math.round((slice.total / total) * 100)}%</span></span>`).join('')
  const composition = mode === 'split' ? compositionChart(models) : ''
  return `<div class="stats-share" role="img" aria-label="Доля токенов по моделям">${bar}</div><div class="stats-legend mt-2">${legend}</div>${composition}`
}

function compositionChart(models) {
  const parts = [
    { label: 'Новый вход', total: models.reduce((sum, model) => sum + freshInput(model), 0), color: '#0d6efd' },
    { label: 'Кеш', total: models.reduce((sum, model) => sum + (model.cacheRead || 0), 0), color: '#20c997' },
    { label: 'Запись кеша', total: models.reduce((sum, model) => sum + (model.cacheWrite || 0), 0), color: '#6f42c1' },
    { label: 'Выход', total: models.reduce((sum, model) => sum + (model.output || 0), 0), color: '#fd7e14' },
  ].filter((part) => part.total > 0)
  const cached = parts.some((part) => part.label === 'Кеш' || part.label === 'Запись кеша')
  if (!cached) return '<p class="text-body-secondary small mb-0 mt-3">Кеша в накопленной статистике пока нет. Он появится в новых запросах.</p>'
  const total = parts.reduce((sum, part) => sum + part.total, 0)
  const bar = parts.map((part) => `<span style="width:${(part.total / total) * 100}%;background:${part.color}" title="${escape(part.label)}: ${formatTokens(part.total)}"></span>`).join('')
  const legend = parts.map((part) => `<span class="small"><i class="stats-swatch" style="background:${part.color}"></i> ${part.label} · ${Math.round((part.total / total) * 100)}%</span>`).join('')
  return `<p class="small text-body-secondary mb-1 mt-3">Состав</p><div class="stats-share" role="img" aria-label="Состав токенов">${bar}</div><div class="stats-legend mt-2">${legend}</div>`
}

function barChart(models, mode) {
  const rows = [...models].sort((left, right) => viewTotal(right, mode) - viewTotal(left, mode)).slice(0, 8)
  const max = Math.max(...rows.map((model) => Math.max(mode === 'hide' ? freshInput(model) : model.input, model.output)), 1)
  const segment = (value, color, title) => value > 0
    ? `<span style="width:${(value / max) * 100}%;background:${color}" title="${title} ${formatTokens(value)}"></span>`
    : ''
  const marks = rows.map((model) => {
    const input = inputParts(model, mode).map((part) => segment(part.value, part.color, part.title)).join('')
    const total = mode === 'hide' ? freshInput(model) : model.input
    return `<div class="stats-io-row"><span class="small text-truncate model-with-provider" title="${escape(model.model)}">${providerMark(model.provider)}<span>${escape(shortModel(model.model))}</span></span><div class="vstack gap-1"><div class="stats-io-bar">${input}</div><div class="stats-io-bar">${segment(model.output, '#fd7e14', 'Выход')}</div></div><span class="small text-body-secondary text-end">${formatTokens(total)} / ${formatTokens(model.output)}</span></div>`
  }).join('')
  return `<div class="vstack gap-2" role="img" aria-label="Вход и выход токенов">${marks}</div><div class="stats-legend mt-2">${barLegend(mode, rows)}</div>`
}

function inputParts(model, mode) {
  if (mode === 'hide') return [{ value: freshInput(model), color: '#0d6efd', title: 'Вход без кеша' }]
  if (mode !== 'split') return [{ value: model.input, color: '#0d6efd', title: 'Вход' }]
  return [
    { value: freshInput(model), color: '#0d6efd', title: 'Новый вход' },
    { value: model.cacheRead || 0, color: '#20c997', title: 'Кеш' },
    { value: model.cacheWrite || 0, color: '#6f42c1', title: 'Запись кеша' },
  ]
}

function barLegend(mode, rows) {
  const items = [`<span class="small"><i class="stats-swatch" style="background:#0d6efd"></i> ${mode === 'hide' ? 'Вход без кеша' : mode === 'split' ? 'Новый вход' : 'Вход'}</span>`]
  if (mode === 'split') {
    items.push('<span class="small"><i class="stats-swatch" style="background:#20c997"></i> Кеш</span>')
    if (rows.some((model) => model.cacheWrite)) items.push('<span class="small"><i class="stats-swatch" style="background:#6f42c1"></i> Запись кеша</span>')
  }
  items.push('<span class="small"><i class="stats-swatch" style="background:#fd7e14"></i> Выход</span>')
  return items.join('')
}

function limitChart(models) {
  // Доля лимита считается по каждому фактическому провайдеру, а не отдельной строкой на модель.
  // Вклад моделей уже рассчитан сервером относительно общего трафика провайдера, поэтому его можно сложить.
  const grouped = new Map()
  for (const model of models) {
    const provider = model.provider || String(model.model).split('/', 1)[0] || 'Другие'
    for (const window of model.windows ?? []) {
      if (!Number.isFinite(window.percent)) continue
      const name = window.kind === 'session' ? '5 ч' : window.kind === 'weekly' ? 'неделя' : 'окно'
      const key = `${provider}\0${name}`
      const row = grouped.get(key) ?? { provider, name, percent: 0 }
      row.percent += window.percent
      grouped.set(key, row)
    }
  }
  const rows = [...grouped.values()].sort((left, right) => left.provider.localeCompare(right.provider) || left.name.localeCompare(right.name))
  if (!rows.length) return ''
  const bars = rows.map((row) => {
    const percent = Math.round(row.percent * 10) / 10
    return `<div><div class="d-flex justify-content-between gap-2 small mb-1"><span class="model-with-provider">${providerMark(row.provider)}<span>${escape(row.provider)} · ${row.name}</span></span><strong>≈ ${String(percent).replace('.', ',')}%</strong></div><div class="progress" style="height:8px"><div class="progress-bar ${usageBar(percent)}" style="width:${Math.min(100, percent)}%"></div></div></div>`
  }).join('')
  return `<div class="col-12"><article class="card shadow-sm"><div class="card-body vstack gap-2"><h2 class="h6 mb-1">Доля лимита по провайдерам</h2>${bars}</div></article></div>`
}

function shortModel(model) {
  const name = String(model)
  return name.length > 28 ? `${name.slice(0, 27)}…` : name
}

function formatTokens(value) {
  return new Intl.NumberFormat('ru').format(value || 0)
}

function limitCell(windows) {
  if (!windows?.length) return 'нет квоты'
  return windows.map((window) => {
    const name = window.kind === 'session' ? '5 ч' : window.kind === 'weekly' ? 'неделя' : 'окно'
    const scope = window.scope ? ` ${window.scope}` : ''
    if (!Number.isFinite(window.percent)) return `${name}${scope}: нет квоты`
    return `${name}${scope}: ≈ ${String(window.percent).replace('.', ',')}%`
  }).join(' · ')
}

function rememberSettingsQuery() {
  const params = new URLSearchParams(location.search)
  const key = params.get('settings')
  if (!key) return
  sessionStorage.setItem('settingsKey', key)
  params.delete('settings')
  const query = params.toString()
  history.replaceState(null, '', `${location.pathname}${query ? `?${query}` : ''}${location.hash}`)
}

function currentPagePort() {
  if (location.port) return Number(location.port)
  return location.protocol === 'https:' ? 443 : 80
}

/** Та же страница (хост/IP, протокол, вкладка), но на другом порту. */
function pageUrlForPort(port) {
  const url = new URL('/', location.href)
  url.port = String(port)
  url.hash = location.hash
  return url.toString()
}

function settingsPageLink(origin, key) {
  const url = new URL('/', origin)
  if (key) url.searchParams.set('settings', key)
  return url.toString()
}

function setLink(selector, href) {
  const link = document.querySelector(selector)
  link.href = href
  link.textContent = href
}

const PROMPT_STEPS = `Порядок работы:
1. GET {BASE}/v1/model-tiers с заголовком Authorization: Bearer {API_KEY}. В ответе поле instructions — правила расстановки, models[] — модели с полями id, name, provider, tier, tierSet, contextWindow, efforts, supportsTools, supportsImages, price.
2. Реши уровень каждой чат-модели по правилам из instructions.
3. Выбери модель для LLM-классификатора сложности: самую быструю и дешёвую light-модель с поддержкой длинного контекста.
4. Сохрани всё одним запросом: POST {BASE}/api/model-tiers, заголовки Content-Type: application/json и x-settings-key: {SETTINGS_KEY}, тело {"tiers": {"provider/model": "light|medium|heavy", ...}, "classifierModel": "provider/model"}. Значение null сбрасывает уровень.
5. Покажи таблицу: модель, уровень, короткое обоснование, и отдельно — выбранную модель классификатора. Сверься с ответом POST.`

async function renderTiersPrompt(settings) {
  const box = document.querySelector('#tiers-prompt')
  if (!box) return
  const guide = (await api('/api/model-tiers').catch(() => ({}))).instructions
  const base = docsOrigin(settings).replace(/\/$/, '')
  const real = document.querySelector('#prompt-real-keys')?.checked
  const apiKey = real ? (settings.apiKeys?.[0]?.key || settings.apiKey || '<API_KEY>') : '<API_KEY>'
  const settingsKey = real ? (settings.settingsKey || '<SETTINGS_KEY>') : '<SETTINGS_KEY>'
  const body = guide
    ? guide.replaceAll('{BASE}', base).replaceAll('{API_KEY}', apiKey).replaceAll('{SETTINGS_KEY}', settingsKey)
    : ''
  // в instructions уже есть «Порядок работы»; запасной текст — только если сервер его не вернул
  box.textContent = body || PROMPT_STEPS.replaceAll('{BASE}', base).replaceAll('{API_KEY}', apiKey).replaceAll('{SETTINGS_KEY}', settingsKey)
}

function docsHostMode() {
  const saved = localStorage.getItem('docs-host-mode')
  return ['localhost', 'lan', 'external'].includes(saved) ? saved : 'localhost'
}

function docsListenPort(settings) {
  return Number(settings?.effectivePort || settings?.port || currentPagePort()) || 8787
}

function docsOrigin(settings) {
  const mode = docsHostMode()
  const port = docsListenPort(settings)
  const proto = location.protocol === 'https:' ? 'https' : 'http'
  if (mode === 'localhost') return `${proto}://127.0.0.1:${port}`
  if (mode === 'lan') {
    const ips = settings?.lanAddresses ?? []
    const saved = localStorage.getItem('docs-host-lan') || ''
    const ip = ips.includes(saved) ? saved : ips[0]
    return ip ? `${proto}://${formatHost(ip)}:${port}` : `${proto}://127.0.0.1:${port}`
  }
  const publics = settings?.publicAddresses ?? []
  const custom = (localStorage.getItem('docs-host-external') || '').trim()
  const saved = localStorage.getItem('docs-host-public') || ''
  const host = publics.includes(saved) ? saved : (custom || publics[0] || '')
  return host ? `${proto}://${formatHost(host)}:${port}` : `${proto}://<внешний-адрес>:${port}`
}

function formatHost(host) {
  const value = String(host || '').trim()
  if (!value) return value
  if (value.includes(':') && !value.startsWith('[')) return `[${value}]`
  return value
}

function applyDocsLinks(settings) {
  const origin = docsOrigin(settings)
  const base = `${origin}/v1`
  setLink('#docs-base', base)
  setLink('#link-models', `${base}/models`)
  setLink('#link-chat', `${base}/chat/completions`)
  setLink('#link-images', `${base}/images/generations`)
  setLink('#link-videos', `${base}/videos`)
  setLink('#link-usage', `${origin}/api/usage`)
  setLink('#docs-settings', settingsPageLink(origin, settings.settingsKey))
  document.querySelector('#docs-settings-note').textContent = settings.settingsKey
    ? 'Добавьте к адресу страницы параметр settings и ключ. Ссылка уже собрана под выбранный адрес.'
    : 'Сначала задайте ключ настроек. Затем откройте страницу как адрес/?settings=ключ.'
  document.querySelector('#curl-example').textContent = curlExample(base, settings.apiKeys?.[0]?.key || settings.apiKey)
  const status = document.querySelector('#video-status')
  if (status) status.textContent = `GET ${base}/videos/{id}`
}

function syncDocsHostControls(settings) {
  const modeSelect = document.querySelector('#docs-host-mode')
  const pickWrap = document.querySelector('#docs-host-pick-wrap')
  const pick = document.querySelector('#docs-host-pick')
  const customWrap = document.querySelector('#docs-host-custom-wrap')
  const custom = document.querySelector('#docs-host-custom')
  const note = document.querySelector('#docs-host-note')
  if (!modeSelect) return

  const mode = docsHostMode()
  modeSelect.value = mode
  const lan = settings?.lanAddresses ?? []
  const publics = settings?.publicAddresses ?? []

  pickWrap.hidden = true
  customWrap.hidden = true
  pick.replaceChildren()

  if (mode === 'localhost') {
    note.textContent = 'В примерах будет 127.0.0.1 — удобно при SSH-туннеле или запуске на этом же компьютере.'
    return
  }

  if (mode === 'lan') {
    if (!lan.length) {
      note.textContent = 'Адресов локальной сети на сервере не найдено. Проверьте, что сервер слушает не только localhost.'
      return
    }
    pickWrap.hidden = false
    const saved = localStorage.getItem('docs-host-lan') || ''
    const selected = lan.includes(saved) ? saved : lan[0]
    for (const ip of lan) pick.add(new Option(ip, ip, ip === selected, ip === selected))
    localStorage.setItem('docs-host-lan', selected)
    note.textContent = lan.length > 1 ? 'Выберите IP из локальной сети сервера.' : `Локальный адрес сервера: ${selected}.`
    return
  }

  // external
  customWrap.hidden = false
  custom.value = localStorage.getItem('docs-host-external') || ''
  if (publics.length) {
    pickWrap.hidden = false
    const saved = localStorage.getItem('docs-host-public') || ''
    const selected = publics.includes(saved) ? saved : (custom.value.trim() ? '' : publics[0])
    pick.add(new Option('Из поля справа / вручную', '', !selected, !selected))
    for (const ip of publics) pick.add(new Option(ip, ip, ip === selected, ip === selected))
    if (selected) localStorage.setItem('docs-host-public', selected)
    else localStorage.removeItem('docs-host-public')
    note.textContent = 'Внешний IP с сетевого интерфейса сервера или свой адрес/домен в поле справа.'
    return
  }
  note.textContent = custom.value.trim()
    ? 'Используется указанный внешний адрес.'
    : 'На интерфейсах сервера публичный IP не найден — введите внешний IP или домен вручную.'
}

function refreshDocsFromControls() {
  if (!docsSettingsCache) return
  syncDocsHostControls(docsSettingsCache)
  applyDocsLinks(docsSettingsCache)
  renderTiersPrompt(docsSettingsCache).catch(() => undefined)
}

document.querySelector('#docs-host-mode')?.addEventListener('change', (event) => {
  localStorage.setItem('docs-host-mode', event.currentTarget.value)
  refreshDocsFromControls()
})
document.querySelector('#docs-host-pick')?.addEventListener('change', (event) => {
  const mode = docsHostMode()
  const value = event.currentTarget.value
  if (mode === 'lan') localStorage.setItem('docs-host-lan', value)
  else if (value) localStorage.setItem('docs-host-public', value)
  else localStorage.removeItem('docs-host-public')
  refreshDocsFromControls()
})
document.querySelector('#docs-host-custom')?.addEventListener('input', (event) => {
  localStorage.setItem('docs-host-external', event.currentTarget.value.trim())
  localStorage.removeItem('docs-host-public')
  const pick = document.querySelector('#docs-host-pick')
  if (pick && [...pick.options].some((option) => option.value === '')) pick.value = ''
  if (!docsSettingsCache) return
  applyDocsLinks(docsSettingsCache)
  renderTiersPrompt(docsSettingsCache).catch(() => undefined)
})
document.querySelector('#prompt-real-keys')?.addEventListener('change', (event) => {
  if (event.currentTarget.checked && !document.querySelector('#settings-key').value) {
    event.currentTarget.checked = false
    event.currentTarget.parentElement.title = 'Сначала задайте ключ настроек во вкладке «Настройки»'
    return
  }
  load().catch(() => undefined)
})
document.querySelector('#copy-tiers-prompt')?.addEventListener('click', (event) => copyText(document.querySelector('#tiers-prompt').textContent, event.currentTarget))

function curlExample(base, key) {
  const auth = key ? ` \\\n  -H "Authorization: Bearer ${key}"` : ''
  return `curl ${base}/chat/completions${auth} \\\n  -H "Content-Type: application/json" \\\n  -d "{\\"model\\":\\"codex/gpt-5\\",\\"messages\\":[{\\"role\\":\\"user\\",\\"content\\":\\"Привет\\"}]}"`
}

async function writeClipboard(value) {
  const text = String(value ?? '')
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {}
  }
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.top = '-1000px'
  area.style.opacity = '0'
  document.body.append(area)
  area.select()
  area.setSelectionRange(0, text.length)
  let ok = false
  try { ok = document.execCommand('copy') } catch {}
  area.remove()
  return ok
}

async function copyText(value, button) {
  const ok = await writeClipboard(value)
  if (!button) return ok
  const previousTitle = button.title
  button.title = ok ? 'Скопировано' : 'Не удалось скопировать'
  button.classList.add(ok ? 'btn-success' : 'btn-danger')
  button.classList.remove('btn-outline-secondary')
  setTimeout(() => {
    button.title = previousTitle
    button.classList.remove('btn-success', 'btn-danger')
    button.classList.add('btn-outline-secondary')
  }, 1200)
  return ok
}

document.querySelectorAll('[data-copy-target]').forEach((button) => {
  button.onclick = async () => {
    const target = document.getElementById(button.dataset.copyTarget)
    await copyText(target.tagName === 'A' ? target.href : target.textContent, button)
  }
})
document.querySelectorAll('.url-line a').forEach((link) => {
  link.onclick = (event) => {
    if (link.id === 'link-chat') event.preventDefault()
  }
})

function escape(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])
}

const CHAT_STORE = 'test-chats'
let chatModels = []
let chatSending = false
let chatAbort = null
let chatAttach = []
let chatState = loadChatState()

function loadChatState() {
  try {
    const saved = JSON.parse(localStorage.getItem(CHAT_STORE) || 'null')
    if (saved && Array.isArray(saved.chats)) return saved
  } catch {}
  return { chats: [], activeId: '' }
}

function saveChatState() {
  const compact = {
    activeId: chatState.activeId,
    chats: chatState.chats.slice(0, 30).map((chat) => ({
      ...chat,
      messages: (chat.messages ?? []).slice(-80).map((message) => ({
        role: message.role,
        content: String(message.content ?? ''),
        ...(message.reasoning ? { reasoning: String(message.reasoning).slice(0, 8000) } : {}),
        ...(message.error ? { error: true } : {}),
        ...(message.model ? { model: message.model } : {}),
        ...(message.usage ? { usage: message.usage } : {}),
      })),
    })),
  }
  localStorage.setItem(CHAT_STORE, JSON.stringify(compact))
}

function activeChat() {
  return chatState.chats.find((chat) => chat.id === chatState.activeId) ?? chatState.chats[0]
}

function newChatId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = new Uint8Array(16)
  if (typeof crypto.getRandomValues === 'function') crypto.getRandomValues(bytes)
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function openModelChat(modelId) {
  history.pushState(null, '', `${location.pathname}${location.search}#chat`)
  showTab('chat', { chatModel: modelId })
}

function createChat(model = '') {
  const chat = {
    id: newChatId(),
    title: 'Новый чат',
    model: model || document.querySelector('#chat-model').value || chatModels[0]?.id || '',
    system: '',
    effort: '',
    cacheKey: `chat_${newChatId().replaceAll('-', '')}`,
    messages: [],
    updatedAt: Date.now(),
  }
  chatState.chats.unshift(chat)
  chatState.activeId = chat.id
  saveChatState()
  renderChat()
  document.querySelector('#chat-input')?.focus()
}

function chatModelInfo(id) {
  return chatModels.find((model) => model.id === id)
}

async function loadChatModels(refresh = false) {
  const status = document.querySelector('#chat-status')
  try {
    const [catalog, pools] = await Promise.all([
      api(`/api/catalog${refresh ? '?refresh=1' : ''}`).catch((error) => ({ data: [], error: error.message })),
      api('/api/pools').catch(() => ({ data: [] })),
    ])
    const models = (catalog.data ?? []).filter((model) => model.enabled !== false && (model.capability || 'chat') === 'chat').map((model) => ({
      id: model.id,
      name: model.name || model.id,
      provider: model.provider || providerOfModel(model.id),
      supportsImages: Boolean(model.supportsImages),
      efforts: Array.isArray(model.efforts) ? model.efforts : [],
    }))
    const poolRows = (pools.data ?? []).map((pool) => ({
      id: `pool/${pool.id}`,
      name: pool.id,
      provider: 'Пул',
      supportsImages: pool.members?.some((id) => models.find((model) => model.id === id)?.supportsImages),
      efforts: [],
    }))
    chatModels = [...poolRows, ...models]
    if (catalog.error && !chatModels.length && status) status.textContent = catalog.error
    fillChatModels()
    const chat = activeChat()
    const selected = document.querySelector('#chat-model').value
    if (chat && selected && !chat.model) {
      chat.model = selected
      saveChatState()
    }
    syncChatControls()
    renderChatList()
  } catch (error) {
    if (status) status.textContent = error.message
  }
}

function fillChatModels() {
  const select = document.querySelector('#chat-model')
  const query = document.querySelector('#chat-model-search').value.trim().toLowerCase()
  const wanted = activeChat()?.model || select.value
  const groups = new Map()
  for (const model of chatModels) {
    const hay = `${model.id} ${model.name} ${model.provider}`.toLowerCase()
    if (query && !hay.includes(query) && model.id !== wanted) continue
    const key = model.provider || 'Другие'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(model)
  }
  const nodes = []
  if (wanted && !chatModelInfo(wanted)) {
    const unavailable = new Option(`${wanted} · нет в списке`, wanted)
    unavailable.disabled = true
    nodes.push(unavailable)
  } else if (!chatModels.length) {
    const empty = new Option('Нет доступных моделей', '')
    empty.disabled = true
    nodes.push(empty)
  }
  for (const [label, models] of groups) {
    const group = document.createElement('optgroup')
    group.label = label
    group.append(...models.map((model) => new Option(`${model.name} · ${model.id}`, model.id)))
    nodes.push(group)
  }
  select.replaceChildren(...nodes)
  if (wanted && [...select.options].some((option) => option.value === wanted)) select.value = wanted
  else if (select.options.length) select.selectedIndex = 0
}

function syncChatControls() {
  const chat = activeChat()
  const model = chatModelInfo(chat?.model || document.querySelector('#chat-model').value)
  document.querySelector('#chat-model-mark').innerHTML = model ? providerMark(providerOfModel(model.id), model.provider) : ''
  const efforts = model?.efforts ?? []
  const effortWrap = document.querySelector('#chat-effort-wrap')
  const effort = document.querySelector('#chat-effort')
  effortWrap.hidden = !efforts.length
  if (efforts.length) {
    effort.replaceChildren(new Option('По умолчанию', ''), ...efforts.map((value) => new Option(value, value)))
    effort.value = efforts.includes(chat?.effort) ? chat.effort : ''
  }
  document.querySelector('#chat-attach').hidden = !model?.supportsImages
  if (!model?.supportsImages) {
    chatAttach = []
    renderChatAttach()
  }
  document.querySelector('#chat-system').value = chat?.system ?? ''
  const busy = chatSending
  document.querySelector('#chat-send').disabled = busy || !chatModelInfo(document.querySelector('#chat-model').value)
  document.querySelector('#chat-stop').hidden = !busy
  document.querySelector('#chat-input').disabled = busy
}

function renderChatList() {
  const query = document.querySelector('#chat-search').value.trim().toLowerCase()
  const list = document.querySelector('#chat-list')
  const rows = chatState.chats.filter((chat) => `${chat.title} ${chat.model}`.toLowerCase().includes(query))
  if (!rows.length) {
    list.innerHTML = `<p class="text-body-secondary small mb-0">${chatState.chats.length ? 'Чаты не найдены' : 'Пока нет чатов. Нажмите «Новый чат».'}</p>`
    return
  }
  list.replaceChildren(...rows.map((chat) => {
    const item = document.createElement('div')
    item.className = `chat-item${chat.id === chatState.activeId ? ' active' : ''}`
    item.innerHTML = `<button type="button" class="chat-item-copy border-0 bg-transparent p-0 text-start"><span class="chat-item-title">${escape(chat.title)}</span><span class="chat-item-meta">${escape(chat.model || 'модель не выбрана')}</span></button><button type="button" class="btn btn-outline-secondary btn-icon chat-item-delete" title="Удалить" aria-label="Удалить">×</button>`
    item.querySelector('.chat-item-copy').onclick = () => {
      if (chatSending) stopChat()
      chatState.activeId = chat.id
      saveChatState()
      renderChat()
    }
    item.querySelector('.chat-item-delete').onclick = () => {
      if (chat.id === chatState.activeId && chatSending) stopChat()
      chatState.chats = chatState.chats.filter((entry) => entry.id !== chat.id)
      if (chatState.activeId === chat.id) chatState.activeId = chatState.chats[0]?.id ?? ''
      saveChatState()
      if (!chatState.chats.length) createChat()
      else renderChat()
    }
    return item
  }))
}

function chatUsageText(usage) {
  if (!usage) return ''
  const parts = []
  if (Number.isFinite(usage.prompt_tokens)) parts.push(`вход ${usage.prompt_tokens}`)
  if (Number.isFinite(usage.completion_tokens)) parts.push(`выход ${usage.completion_tokens}`)
  const cached = usage.prompt_tokens_details?.cached_tokens
  if (Number.isFinite(cached) && cached) parts.push(`кеш ${cached}`)
  return parts.join(' · ')
}

function renderChatLog() {
  const log = document.querySelector('#chat-log')
  const chat = activeChat()
  const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 80
  if (!chat?.messages.length) {
    log.replaceChildren()
    return
  }
  log.replaceChildren(...chat.messages.map((message) => {
    const row = document.createElement('article')
    row.className = `chat-msg ${message.role}${message.error ? ' error' : ''}`
    const images = (message.images ?? []).map((image) => `<img src="${escape(image.url)}" alt="">`).join('')
    const reasoning = message.reasoning ? `<details class="chat-reason"><summary>Рассуждение</summary><pre>${escape(message.reasoning)}</pre></details>` : ''
    const meta = [message.model, chatUsageText(message.usage)].filter(Boolean).map((value) => `<span>${escape(value)}</span>`).join('')
    row.innerHTML = `<div class="chat-msg-bubble">${escape(message.content || (message.role === 'assistant' && chatSending ? '…' : ''))}</div>${images ? `<div class="chat-images">${images}</div>` : ''}${reasoning}${meta ? `<div class="chat-msg-meta">${meta}</div>` : ''}`
    return row
  }))
  if (stick) log.scrollTop = log.scrollHeight
}

function renderChatAttach() {
  const list = document.querySelector('#chat-attach-list')
  list.replaceChildren(...chatAttach.map((image, index) => {
    const chip = document.createElement('span')
    chip.className = 'chat-attach-chip'
    chip.innerHTML = `${escape(image.name)} <button type="button" class="btn btn-sm btn-link p-0" aria-label="Убрать">×</button>`
    chip.querySelector('button').onclick = () => {
      chatAttach.splice(index, 1)
      renderChatAttach()
    }
    return chip
  }))
}

function renderChat() {
  if (!chatState.chats.length) {
    createChat()
    return
  }
  const chat = activeChat()
  chatState.activeId = chat.id
  renderChatList()
  fillChatModels()
  syncChatControls()
  renderChatLog()
}

async function loadChatTab(model = '') {
  try {
    if (model) {
      document.querySelector('#chat-model-search').value = ''
      document.querySelector('#chat-input').value = ''
      document.querySelector('#chat-status').textContent = ''
      chatAttach = []
      renderChatAttach()
      createChat(model)
    } else renderChat()
  } catch (error) {
    document.querySelector('#chat-status').textContent = error.message
  }
  await loadChatModels(false)
}

function stopChat() {
  chatAbort?.abort()
  chatAbort = null
}

function chatUserContent(text, images) {
  if (!images.length) return text
  return [
    ...(text ? [{ type: 'text', text }] : []),
    ...images.map((image) => ({ type: 'image_url', image_url: { url: image.url } })),
  ]
}

function chatRequestMessages(chat) {
  const messages = []
  if (chat.system.trim()) messages.push({ role: 'system', content: chat.system.trim() })
  for (const message of chat.messages) {
    if (message.error) continue
    if (message.role === 'user') messages.push({ role: 'user', content: chatUserContent(message.content, message.images ?? []) })
    if (message.role === 'assistant') messages.push({ role: 'assistant', content: message.content || '' })
  }
  return messages
}

async function chatFetch(body, signal) {
  const headers = { 'content-type': 'application/json' }
  const settingsKey = sessionStorage.getItem('settingsKey')
  if (settingsKey) headers['x-settings-key'] = settingsKey
  const response = await fetch('/api/chat', { method: 'POST', headers, body: JSON.stringify(body), signal })
  if (response.status === 401) {
    const payload = await response.clone().json().catch(() => ({}))
    if (payload.error?.code === 'settings_auth') {
      const entered = await askSettingsKey(payload.error.message)
      if (!entered) throw new Error('Вход отменён')
      sessionStorage.setItem('settingsKey', entered)
      return chatFetch(body, signal)
    }
  }
  return response
}

async function readChatStream(response, onDelta) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const parts = buffer.split('\n\n')
    buffer = parts.pop() ?? ''
    for (const part of parts) {
      const data = part.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n')
      if (!data || data === '[DONE]') continue
      const payload = JSON.parse(data)
      if (payload.error) throw new Error(payload.error.message || 'Ошибка модели')
      onDelta(payload)
    }
  }
}

async function sendChat() {
  const chat = activeChat()
  const input = document.querySelector('#chat-input')
  const text = input.value.trim()
  const images = chatAttach.slice()
  if (!chat || chatSending || (!text && !images.length)) return
  const model = document.querySelector('#chat-model').value
  if (!chatModelInfo(model)) {
    document.querySelector('#chat-status').textContent = 'Выберите доступную модель'
    return
  }
  chat.model = model
  chat.system = document.querySelector('#chat-system').value
  chat.effort = document.querySelector('#chat-effort').value
  if (chat.title === 'Новый чат' && text) chat.title = text.slice(0, 48)
  chat.messages.push({ role: 'user', content: text, ...(images.length ? { images } : {}) })
  const reply = { role: 'assistant', content: '', reasoning: '', model }
  chat.messages.push(reply)
  chat.updatedAt = Date.now()
  input.value = ''
  chatAttach = []
  renderChatAttach()
  chatSending = true
  chatAbort = new AbortController()
  document.querySelector('#chat-status').textContent = `Ответ от ${model}…`
  renderChat()
  try {
    const response = await chatFetch({
      model,
      stream: true,
      messages: chatRequestMessages({ ...chat, messages: chat.messages.slice(0, -1) }),
      prompt_cache_key: chat.cacheKey,
      ...(chat.effort ? { reasoning_effort: chat.effort } : {}),
    }, chatAbort.signal)
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}))
      throw new Error(payload.error?.message ?? response.statusText)
    }
    await readChatStream(response, (payload) => {
      const delta = payload.choices?.[0]?.delta ?? {}
      if (delta.content) reply.content += delta.content
      if (delta.reasoning_content) reply.reasoning += delta.reasoning_content
      if (payload.usage) reply.usage = payload.usage
      if (payload.model) reply.model = payload.model
      renderChatLog()
    })
    if (!reply.content && !reply.reasoning) reply.content = 'Пустой ответ'
    document.querySelector('#chat-status').textContent = chatUsageText(reply.usage) || 'Готово'
  } catch (error) {
    if (error.name === 'AbortError') {
      if (!reply.content && !reply.reasoning) chat.messages.pop()
      else reply.content = reply.content || 'Остановлено'
      document.querySelector('#chat-status').textContent = 'Остановлено'
    } else {
      reply.error = true
      reply.content = error.message
      document.querySelector('#chat-status').textContent = error.message
    }
  } finally {
    chatSending = false
    chatAbort = null
    saveChatState()
    renderChat()
  }
}

document.querySelector('#chat-new').onclick = () => createChat(document.querySelector('#chat-model').value)
document.querySelector('#chat-clear').onclick = () => {
  const chat = activeChat()
  if (!chat) return
  if (chatSending) stopChat()
  chat.messages = []
  chat.title = 'Новый чат'
  chat.cacheKey = `chat_${newChatId().replaceAll('-', '')}`
  saveChatState()
  renderChat()
}
document.querySelector('#chat-search').oninput = renderChatList
document.querySelector('#chat-model-search').oninput = () => { fillChatModels(); syncChatControls() }
document.querySelector('#chat-model').onchange = () => {
  const chat = activeChat()
  if (chat) {
    chat.model = document.querySelector('#chat-model').value
    saveChatState()
  }
  syncChatControls()
}
document.querySelector('#chat-system').onchange = () => {
  const chat = activeChat()
  if (!chat) return
  chat.system = document.querySelector('#chat-system').value
  saveChatState()
}
document.querySelector('#chat-effort').onchange = () => {
  const chat = activeChat()
  if (!chat) return
  chat.effort = document.querySelector('#chat-effort').value
  saveChatState()
}
document.querySelector('#chat-send').onclick = () => sendChat()
document.querySelector('#chat-stop').onclick = () => stopChat()
document.querySelector('#chat-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    sendChat()
  }
})
document.querySelector('#chat-attach').onclick = () => document.querySelector('#chat-file').click()
document.querySelector('#chat-file').onchange = async (event) => {
  const files = [...event.currentTarget.files ?? []]
  event.currentTarget.value = ''
  for (const file of files.slice(0, 4 - chatAttach.length)) {
    if (!file.type.startsWith('image/')) continue
    chatAttach.push({ name: file.name, url: await fileToDataUrl(file) })
  }
  renderChatAttach()
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(reader.error || new Error('Не удалось прочитать файл'))
    reader.readAsDataURL(file)
  })
}

journalPending.onclick = () => {
  if (!pendingJournal) return
  applyJournal(pendingJournal)
  window.scrollTo({ top: 0, behavior: 'smooth' })
}
const journalTab = document.querySelector('#tab-journal')
journalTab.addEventListener('pointerdown', noteJournalActivity)
journalTab.addEventListener('wheel', noteJournalActivity, { passive: true })
journalTab.addEventListener('keydown', noteJournalActivity)
requests.addEventListener('toggle', () => { setTimeout(releaseJournal, 0) })
document.querySelector('#full-log').addEventListener('close', releaseJournal)
document.addEventListener('selectionchange', () => { if (pendingJournal) releaseJournal() })
window.addEventListener('scroll', () => {
  if (!journalWatch || !pendingJournal) return
  clearTimeout(journalReleaseTimer)
  journalReleaseTimer = setTimeout(releaseJournal, 180)
}, { passive: true })
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return
  if (journalWatch) refreshJournal()
  if (limitsDue) refreshLimits()
  tickSideResets()
})
setInterval(tickSideResets, 1000)
setInterval(() => { if (journalWatch && !document.hidden) refreshJournal() }, 4000)
rememberSettingsQuery()
showTab(tabFromHash())
load().catch((error) => {
  const status = document.querySelector('#port-status')
  if (status) status.textContent = error.message
  showProvidersError(error.message)
}).finally(() => {
  appReady = true
  if (journalWatch) refreshJournal()
})
