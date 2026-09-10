/**
 * Stable trace identity and explicit W3C parent-context handling.
 *
 * The hash namespace is a durable wire contract: changing it would move an
 * already exported DSH turn to a different Langfuse trace. External parent
 * context is parsed locally instead of relying on a process-global OTel
 * propagator, which may be absent in embedded Cordis deployments.
 *
 * @module dsh-plugin-langfuse/identity
 */

import { createHash } from 'node:crypto'
import {
  ROOT_CONTEXT,
  TraceFlags,
  createTraceState,
  trace,
  type Context as OtelContext,
  type SpanContext,
} from '@opentelemetry/api'

const TURN_TRACE_ID_NAMESPACE = 'dsh-plugin-langfuse:turn-trace:v1'
const COMPACTION_TRACE_ID_NAMESPACE = 'dsh-plugin-langfuse:compaction-trace:v1'
const FEEDBACK_SCORE_ID_NAMESPACE = 'dsh-plugin-langfuse:feedback-score:v1'
const INVALID_TRACE_ID = '00000000000000000000000000000000'

/**
 * A valid, deliberately non-exported parent id used only to seed a chosen
 * Trace ID through the standard OTel API. It is scoped by Trace ID, so the
 * same value is safe across independent turns.
 */
export const SYNTHETIC_PARENT_SPAN_ID = '0000000000000001'

/** Canonical record attributes used as the per-turn W3C carrier. */
export const TRACEPARENT_ATTRIBUTE = 'traceparent'
export const TRACESTATE_ATTRIBUTE = 'tracestate'

/** Whether a turn joined an upstream trace or used its stable DSH identity. */
export type TurnTraceContextSource = 'external' | 'deterministic'

/** Parent context selected before the turn root span is created. */
export interface TurnParentContext {
  /** Context passed as the explicit parent to `Tracer.startSpan`. */
  parentContext: OtelContext
  /** The parent SpanContext carried by {@link parentContext}. */
  parentSpanContext: SpanContext
  /** Stable DSH identity, retained even when an upstream trace wins. */
  deterministicTraceId: string
  /** Actual Trace ID the new turn span will inherit. */
  traceId: string
  source: TurnTraceContextSource
  /** The supplied carrier was malformed or incomplete and was degraded safely. */
  invalidExternalContext: boolean
}

/** Parent context selected before a standalone compaction root is created. */
export type CompactionParentContext = TurnParentContext

/** Finish one versioned SHA-256 identity as a valid W3C 128-bit Trace ID. */
function finishTraceId(hash: ReturnType<typeof createHash>): string {
  const traceId = hash.digest('hex').slice(0, 32)
  // W3C forbids the all-zero Trace ID. The branch is astronomically unlikely,
  // but keeping it explicit makes every deterministic namespace valid.
  return traceId === INVALID_TRACE_ID ? `${traceId.slice(0, -1)}1` : traceId
}

/**
 * Derive the stable 128-bit Trace ID for one DSH turn.
 *
 * This algorithm is versioned and covered by fixed test vectors. Do not
 * change the namespace, separators, encoding, or truncation without a
 * deliberate identity-version migration.
 */
export function createDshTurnTraceId(dshSessionId: string, turn: number): string {
  if (typeof dshSessionId !== 'string' || dshSessionId.length === 0) {
    throw new Error('dsh-plugin-langfuse: dshSessionId must be non-empty')
  }
  if (!Number.isSafeInteger(turn) || turn < 0) {
    throw new Error(`dsh-plugin-langfuse: turn must be a non-negative safe integer, got ${String(turn)}`)
  }
  return finishTraceId(createHash('sha256')
    .update(TURN_TRACE_ID_NAMESPACE)
    .update('\0')
    .update(dshSessionId)
    .update('\0')
    .update(String(turn)))
}

/**
 * Derive the stable Trace ID for a standalone compaction transaction.
 * The opaque upstream compaction id is canonical across live capture and
 * `FEEDBACK_ONLY` replay, so it is the identity input rather than event seq.
 */
export function createDshCompactionTraceId(dshSessionId: string, compactionId: string): string {
  if (typeof dshSessionId !== 'string' || dshSessionId.length === 0) {
    throw new Error('dsh-plugin-langfuse: dshSessionId must be non-empty')
  }
  if (typeof compactionId !== 'string' || compactionId.length === 0) {
    throw new Error('dsh-plugin-langfuse: compactionId must be non-empty')
  }
  return finishTraceId(createHash('sha256')
    .update(COMPACTION_TRACE_ID_NAMESPACE)
    .update('\0')
    .update(dshSessionId)
    .update('\0')
    .update(compactionId))
}

