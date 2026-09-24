/** Read compact canonical streams without exporting raw provider deltas. */
import {
  assistantStreamFirstTokenTime,
  lastAssistantStreamChunk,
  type AssistantStreamRecord,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'

export interface StreamSummary {
  firstTokenTime?: number
  usage?: TokenUsage
  outcome?: string
  errorCode?: string
}

export function summarizeStream(value: unknown): StreamSummary {
  if (!Array.isArray(value)) return {}
  try {
    const stream = value as AssistantStreamRecord[]
    const firstTokenTime = assistantStreamFirstTokenTime(stream)
    const usage = validUsage(lastAssistantStreamChunk(stream, 'usage')?.usage)
    const reason = lastAssistantStreamChunk(stream, 'finish')?.reason
    return {
      ...(firstTokenTime === undefined || !Number.isFinite(new Date(firstTokenTime).getTime()) ? {} : { firstTokenTime }),
      ...(usage === undefined ? {} : { usage }),
      ...(reason === undefined ? {} : { outcome: reason.kind }),
      ...((reason?.kind === 'error' || reason?.kind === 'aborted') && reason.failure.code !== undefined
        ? { errorCode: reason.failure.code } : {}),
    }
  } catch {
    // A deployment waterfall may remove stream members. Do not invent data
    // or let incomplete timing prevent the assembled message from exporting.
    return {}
  }
}

/** Partially redacted accounting must not become NaN or fabricated zero usage. */
export function validUsage(value: unknown): TokenUsage | undefined {
  if (value === null || typeof value !== 'object') return
  const usage = value as TokenUsage
  if (![usage.inputTokens, usage.outputTokens].every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0)) return
  if ([usage.cacheReadTokens, usage.cacheWriteTokens, usage.reasoningTokens]
    .some(n => n !== undefined && (typeof n !== 'number' || !Number.isFinite(n) || n < 0))) return
  return usage
}

export function addUsage(previous: TokenUsage | undefined, usage: TokenUsage): TokenUsage {
  return {
    inputTokens: (previous?.inputTokens ?? 0) + usage.inputTokens,
    outputTokens: (previous?.outputTokens ?? 0) + usage.outputTokens,
    ...Object.fromEntries((['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const)
      .filter(key => previous?.[key] !== undefined || usage[key] !== undefined)
      .map(key => [key, (previous?.[key] ?? 0) + (usage[key] ?? 0)])),
  }
}
