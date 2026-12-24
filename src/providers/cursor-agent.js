import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'

const PROVIDER = 'subtoapi'
const UNAVAILABLE = 'Локальный инструмент Cursor недоступен в шлюзе'

/**
 * Build one Connect JSON frame with an AgentClientMessage.run_request.
 * Custom system prompts are rejected for this account, so system text is folded into the user turn.
 * Prior turns are also copied into that text: this account ignored conversationHistory on a live check.
 * @param {import('./types.js').CanonicalRequest & {modelParameters?: {id: string, value: string}[]}} request
 * @param {{conversationId?: string, messageId?: string}} [ids]
 */
export function agentRunPayload(request, ids = {}) {
  const split = splitAgentTurns(request.messages ?? [])
  const tools = mcpTools(request.tools)
  const images = selectedImages(request.messages)
  const parameters = request.modelParameters?.filter((item) => item?.id && item?.value != null)
  return {
    runRequest: {
      conversationState: {},
      action: {
        userMessageAction: {
          userMessage: {
            text: split.current,
            messageId: ids.messageId || randomUUID(),
            mode: tools.length ? 'AGENT_MODE_AGENT' : 'AGENT_MODE_ASK',
            ...(images.length ? { selectedContext: { selectedImages: images } } : {}),
          },
          requestContext: requestContext(request.tools),
          ...(split.history.length ? { conversationHistory: { messages: split.history } } : {}),
        },
      },
      modelDetails: {
        modelId: request.model || 'default',
        displayModelId: request.model || 'default',
        displayName: request.model || 'default',
        displayNameShort: request.model || 'default',
      },
      requestedModel: {
        modelId: request.model || 'default',
        ...(parameters?.length ? { parameters } : {}),
      },
      mcpTools: { mcpTools: tools },
      conversationId: ids.conversationId || request.promptCacheKey || randomUUID(),
      clientSupportsInlineImages: true,
    },
  }
}

/** @param {unknown} value */
export function connectJsonFrame(value) {
  const payload = Buffer.from(JSON.stringify(value))
  const frame = Buffer.alloc(5 + payload.length)
  frame.writeUInt32BE(payload.length, 1)
  payload.copy(frame, 5)
  return frame
}

/**
 * Decode a Connect JSON AgentService stream into canonical events.
 * @param {ReadableStream<Uint8Array>} stream
 * @param {{tools?: import('./types.js').CanonicalTool[], send?: (value: unknown) => void}} [options]
 */
export async function* streamAgent(stream, options = {}) {
  const decoder = new AgentDecoder(options)
  const reader = stream.getReader()
  let pending = Buffer.alloc(0)
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      pending = Buffer.concat([pending, Buffer.from(value)])
      while (pending.length >= 5) {
        const length = pending.readUInt32BE(1)
        if (pending.length < 5 + length) break
        const flags = pending[0]
        const payload = pending.subarray(5, 5 + length)
        pending = pending.subarray(5 + length)
        const events = decoder.push(flags, payload)
        yield* events
        if (events.some((event) => event.type === 'done' || event.type === 'error')) return
      }
    }
    yield* decoder.finish()
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

/** @param {Buffer} body @param {{tools?: import('./types.js').CanonicalTool[], send?: (value: unknown) => void}} [options] */
export function eventsFromAgent(body, options = {}) {
  const decoder = new AgentDecoder(options)
  const events = []
  let offset = 0
  while (offset + 5 <= body.length) {
    const flags = body[offset]
    const length = body.readUInt32BE(offset + 1)
    const end = offset + 5 + length
    if (end > body.length) throw new Error('Обрезанный кадр Cursor')
    events.push(...decoder.push(flags, body.subarray(offset + 5, end)))
    offset = end
    if (events.some((event) => event.type === 'done' || event.type === 'error')) return events
  }
  events.push(...decoder.finish())
  return events
}