/**
 * Derive the stable client-supplied Langfuse Score ID for one canonical
 * feedback event. The namespace and encoding are a durable 0.2.x wire
 * contract, just like {@link createDshTurnTraceId}.
 */
export function createDshFeedbackScoreId(dshSessionId: string, eventSeq: number, formatVersion?: number): string {
  if (typeof dshSessionId !== 'string' || dshSessionId.length === 0) {
    throw new Error('dsh-plugin-langfuse: dshSessionId must be non-empty')
  }
  if (!Number.isSafeInteger(eventSeq) || eventSeq < 0) {
    throw new Error(`dsh-plugin-langfuse: eventSeq must be a non-negative safe integer, got ${String(eventSeq)}`)
  }
  if (formatVersion !== undefined && (!Number.isSafeInteger(formatVersion) || formatVersion < 0)) {
    throw new Error('formatVersion must be a non-negative safe integer')
  }
  return createHash('sha256')
    .update(formatVersion === undefined ? FEEDBACK_SCORE_ID_NAMESPACE : `${FEEDBACK_SCORE_ID_NAMESPACE}:format:${formatVersion}`)
    .update('\0')
    .update(dshSessionId)
    .update('\0')
    .update(String(eventSeq))
    .digest('hex')
    .slice(0, 32)
}

/** One mutable rating per owning Session/message, independent of log positions. */
export function createDshMessageScoreId(dshSessionId: string, messageId: string): string {
  if (!dshSessionId || !messageId) throw new Error('message Score requires session and message identities')
  return createHash('sha256').update(JSON.stringify(['dsh-message-rating:v1', dshSessionId, messageId])).digest('hex').slice(0, 32)
}

/**
 * Parse one W3C `traceparent` plus optional `tracestate` into a remote parent.
 * Returns undefined for any invalid traceparent; callers decide the fallback.
 */
export function parseW3CTraceContext(traceparent: string, tracestate?: string): SpanContext | undefined {
  const value = traceparent.trim()
  const match = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/.exec(value)
  if (match === null) return undefined
  const [, version, traceId, spanId, flags, futureFields] = match
  if (version === 'ff' || traceId === INVALID_TRACE_ID || spanId === '0000000000000000') return undefined
  // Version 00 has a fixed width. Future versions may append fields that an
  // older implementation must ignore rather than reject.
  if (version === '00' && futureFields !== undefined) return undefined
  return {
    traceId,
    spanId,
    traceFlags: Number.parseInt(flags, 16),
    isRemote: true,
    ...tracestate === undefined || tracestate.length === 0
      ? {}
      : { traceState: createTraceState(tracestate) },
  }
}

/**
 * Resolve the explicit per-turn carrier, falling back to the stable DSH ID.
 * A malformed tracestate does not discard an otherwise valid traceparent;
 * non-string carrier values are considered invalid and reported to callers.
 */
export function createTurnParentContext(input: {
  dshSessionId: string
  turn: number
  traceparent?: string | number
  tracestate?: string | number
}): TurnParentContext {
  const deterministicTraceId = createDshTurnTraceId(input.dshSessionId, input.turn)
  return createParentContext(deterministicTraceId, input.traceparent, input.tracestate)
}

/** Resolve a standalone compaction's explicit carrier or deterministic root. */
export function createCompactionParentContext(input: {
  dshSessionId: string
  compactionId: string
  traceparent?: string | number
  tracestate?: string | number
}): CompactionParentContext {
  const deterministicTraceId = createDshCompactionTraceId(input.dshSessionId, input.compactionId)
  return createParentContext(deterministicTraceId, input.traceparent, input.tracestate)
}

/** Build one explicit parent context around a precomputed deterministic id. */
function createParentContext(
  deterministicTraceId: string,
  traceparent?: string | number,
  tracestate?: string | number,
): TurnParentContext {
  const external = typeof traceparent === 'string'
    ? parseW3CTraceContext(
        traceparent,
        typeof tracestate === 'string' ? tracestate : undefined,
      )
    : undefined
  const invalidExternalContext = traceparent !== undefined || tracestate !== undefined
    ? external === undefined || (tracestate !== undefined && typeof tracestate !== 'string')
    : false
  const parentSpanContext: SpanContext = external ?? {
    traceId: deterministicTraceId,
    spanId: SYNTHETIC_PARENT_SPAN_ID,
    traceFlags: TraceFlags.SAMPLED,
    isRemote: true,
  }
  return {
    parentContext: trace.setSpanContext(ROOT_CONTEXT, parentSpanContext),
    parentSpanContext,
    deterministicTraceId,
    traceId: parentSpanContext.traceId,
    source: external === undefined ? 'deterministic' : 'external',
    invalidExternalContext,
  }
}
