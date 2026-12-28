// Responses API reports cached reads inside input_tokens, not beside them.
export function usageOf(usage) {
  const inputTokens = usage?.input_tokens ?? 0
  const outputTokens = usage?.output_tokens ?? 0
  const reportedCacheRead = usage?.input_tokens_details?.cached_tokens
  const cacheReadTokens = Number.isFinite(reportedCacheRead) && reportedCacheRead >= 0 ? Math.min(reportedCacheRead, inputTokens) : undefined
  const cacheWriteTokens = usage?.input_tokens_details?.cache_write_tokens ?? 0
  return {
    inputTokens,
    outputTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    cacheWriteTokens: Math.min(cacheWriteTokens, Math.max(0, inputTokens - (cacheReadTokens ?? 0))),
  }
}