export function splitAgentTurns(messages = []) {
  const history = []
  const systems = []
  const pendingTools = []
  let current = ''
  let currentImages = []
  const flushTools = () => {
    if (!pendingTools.length) return
    history.push({
      tool: {
        toolCallId: pendingTools[0].toolCallId,
        toolName: pendingTools[0].toolName,
        content: pendingTools.splice(0).map((item) => ({ text: { text: item.text } })),
      },
    })
  }
  for (const message of messages) {
    if (message.role === 'system') {
      if (message.content) systems.push(message.content)
      continue
    }
    if (message.role === 'tool') {
      pendingTools.push({
        toolCallId: message.toolCallId || '',
        toolName: message.name || 'tool',
        text: message.content ?? '',
      })
      continue
    }
    flushTools()
    if (message.role === 'assistant') {
      if (current || currentImages.length) {
        history.push({ user: { content: userHistoryContent(current, currentImages) } })
        current = ''
        currentImages = []
      }
      const content = []
      if (message.content) content.push({ text: { text: message.content } })
      for (const call of message.toolCalls ?? []) {
        content.push({ toolCall: { toolCallId: call.id, toolName: call.name, argsJson: call.arguments || '{}' } })
      }
      if (content.length) history.push({ assistant: { content } })
      continue
    }
    if (current || currentImages.length) history.push({ user: { content: userHistoryContent(current, currentImages) } })
    current = message.content ?? ''
    currentImages = inlineImages(message.images)
  }
  flushTools()
  return { history, current: foldPrompt(messages, systems) }
}

/** @param {import('./types.js').CanonicalTool[]} [tools] */
export function requestContext(tools = []) {
  const workspace = tmpdir()
  const listed = mcpTools(tools)
  return {
    env: {
      osVersion: process.platform,
      workspacePaths: [workspace],
      shell: process.platform === 'win32' ? 'powershell' : 'bash',
      projectFolder: workspace,
    },
    ...(listed.length ? { tools: listed } : {}),
  }
}

/** @param {any} exec @param {import('./types.js').CanonicalTool[]} [tools] */
export function execClientReply(exec, tools = []) {
  const id = exec?.id
  const execId = exec?.execId || exec?.exec_id
  const wrap = (body) => ({
    execClientMessage: {
      ...(id != null ? { id } : {}),
      ...(execId ? { execId } : {}),
      ...body,
    },
  })
  if (exec?.requestContextArgs || exec?.request_context_args) {
    return wrap({ requestContextResult: { success: { requestContext: requestContext(tools) } } })
  }
  if (exec?.mcpStateExecArgs || exec?.mcp_state_exec_args) {
    const listed = mcpTools(tools)
    return wrap({
      mcpStateExecResult: {
        success: {
          servers: listed.length ? [{
            serverName: PROVIDER,
            serverIdentifier: PROVIDER,
            tools: listed,
            status: 'connected',
          }] : [],
        },
      },
    })
  }
  if (exec?.mcpArgs || exec?.mcp_args) return undefined
  const rejected = localToolRejection(exec)
  return rejected ? wrap(rejected) : wrap({ requestContextResult: { error: { error: UNAVAILABLE } } })
}

/** @param {any} query */
export function interactionClientReply(query) {
  const id = query?.id
  const rejected = { rejected: { reason: UNAVAILABLE } }
  const body = { ...(id != null ? { id } : {}) }
  if (query?.webSearchRequestQuery || query?.web_search_request_query) body.webSearchRequestResponse = rejected
  else if (query?.askQuestionInteractionQuery || query?.ask_question_interaction_query) {
    body.askQuestionInteractionResponse = { result: rejected }
  } else if (query?.switchModeRequestQuery || query?.switch_mode_request_query) body.switchModeRequestResponse = rejected
  else if (query?.createPlanRequestQuery || query?.create_plan_request_query) {
    body.createPlanRequestResponse = { result: { error: { error: UNAVAILABLE } } }
  } else if (query?.setupVmEnvironmentArgs || query?.setup_vm_environment_args) {
    body.setupVmEnvironmentResult = {}
  } else if (query?.webFetchRequestQuery || query?.web_fetch_request_query) body.webFetchRequestResponse = rejected
  else if (query?.prManagementRequestQuery || query?.pr_management_request_query) body.prManagementResult = rejected
  else if (query?.mcpAuthRequestQuery || query?.mcp_auth_request_query) body.mcpAuthRequestResponse = rejected
  else if (query?.generateImageRequestQuery || query?.generate_image_request_query) body.generateImageRequestResponse = rejected
  else if (query?.replaceEnvArgs || query?.replace_env_args) body.replaceEnvResult = { failure: { error: UNAVAILABLE } }
  else if (query?.connectScmRequestQuery || query?.connect_scm_request_query) body.connectScmRequestResponse = rejected
  else body.webSearchRequestResponse = rejected
  return { interactionResponse: body }
}

/**
 * @param {string} modelId
 * @param {string} effort
 * @param {Array<{id: string, efforts?: string[], effortId?: string, variants?: any[]}>} catalog
 */
