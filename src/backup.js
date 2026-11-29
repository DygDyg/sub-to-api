import { hostFor, normalizeExposure, settingsExposureOf, widerExposure } from './network.js'
import { EMPTY } from './storage/store.js'

export const BACKUP_FORMAT = 'sub-to-api-backup'
export const BACKUP_VERSION = 1

/**
 * Собирает переносимый снимок: настройки, учётки и пулы.
 * Журнал и статистика не входят — они привязаны к конкретному инстансу.
 * @param {any} state
 * @param {{ appVersion?: string, now?: () => Date }} [options]
 */
export function buildBackup(state, options = {}) {
  const now = options.now?.() ?? new Date()
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    appVersion: options.appVersion ?? 'dev',
    exportedAt: now.toISOString(),
    settings: structuredClone(state?.settings ?? {}),
    accounts: structuredClone(state?.accounts ?? {}),
    pools: Array.isArray(state?.pools) ? structuredClone(state.pools) : [],
  }
}

/** @param {unknown} raw */
export function parseBackup(raw) {
  let data = raw
  if (typeof raw === 'string') {
    try { data = JSON.parse(raw) } catch { throw Object.assign(new Error('Файл не похож на JSON'), { status: 400 }) }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw Object.assign(new Error('Некорректный файл резервной копии'), { status: 400 })
  }
  if (data.format !== BACKUP_FORMAT) {
    throw Object.assign(new Error('Это не файл резервной копии SubToAPI'), { status: 400 })
  }
  const version = Number(data.version)
  if (!Number.isInteger(version) || version < 1) {
    throw Object.assign(new Error('В файле нет версии формата'), { status: 400 })
  }
  if (version > BACKUP_VERSION) {
    throw Object.assign(new Error(`Файл новее этой программы (формат ${version}). Обновите SubToAPI.`), { status: 400 })
  }
  if (!data.settings || typeof data.settings !== 'object' || Array.isArray(data.settings)) {
    throw Object.assign(new Error('В файле нет настроек'), { status: 400 })
  }
  if (data.accounts !== undefined && (typeof data.accounts !== 'object' || Array.isArray(data.accounts))) {
    throw Object.assign(new Error('В файле повреждён блок accounts'), { status: 400 })
  }
  if (data.pools !== undefined && !Array.isArray(data.pools)) {
    throw Object.assign(new Error('В файле повреждён блок pools'), { status: 400 })
  }
  return data
}

/**
 * Применяет бэкап к состоянию store.
 * @param {any} state
 * @param {ReturnType<typeof parseBackup>} backup
 * @param {{ keepListen?: boolean }} [options] keepListen=true не трогает host/port текущего сервера
 */
export function applyBackup(state, backup, options = {}) {
  const keepListen = options.keepListen !== false
  const previousHost = state.settings?.host
  const previousPort = state.settings?.port

  const incoming = backup.settings
  const settings = {
    ...EMPTY.settings,
    ...incoming,
    complexity: {
      heuristic: { ...EMPTY.settings.complexity.heuristic, ...(incoming.complexity?.heuristic ?? {}) },
      llm: { ...EMPTY.settings.complexity.llm, ...(incoming.complexity?.llm ?? {}) },
    },
  }
  if (!settings.modelTiers || typeof settings.modelTiers !== 'object') settings.modelTiers = {}
  settings.disabledProviders = Array.isArray(incoming.disabledProviders)
    ? [...new Set(incoming.disabledProviders.filter((id) => typeof id === 'string' && /^[a-z0-9_-]{1,32}$/.test(id)))]
    : []
  const proxy = incoming.proxy
  settings.proxy = { enabled: Boolean(proxy?.enabled), url: typeof proxy?.url === 'string' ? proxy.url : '' }
  const perProvider = incoming.providerProxies
  settings.providerProxies = perProvider && typeof perProvider === 'object' && !Array.isArray(perProvider)
    ? Object.fromEntries(Object.entries(perProvider).filter(([, value]) => typeof value === 'string' && value.trim()))
    : {}
  settings.customProviders = Array.isArray(incoming.customProviders)
    ? incoming.customProviders.filter((item) => item && typeof item === 'object' && typeof item.id === 'string')
    : []
  if (incoming.settingsExposure === undefined && incoming.remoteSettings) settings.settingsExposure = 'lan'
  if (incoming.apiKeyScope === undefined) settings.apiKeyScope = incoming.authMode === 'optional' ? 'none' : 'localhost'

  if (keepListen && previousPort !== undefined) settings.port = previousPort
  settings.host = hostFor(widerExposure(normalizeExposure(settings.exposure), settingsExposureOf(settings)))

  state.settings = settings
  state.accounts = backup.accounts && typeof backup.accounts === 'object' ? structuredClone(backup.accounts) : {}
  state.pools = Array.isArray(backup.pools) ? structuredClone(backup.pools) : []

  return {
    keepListen,
    host: state.settings.host,
    port: state.settings.port,
    hostChanged: previousHost !== undefined && previousHost !== state.settings.host,
    portChanged: previousPort !== undefined && previousPort !== state.settings.port,
    accountProviders: Object.keys(state.accounts),
    pools: state.pools.length,
    customProviders: state.settings.customProviders.length,
  }
}

export function backupFilename(date = new Date()) {
  const stamp = date.toISOString().slice(0, 10)
  return `sub-to-api-backup-${stamp}.json`
}
