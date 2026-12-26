import { PROVIDER_IDS, PROVIDER_LABELS } from './types.js'

export const SUFFIX_RE = /^[a-z0-9][a-z0-9_-]{0,15}$/
export const INSTANCE_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/

const KIND_ORDER = [...PROVIDER_IDS].sort((a, b) => b.length - a.length)

/** @param {string} value */
export function normalizeSuffix(value) {
  return String(value ?? '').trim().toLowerCase()
}

/** @param {string} kind @param {string} [suffix] */
export function instanceId(kind, suffix = '') {
  const clean = normalizeSuffix(suffix)
  return clean ? `${kind}${clean}` : kind
}

/** @param {string} id */
export function cursorApiId(id) {
  const kind = providerKind(id)
  if (kind !== 'cursor') return ''
  return `cursor_api${String(id).slice('cursor'.length)}`
}

/** @param {string} id */
export function providerKind(id) {
  const value = String(id ?? '')
  if (value === 'cursor_api' || value.startsWith('cursor_api')) {
    const suffix = value.slice('cursor_api'.length)
    if (!suffix || SUFFIX_RE.test(suffix) || suffix === '') return 'cursor'
  }
  for (const kind of KIND_ORDER) {
    if (value === kind) return kind
    if (value.startsWith(kind)) {
      const suffix = value.slice(kind.length)
      if (SUFFIX_RE.test(suffix)) return kind
    }
  }
  return value
}

/** @param {string} id */
export function instanceSuffix(id) {
  const kind = providerKind(id)
  if (kind === 'cursor' && String(id).startsWith('cursor_api')) return String(id).slice('cursor_api'.length)
  if (PROVIDER_IDS.includes(kind) && String(id).startsWith(kind)) return String(id).slice(kind.length)
  return ''
}

/** @param {string} kind @param {string} id */
export function instanceLabel(kind, id) {
  const base = kind === 'cursor' && String(id).startsWith('cursor_api')
    ? 'Cursor API'
    : (PROVIDER_LABELS[kind] || kind)
  const suffix = instanceSuffix(id)
  return suffix ? `${base} ${suffix}` : base
}

/** @param {string} suffix */
export function assertSuffix(suffix) {
  const clean = normalizeSuffix(suffix)
  if (!clean) return ''
  if (!SUFFIX_RE.test(clean)) {
    throw Object.assign(new Error('Суффикс: латиница в нижнем регистре, цифры, - и _'), { status: 400, code: 'invalid_request' })
  }
  return clean
}

/**
 * Следующий свободный порядковый номер, начиная со 2.
 * @param {string} kind
 * @param {Iterable<string>} existingIds
 */
export function nextSuffix(kind, existingIds) {
  const used = new Set([...existingIds].map(String))
  let n = 2
  while (used.has(instanceId(kind, String(n))) || (kind === 'cursor' && used.has(cursorApiId(instanceId(kind, String(n)))))) n += 1
  return String(n)
}

/** @param {any} state */
export function extraInstances(state) {
  const found = new Map()
  const remember = (id, kind, suffix) => {
    if (!id || id === kind || !INSTANCE_ID_RE.test(id) || providerKind(id) !== kind) return
    found.set(id, { id, kind, suffix: suffix || instanceSuffix(id) })
  }
  for (const item of state?.settings?.providerInstances ?? []) {
    if (!item || typeof item !== 'object') continue
    const kind = PROVIDER_IDS.includes(item.kind) ? item.kind : providerKind(item.id)
    if (!PROVIDER_IDS.includes(kind)) continue
    remember(String(item.id), kind, normalizeSuffix(item.suffix))
  }
  for (const id of Object.keys(state?.accounts ?? {})) {
    const kind = providerKind(id)
    if (PROVIDER_IDS.includes(kind) && id !== kind) remember(id, kind, instanceSuffix(id))
  }
  return [...found.values()]
}

/** @param {any} state @param {string} kind */
export function kindInstanceIds(state, kind) {
  return [kind, ...extraInstances(state).filter((item) => item.kind === kind).map((item) => item.id)]
}

/** @param {string} id */
export function proxyParentId(id) {
  const value = String(id ?? '')
  if (value.startsWith('cursor_api')) {
    const suffix = value.slice('cursor_api'.length)
    return suffix ? `cursor${suffix}` : 'cursor'
  }
  const kind = providerKind(value)
  return value !== kind && PROVIDER_IDS.includes(kind) ? kind : ''
}

export function isCursorLoginId(id) {
  return providerKind(id) === 'cursor' && !String(id).startsWith('cursor_api')
}

export function isCursorApiId(id) {
  return String(id ?? '').startsWith('cursor_api') && providerKind(id) === 'cursor'
}