export function resolveCursorEffort(modelId, effort, catalog = []) {
  return resolveCursorModel(modelId, effort, catalog)
}

/**
 * Base catalog ids need default variant parameters. Exploded slugs stay callable.
 * @param {string} modelId
 * @param {string} [effort]
 * @param {Array<{id: string, efforts?: string[], effortId?: string, variants?: any[]}>} catalog
 */
export function resolveCursorModel(modelId, effort, catalog = []) {
  const model = findCatalogModel(modelId, catalog)
  const variant = (model?.variants ?? []).find((item) => variantSlug(item) === modelId)
  const value = String(effort ?? '').trim()
  if (!value) return routedModel(modelId, model, variant)
  const lower = value.toLowerCase()
  const efforts = model?.efforts ?? []
  if (efforts.length) {
    const chosen = efforts.find((item) => item.toLowerCase() === lower)
    if (!chosen) {
      throw Object.assign(new Error(`Модель ${modelId} не поддерживает reasoning_effort «${value}». Доступно: ${efforts.join(', ')}`), { status: 400, code: 'invalid_request' })
    }
    const matched = pickEffortVariant(model, chosen)
    if (matched) return { model: variantSlug(matched), parameters: undefined }
    return {
      model: model.id,
      parameters: mergeParameter(defaultParameters(model, variant), { id: model.effortId || 'reasoning_effort', value: chosen }),
    }
  }
  if (model && !String(modelId).toLowerCase().endsWith(`-${lower}`)) {
    throw Object.assign(new Error(`Модель ${modelId} не принимает reasoning_effort`), { status: 400, code: 'invalid_request' })
  }
  if (!model && !['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(lower)) {
    throw Object.assign(new Error(`Неизвестное reasoning_effort «${value}»`), { status: 400, code: 'invalid_request' })
  }
  return {
    model: model?.id || modelId,
    parameters: mergeParameter(defaultParameters(model, variant), { id: model?.effortId || 'reasoning_effort', value }),
  }
}

function routedModel(modelId, model, variant) {
  if (variant || !model?.variants?.length) {
    const parameters = defaultParameters(model, variant)
    if (variant || !parameters.length) return { model: modelId, parameters: undefined }
    return { model: model?.id || modelId, parameters }
  }
  const chosen = defaultVariant(model)
  const slug = variantSlug(chosen)
  if (slug) return { model: slug, parameters: undefined }
  const parameters = defaultParameters(model, chosen)
  return { model: model.id, parameters: parameters.length ? parameters : undefined }
}

function defaultVariant(model) {
  return (model?.variants ?? []).find((item) => item.isDefaultNonMaxConfig || item.is_default_non_max_config)
    || (model?.variants ?? []).find((item) => variantSlug(item) === model.id)
    || (model?.variants ?? []).find((item) => !variantValues(item).some((entry) => entry.id === 'fast' && entry.value === 'true'))
    || model?.variants?.[0]
}

function pickEffortVariant(model, effort) {
  const matches = (model?.variants ?? []).filter((item) => variantValues(item).some((entry) => /effort/i.test(entry.id) && entry.value.toLowerCase() === effort.toLowerCase()))
  return matches.find((item) => !variantValues(item).some((entry) => entry.id === 'fast' && entry.value === 'true')) || matches[0]
}

function defaultParameters(model, variant) {
  return variantValues(variant || defaultVariant(model))
}

function variantValues(variant) {
  return (variant?.parameterValues || variant?.parameter_values || [])
    .filter((item) => item?.id && item?.value != null)
    .map((item) => ({ id: item.id, value: String(item.value) }))
}

function mergeParameter(parameters, next) {
  const rest = (parameters ?? []).filter((item) => item.id !== next.id)
  return [...rest, next]
}

function findCatalogModel(modelId, catalog) {
  const exact = catalog.find((model) => model.id === modelId)
  if (exact) return exact
  const byVariant = catalog.find((model) => (model.variants ?? []).some((variant) => variantSlug(variant) === modelId))
  if (byVariant) return byVariant
  return catalog
    .filter((model) => String(modelId).startsWith(`${model.id}-`))
    .sort((left, right) => right.id.length - left.id.length)[0]
}

function variantSlug(variant) {
  return variant?.legacySlug || variant?.legacy_slug || variant?.variantStringRepresentation || variant?.variant_string_representation || ''
}

function selectedImages(messages = []) {
  return messages.flatMap((message) => inlineImages(message.images).map((image) => ({
    ...image,
    uuid: randomUUID(),
    ...(imageSize(image.data) ? { dimension: imageSize(image.data) } : {}),
  })))
}

function inlineImages(images = []) {
  const resolved = []
  for (const image of images ?? []) {
    if (image?.data) {
      resolved.push({ data: image.data, mimeType: image.mimeType || 'image/png' })
      continue
    }
    const url = String(image?.url ?? '')
    const data = /^data:([^;,]+)?(;base64)?,(.*)$/i.exec(url)
    if (!data) continue
    const bytes = data[2] ? Buffer.from(data[3], 'base64') : Buffer.from(decodeURIComponent(data[3]))
    if (bytes.length) resolved.push({ data: bytes.toString('base64'), mimeType: image.mimeType || data[1] || 'image/png' })
  }
  return resolved
}

function imageSize(data) {
  try {
    const bytes = Buffer.from(data, 'base64')
    if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50) {
      return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
    }
    if (bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49) {
      return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) }
    }
  } catch { /* skip unknown headers */ }
  return undefined
}

