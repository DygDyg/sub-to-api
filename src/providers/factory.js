import { createProviderFetch } from '../proxy.js'
import { AntigravityProvider } from './antigravity.js'
import { ClaudeProvider } from './claude.js'
import { CodexProvider } from './codex.js'
import { CopilotProvider } from './copilot.js'
import { CursorApiProvider } from './cursor-api.js'
import { CursorProvider } from './cursor.js'
import { GrokProvider } from './grok.js'
import { GrokBotProvider } from './grokbot.js'
import { QwenCodeProvider } from './qwen-code.js'
import { instanceLabel } from './instances.js'

/** @param {import('../storage/store.js').Store} store @param {string} kind @param {string} [id] @param {string} [label] */
export function createBuiltinProvider(store, kind, id = kind, label = instanceLabel(kind, id)) {
  switch (kind) {
    case 'codex': return new CodexProvider(store, { id, label })
    case 'claude': return new ClaudeProvider(store, { id, label })
    case 'grok': return new GrokProvider(store, { id, label })
    case 'grokbot': return new GrokBotProvider(store, { id, label })
    case 'cursor': return new CursorProvider(store, { id, label })
    case 'copilot': return new CopilotProvider(store, { id, label })
    case 'antigravity': return new AntigravityProvider(store, { id, label })
    case 'qwen-code': return new QwenCodeProvider(store, { id, label, fetch: createProviderFetch(store, id) })
    default: throw Object.assign(new Error(`Unknown provider: ${kind}`), { status: 404 })
  }
}

/** @param {import('./cursor.js').CursorProvider} parent */
export function createCursorApiProvider(parent) {
  return new CursorApiProvider(parent)
}