function userHistoryContent(text, images) {
  const content = []
  if (text) content.push({ text: { text } })
  for (const image of images) content.push({ image: { data: image.data, mimeType: image.mimeType } })
  return content.length ? content : [{ text: { text: ' ' } }]
}

function localToolRejection(exec) {
  const pathOf = (args) => args?.path || args?.Path || ''
  if (exec?.readArgs || exec?.read_args) return { readResult: { rejected: { path: pathOf(exec.readArgs || exec.read_args), reason: UNAVAILABLE } } }
  if (exec?.redactedReadArgs || exec?.redacted_read_args) return { redactedReadResult: { rejected: { path: pathOf(exec.redactedReadArgs || exec.redacted_read_args), reason: UNAVAILABLE } } }
  if (exec?.writeArgs || exec?.write_args) return { writeResult: { rejected: { path: pathOf(exec.writeArgs || exec.write_args), reason: UNAVAILABLE } } }
  if (exec?.deleteArgs || exec?.delete_args) return { deleteResult: { rejected: { path: pathOf(exec.deleteArgs || exec.delete_args), reason: UNAVAILABLE } } }
  if (exec?.lsArgs || exec?.ls_args) return { lsResult: { rejected: { path: pathOf(exec.lsArgs || exec.ls_args), reason: UNAVAILABLE } } }
  if (exec?.diagnosticsArgs || exec?.diagnostics_args) return { diagnosticsResult: { rejected: { path: pathOf(exec.diagnosticsArgs || exec.diagnostics_args), reason: UNAVAILABLE } } }
  if (exec?.shellArgs || exec?.shell_args) {
    const args = exec.shellArgs || exec.shell_args
    return { shellResult: { rejected: { command: args.command || '', workingDirectory: args.workingDirectory || args.working_directory || '', reason: UNAVAILABLE } } }
  }
  if (exec?.shellStreamArgs || exec?.shell_stream_args) {
    const args = exec.shellStreamArgs || exec.shell_stream_args
    return { shellStream: { rejected: { command: args.command || '', workingDirectory: args.workingDirectory || args.working_directory || '', reason: UNAVAILABLE } } }
  }
  if (exec?.grepArgs || exec?.grep_args) return { grepResult: { error: { error: UNAVAILABLE } } }
  if (exec?.fetchArgs || exec?.fetch_args) {
    const args = exec.fetchArgs || exec.fetch_args
    return { fetchResult: { error: { url: args.url || '', error: UNAVAILABLE } } }
  }
  if (exec?.listMcpResourcesExecArgs || exec?.list_mcp_resources_exec_args) return { listMcpResourcesExecResult: { rejected: { reason: UNAVAILABLE } } }
  if (exec?.readMcpResourceExecArgs || exec?.read_mcp_resource_exec_args) {
    const args = exec.readMcpResourceExecArgs || exec.read_mcp_resource_exec_args
    return { readMcpResourceExecResult: { rejected: { uri: args.uri || '', reason: UNAVAILABLE } } }
  }
  if (exec?.backgroundShellSpawnArgs || exec?.background_shell_spawn_args) {
    const args = exec.backgroundShellSpawnArgs || exec.background_shell_spawn_args
    return { backgroundShellSpawnResult: { rejected: { command: args.command || '', workingDirectory: args.workingDirectory || args.working_directory || '', reason: UNAVAILABLE } } }
  }
  if (exec?.writeShellStdinArgs || exec?.write_shell_stdin_args) return { writeShellStdinResult: { error: { error: UNAVAILABLE } } }
  if (exec?.recordScreenArgs || exec?.record_screen_args) return { recordScreenResult: { failure: { error: UNAVAILABLE } } }
  if (exec?.computerUseArgs || exec?.computer_use_args) return { computerUseResult: { error: { error: UNAVAILABLE } } }
  if (exec?.executeHookArgs || exec?.execute_hook_args) return { executeHookResult: { response: {} } }
  if (exec?.subagentArgs || exec?.subagent_args) return { subagentResult: { error: { error: UNAVAILABLE } } }
  if (exec?.forceBackgroundShellArgs || exec?.force_background_shell_args) return { forceBackgroundShellResult: { status: 'FORCE_BACKGROUND_SHELL_STATUS_ERROR' } }
  if (exec?.forceBackgroundSubagentArgs || exec?.force_background_subagent_args) return { forceBackgroundSubagentResult: { status: 'FORCE_BACKGROUND_SUBAGENT_STATUS_ERROR' } }
  if (exec?.subagentAwaitArgs || exec?.subagent_await_args) {
    const args = exec.subagentAwaitArgs || exec.subagent_await_args
    return { subagentAwaitResult: { error: { agentId: args.agentId || args.agent_id || '', error: UNAVAILABLE } } }
  }
  if (exec?.smartModeClassifierArgs || exec?.smart_mode_classifier_args) return { smartModeClassifierResult: { error: { error: UNAVAILABLE } } }
  if (exec?.canvasDiagnosticsArgs || exec?.canvas_diagnostics_args) {
    const args = exec.canvasDiagnosticsArgs || exec.canvas_diagnostics_args
    return { canvasDiagnosticsResult: { error: { path: args.path || '', error: UNAVAILABLE } } }
  }
  if (exec?.shellAllowlistPrecheckArgs || exec?.shell_allowlist_precheck_args) return { shellAllowlistPrecheckResult: { allowlisted: false } }
  if (exec?.mcpAllowlistPrecheckArgs || exec?.mcp_allowlist_precheck_args) return { mcpAllowlistPrecheckResult: { allowlisted: false } }
  if (exec?.webFetchAllowlistPrecheckArgs || exec?.web_fetch_allowlist_precheck_args) return { webFetchAllowlistPrecheckResult: { allowlisted: false } }
  return undefined
}

function foldPrompt(messages, systems) {
  const turns = messages.filter((message) => message.role !== 'system')
  let body = ''
  if (turns.length <= 1 && turns[0]?.role === 'user') body = turns[0].content ?? ''
  else if (turns.length) {
    const lines = []
    const lastIsUser = turns.at(-1)?.role === 'user'
    const prior = lastIsUser ? turns.slice(0, -1) : turns
    if (prior.length) {
      lines.push('Previous conversation:')
      for (const message of prior) lines.push(formatTurn(message))
    }
    if (lastIsUser) {
      if (lines.length) lines.push('')
      lines.push(turns.at(-1).content ?? '')
    } else {
      if (lines.length) lines.push('')
      lines.push('Continue from the tool results.')
    }
    body = lines.join('\n')
  }
  if (systems.length) body = `[SYSTEM]\n${systems.join('\n\n')}\n\n${body}`.trim()
  return body || ' '
}

function formatTurn(message) {
  if (message.role === 'user') return `User: ${message.content ?? ''}`
  if (message.role === 'assistant') {
    const parts = []
    if (message.content) parts.push(message.content)
    for (const call of message.toolCalls ?? []) parts.push(`called ${call.name} ${call.arguments || '{}'}`)
    return `Assistant: ${parts.join('\n')}`
  }
  if (message.role === 'tool') return `Tool ${message.name || 'tool'} (${message.toolCallId || ''}): ${message.content ?? ''}`
  return ''
}

function mcpTools(tools = []) {
  return tools.filter((tool) => tool?.name).map((tool) => ({
    name: tool.name,
    providerIdentifier: PROVIDER,
    toolName: tool.name,
    description: tool.description || tool.name,
    inputSchemaJson: JSON.stringify(tool.parameters ?? { type: 'object', properties: {} }),
  }))
}

class AgentDecoder {
  sawTool = false
  failed = false
  done = false
  tools
  send

  constructor(options = {}) {
    this.tools = options.tools ?? []
    this.send = options.send
  }

  push(flags, payload) {
    if (flags & 2) return this.#trailer(payload)
    let message
    try { message = JSON.parse(payload.toString('utf8')) } catch { throw new Error('Cursor вернул не JSON') }
    return this.#message(message)
  }

  finish() {
    if (this.failed || this.done) return []
    this.done = true
    return [{ type: 'done', finishReason: this.sawTool ? 'tool_calls' : 'stop' }]
  }

  #trailer(payload) {
    let parsed
    try { parsed = JSON.parse(payload.toString('utf8')) } catch { return [] }
    if (!parsed?.error) return []
    this.failed = true
    const code = parsed.error.code || 'provider_error'
    const message = parsed.error.message || 'Cursor отклонил запрос'
    return [{ type: 'error', text: code === 'provider_error' ? message : `${code}: ${message}`, code, status: 502 }]
  }

  #message(message) {
    if (message?.error) return this.#trailer(Buffer.from(JSON.stringify(message)))
    const events = []
    const update = message?.interactionUpdate || message?.interaction_update
    if (update) events.push(...this.#update(update))
    const exec = message?.execServerMessage || message?.exec_server_message
    if (exec) events.push(...this.#exec(exec))
    const query = message?.interactionQuery || message?.interaction_query
    if (query) this.send?.(interactionClientReply(query))
    return events
  }

  #update(update) {
    const events = []
    const thinking = update.thinkingDelta?.text || update.thinking_delta?.text
    if (thinking) events.push({ type: 'reasoning', text: thinking })
    const delta = update.textDelta || update.text_delta
    if (delta?.text && !delta.isServerNotice && !delta.is_server_notice) events.push({ type: 'text', text: delta.text })
    const ended = update.turnEnded || update.turn_ended
    if (ended) {
      this.done = true
      const usage = usageOf(ended)
      if (usage) events.push(usage)
      events.push({ type: 'done', finishReason: this.sawTool ? 'tool_calls' : 'stop' })
    }
    return events
  }

  #exec(exec) {
    const mcp = exec.mcpArgs || exec.mcp_args
    if (mcp) {
      this.sawTool = true
      this.done = true
      const id = mcp.toolCallId || mcp.tool_call_id || String(exec.execId || exec.exec_id || exec.id || randomUUID())
      const name = mcp.toolName || mcp.tool_name || mcp.name || 'tool'
      return [
        { type: 'tool_call', id, name, arguments: argsJson(mcp.args) },
        { type: 'done', finishReason: 'tool_calls' },
      ]
    }
    const reply = execClientReply(exec, this.tools)
    if (reply) {
      this.send?.(reply)
      return []
    }
    return []
  }
}

function usageOf(ended) {
  const input = Number(ended.inputTokens ?? ended.input_tokens)
  const output = Number(ended.outputTokens ?? ended.output_tokens)
  const cacheRead = Number(ended.cacheReadTokens ?? ended.cache_read_tokens)
  const cacheWrite = Number(ended.cacheWriteTokens ?? ended.cache_write_tokens)
  if (![input, output, cacheRead, cacheWrite].some((value) => Number.isFinite(value) && value > 0)) return undefined
  return {
    type: 'usage',
    inputTokens: Number.isFinite(input) ? input : 0,
    outputTokens: Number.isFinite(output) ? output : 0,
    ...(Number.isFinite(cacheRead) ? { cacheReadTokens: cacheRead } : {}),
    ...(Number.isFinite(cacheWrite) ? { cacheWriteTokens: cacheWrite } : {}),
  }
}

function argsJson(args) {
  if (args == null) return '{}'
  if (typeof args === 'string') return args
  return JSON.stringify(plainArgs(args))
}

function plainArgs(value) {
  if (Array.isArray(value)) return value.map(plainArgs)
  if (!value || typeof value !== 'object') return value
  if ('stringValue' in value || 'string_value' in value) return value.stringValue ?? value.string_value
  if ('numberValue' in value || 'number_value' in value) return value.numberValue ?? value.number_value
  if ('boolValue' in value || 'bool_value' in value) return value.boolValue ?? value.bool_value
  if ('nullValue' in value || 'null_value' in value) return null
  if (value.listValue || value.list_value) return (value.listValue?.values ?? value.list_value?.values ?? []).map(plainArgs)
  if (value.structValue || value.struct_value) return plainArgs(value.structValue?.fields ?? value.struct_value?.fields ?? {})
  const out = {}
  for (const [key, item] of Object.entries(value)) out[key] = plainArgs(item)
  return out
}
