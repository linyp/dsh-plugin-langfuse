/**
 * Folding-projection unit tier: feed scripted seam records through the REAL
 * OTel SDK (BasicTracerProvider → SimpleSpanProcessor → InMemorySpanExporter)
 * and assert the produced span tree — structure, parentage, GenAI/Langfuse
 * attributes, and record-time (not wall-clock) timestamps.
 */

import { beforeEach, describe, expect, it } from 'vitest'
import { SpanStatusCode, TraceFlags } from '@opentelemetry/api'
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace-base'
import { createDeveloperMessage, createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionTelemetryRecord } from '@deepseek-ai/dsh-session-telemetry'
import {
  createDshCompactionTraceId,
  createDshTurnTraceId,
  SYNTHETIC_PARENT_SPAN_ID,
} from '../src/identity.ts'
import { SessionSpanFolder } from '../src/projection.ts'

const SESSION_ID = 'ses-test-1'

/** Build one ledger record the way the seam's capture coordinator does. */
function ledger(type: string, seq: number, time: number, body: unknown, severity: 'info' | 'warn' | 'error' = 'info', extraAttributes: Record<string, string | number> = {}): SessionTelemetryRecord {
  return {
    channel: 'ledger',
    time,
    severity,
    attributes: { 'session.id': SESSION_ID, 'event.type': type, 'event.seq': seq, ...extraAttributes },
    body,
  }
}

/** Convert a ReadableSpan HrTime tuple to epoch milliseconds. */
function millis(time: [number, number]): number {
  return time[0] * 1_000 + time[1] / 1_000_000
}

const HEADER = { header: { config: { provider: 'deepseek', model: 'deepseek-chat' } }, reason: 'initial' }

describe('SessionSpanFolder', () => {
  let exporter: InMemorySpanExporter
  let folder: SessionSpanFolder

  beforeEach(() => {
    exporter = new InMemorySpanExporter()
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    })
    folder = new SessionSpanFolder(provider.getTracer('test'))
  })

  function spansByName(): Map<string, ReadableSpan> {
    return new Map(exporter.getFinishedSpans().map(span => [span.name, span]))
  }

  it.each([
    { content: [], isError: false },
    { content: [], isError: true },
    { content: [{ type: 'text' as const, text: 'first' }, { type: 'text' as const, text: 'second' }], isError: false },
  ])('settles a V4 tool message at its result time with payload %j', ({ content, isError }) => {
    folder.fold(ledger('turn/start', 0, 1000, { turn: 1 }))
    folder.fold(ledger('tool/call', 1, 1010, { turn: 1, step: 1, callId: 'v4-call', name: 'probe', arguments: '{}' }))
    folder.fold(ledger('tool/result', 2, 1020, { turn: 1, step: 1,
      message: createToolResultMessage({ callId: ToolCallId('v4-call'), content, isError }),
    }))
    const tool = spansByName().get('tool probe')!
    expect(tool).toBeDefined()
    expect(millis(tool.endTime)).toBe(1020)
    expect(JSON.parse(String(tool.attributes['langfuse.observation.output']))).toEqual(content)
    expect(tool.attributes['dsh.tool.outcome']).toBe(isError ? 'error' : 'success')
    expect(tool.status.code).toBe(isError ? SpanStatusCode.ERROR : SpanStatusCode.UNSET)
    folder.fold(ledger('turn/end', 3, 1100, { turn: 1, reason: { kind: 'completed' } }))
    expect(exporter.getFinishedSpans().filter(span => span.name === 'tool probe')).toHaveLength(1)
  })

  it('retains V4 developer events without exporting their content or tool definitions', () => {
    folder.fold(ledger('turn/start', 0, 1000, { turn: 1 }))
    folder.fold(ledger('step/start', 1, 1010, { turn: 1, step: 1 }))
    for (const [index, type] of (['tool-addition', 'tool-removal'] as const).entries()) {
      folder.fold(ledger('developer/message', index + 2, 1020 + index, { turn: 1, step: 1,
        message: createDeveloperMessage({ source: { kind: 'user' }, content: [{ type, toolName: 'private-tool-name' }] }),
      }))
    }
    folder.fold(ledger('step/end', 4, 1050, { turn: 1, step: 1 }))
    folder.fold(ledger('turn/end', 5, 1100, { turn: 1, reason: { kind: 'completed' } }))
    const turn = spansByName().get('turn 1')!
    expect(turn.events.filter(event => event.name === 'developer/message')).toHaveLength(2)
    expect(JSON.stringify({ attributes: turn.attributes, events: turn.events })).not.toContain('private-tool-name')
  })

  it('folds one turn into a turn/generation/tool span tree with record-time stamps', () => {
    folder.fold(ledger('request/header', 1, 1_000, HEADER))
    folder.fold(ledger('turn/start', 2, 1_010, { turn: 1 }))
    folder.fold(ledger('user/message', 3, 1_020, { role: 'user', content: [{ type: 'text', text: 'run the tests' }] }))
    folder.fold(ledger('step/start', 4, 1_030, { turn: 1, step: 0 }))
    folder.fold(ledger('assistant/message', 6, 2_000, {
      turn: 1,
      step: 0,
      message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      stream: [{ type: 'text-chunks', time0: 1500, index: 0, dt: [], texts: ['done'] }],
      usage: { inputTokens: 11, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 3 },
    }))
    folder.fold(ledger('tool/call', 7, 2_010, { turn: 1, step: 0, callId: 'call-1', name: 'bash', arguments: '{"command":"true"}' }))
    folder.fold(ledger('step/end', 8, 2_020, { turn: 1, step: 0 }))
    folder.fold(ledger('tool/result', 9, 2_500, {
      turn: 1,
      step: 0,
      message: createToolResultMessage({ callId: ToolCallId('call-1'), content: [{ type: 'text', text: 'ok' }], isError: false }),
    }))
    folder.fold(ledger('turn/end', 10, 3_000, { turn: 1, reason: { kind: 'completed' } }))

    const spans = spansByName()
    expect([...spans.keys()].sort()).toEqual(['step 0', 'tool bash', 'turn 1'])

    const turn = spans.get('turn 1')!
    expect(turn.spanContext().traceId).toBe(createDshTurnTraceId(SESSION_ID, 1))
    expect(turn.parentSpanContext).toMatchObject({
      traceId: createDshTurnTraceId(SESSION_ID, 1),
      spanId: SYNTHETIC_PARENT_SPAN_ID,
      traceFlags: TraceFlags.SAMPLED,
    })
    expect(turn.attributes['langfuse.session.id']).toBe(SESSION_ID)
    expect(turn.attributes['dsh.session.id']).toBe(SESSION_ID)
    expect(turn.attributes['dsh.trace.deterministic_id']).toBe(createDshTurnTraceId(SESSION_ID, 1))
    expect(turn.attributes['dsh.trace.logical_root']).toBe(true)
    expect(turn.attributes['langfuse.internal.is_app_root']).toBe(true)
    expect(turn.attributes['langfuse.trace.metadata.dsh_deterministic_trace_id']).toBe(createDshTurnTraceId(SESSION_ID, 1))
    expect(turn.attributes['langfuse.observation.input']).toContain('run the tests')
    expect(turn.attributes['langfuse.observation.output']).toContain('done')
    // Deprecated aliases remain while trace-level evaluators migrate to the
    // v4 root-observation contract.
    expect(turn.attributes['langfuse.trace.input']).toContain('run the tests')
    expect(turn.attributes['langfuse.trace.output']).toContain('done')
    expect(turn.attributes['dsh.turn.end_reason']).toContain('completed')
    expect(millis(turn.startTime)).toBe(1_010)
    expect(millis(turn.endTime)).toBe(3_000)

    const step = spans.get('step 0')!
    expect(step.parentSpanContext?.spanId).toBe(turn.spanContext().spanId)
    expect(step.attributes['langfuse.observation.type']).toBe('generation')
    // Langfuse v4 filters and aggregates per observation, so identity rides
    // every span, not only the trace root.
    expect(step.attributes['langfuse.session.id']).toBe(SESSION_ID)
    expect(step.attributes['langfuse.trace.metadata.dsh_deterministic_trace_id']).toBe(createDshTurnTraceId(SESSION_ID, 1))
    expect(step.attributes['gen_ai.request.model']).toBe('deepseek-chat')
    expect(step.attributes['gen_ai.provider.name']).toBe('deepseek')
    expect(step.attributes['gen_ai.usage.input_tokens']).toBe(16)
    expect(step.attributes['gen_ai.usage.output_tokens']).toBe(3)
    expect(step.attributes['gen_ai.usage.cache_read.input_tokens']).toBe(2)
    expect(step.attributes['gen_ai.usage.cache_creation.input_tokens']).toBe(3)
    expect(step.attributes['langfuse.observation.completion_start_time']).toBe(new Date(1_500).toISOString())
    expect(step.attributes['langfuse.observation.output']).toContain('done')
    expect(step.attributes['dsh.assistant.interrupted']).toBeUndefined()
    expect(millis(step.startTime)).toBe(1_030)
    expect(millis(step.endTime)).toBe(2_020)

    // A step is one model request plus the tools it calls, so the tool span
    // nests under its requesting step's generation span.
    const tool = spans.get('tool bash')!
    expect(tool.parentSpanContext?.spanId).toBe(step.spanContext().spanId)
    expect(tool.attributes['langfuse.observation.type']).toBe('tool')
    expect(tool.attributes['langfuse.session.id']).toBe(SESSION_ID)
    expect(tool.attributes['langfuse.trace.metadata.dsh_deterministic_trace_id']).toBe(createDshTurnTraceId(SESSION_ID, 1))
    expect(tool.attributes['gen_ai.tool.name']).toBe('bash')
    expect(tool.attributes['gen_ai.tool.call.id']).toBe('call-1')
    expect(tool.attributes['langfuse.observation.output']).toContain('ok')
    expect(millis(tool.endTime)).toBe(2_500)
  })

  it('maps pre-mapped error severity onto span status, never re-deriving event semantics', () => {
    folder.fold(ledger('turn/start', 1, 1_000, { turn: 1 }))
    folder.fold(ledger('tool/call', 2, 1_010, { turn: 1, step: 0, callId: 'call-1', name: 'bash', arguments: '{}' }))
    folder.fold(ledger('tool/result', 3, 1_020, {
      turn: 1,
      step: 0,
      message: createToolResultMessage({ callId: ToolCallId('call-1'), content: [], isError: true }),
    }, 'error'))
    folder.fold(ledger('turn/end', 4, 1_030, { turn: 1, reason: { kind: 'error' } }, 'error'))

    const spans = spansByName()
    expect(spans.get('tool bash')!.status.code).toBe(SpanStatusCode.ERROR)
    expect(spans.get('turn 1')!.status.code).toBe(SpanStatusCode.ERROR)
    // No step/start was folded, so the tool span falls back to the turn parent.
    expect(spans.get('tool bash')!.parentSpanContext?.spanId).toBe(spans.get('turn 1')!.spanContext().spanId)
  })

  it('preserves interrupted assistant output as a non-error partial completion', () => {
    folder.fold(ledger('turn/start', 1, 1_000, { turn: 1 }))
    folder.fold(ledger('step/start', 2, 1_010, { turn: 1, step: 0 }))
    folder.fold(ledger('assistant/message', 3, 1_020, {
      turn: 1,
      step: 0,
      message: { role: 'assistant', content: [{ type: 'text', text: 'partial answer' }] },
      interrupted: true,
    }))
    folder.fold(ledger('step/end', 4, 1_030, { turn: 1, step: 0 }))
    folder.fold(ledger('turn/end', 5, 1_040, { turn: 1, reason: { kind: 'interrupted' } }))

    const spans = spansByName()
    const step = spans.get('step 0')!
    const turn = spans.get('turn 1')!
    expect(step.attributes['langfuse.observation.output']).toContain('partial answer')
    expect(turn.attributes['langfuse.observation.output']).toContain('partial answer')
    expect(step.attributes['dsh.assistant.interrupted']).toBe(true)
    expect(turn.attributes['dsh.assistant.interrupted']).toBe(true)
    expect(turn.attributes['dsh.turn.end_reason']).toContain('interrupted')
    expect(step.status.code).toBe(SpanStatusCode.UNSET)
    expect(turn.status.code).toBe(SpanStatusCode.UNSET)
  })

  it('keeps the latest assistant message as the root observation output', () => {
    folder.fold(ledger('turn/start', 1, 1_000, { turn: 1 }))
    folder.fold(ledger('step/start', 2, 1_010, { turn: 1, step: 0 }))
    folder.fold(ledger('assistant/message', 3, 1_020, {
      turn: 1,
      step: 0,
      message: { role: 'assistant', content: [{ type: 'text', text: 'intermediate' }] },
    }))
    folder.fold(ledger('step/end', 4, 1_030, { turn: 1, step: 0 }))
    folder.fold(ledger('step/start', 5, 1_040, { turn: 1, step: 1 }))
    folder.fold(ledger('assistant/message', 6, 1_050, {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }] },
    }))
    folder.fold(ledger('step/end', 7, 1_060, { turn: 1, step: 1 }))
    folder.fold(ledger('turn/end', 8, 1_070, { turn: 1, reason: { kind: 'completed' } }))

    const spans = spansByName()
    expect(spans.get('step 0')!.attributes['langfuse.observation.output']).toContain('intermediate')
    expect(spans.get('step 1')!.attributes['langfuse.observation.output']).toContain('final answer')
    expect(spans.get('turn 1')!.attributes['langfuse.observation.output']).toContain('final answer')
    expect(spans.get('turn 1')!.attributes['langfuse.trace.output']).toContain('final answer')
  })

  it('stamps model identity from a request/header appended inside its own step', () => {
    // The real loop appends request/header AFTER step/start (inside the
    // step, before dispatch), so the first step must receive the model
    // attributes retroactively rather than from a pre-seeded snapshot.
    folder.fold(ledger('turn/start', 1, 1_000, { turn: 1 }))
    folder.fold(ledger('step/start', 2, 1_010, { turn: 1, step: 1 }))
    folder.fold(ledger('request/header', 3, 1_020, HEADER))
    folder.fold(ledger('step/end', 4, 1_030, { turn: 1, step: 1 }))
    folder.fold(ledger('turn/end', 5, 1_040, { turn: 1, reason: { kind: 'completed' } }))

    const step = spansByName().get('step 1')!
    expect(step.attributes['gen_ai.request.model']).toBe('deepseek-chat')
    expect(step.attributes['gen_ai.provider.name']).toBe('deepseek')
  })

  it('treats seq gaps as routine: a step with no chunk record still folds cleanly', () => {
    folder.fold(ledger('turn/start', 1, 1_000, { turn: 1 }))
    folder.fold(ledger('step/start', 4, 1_010, { turn: 1, step: 0 }))
    folder.fold(ledger('step/end', 9, 1_020, { turn: 1, step: 0 }))
    folder.fold(ledger('turn/end', 12, 1_030, { turn: 1, reason: { kind: 'completed' } }))

    const step = spansByName().get('step 0')!
    expect(step.attributes['langfuse.observation.completion_start_time']).toBeUndefined()
    expect(millis(step.endTime)).toBe(1_020)
  })

  it('force-ends open spans on the shutdown sweep and marks them', () => {
    folder.fold(ledger('turn/start', 1, 1_000, { turn: 1 }))
    folder.fold(ledger('step/start', 2, 1_010, { turn: 1, step: 0 }))
    expect(exporter.getFinishedSpans()).toHaveLength(0)

    folder.endAll(5_000)
    const spans = spansByName()
    expect(spans.get('turn 1')!.attributes['dsh.force_ended']).toBe(true)
    expect(spans.get('step 0')!.attributes['dsh.force_ended']).toBe(true)
    expect(millis(spans.get('turn 1')!.endTime)).toBe(5_000)
  })

  it('closes a still-open turn when the next turn/start arrives', () => {
    folder.fold(ledger('turn/start', 1, 1_000, { turn: 1 }))
    folder.fold(ledger('turn/start', 5, 2_000, { turn: 2 }))
    folder.fold(ledger('turn/end', 8, 3_000, { turn: 2, reason: { kind: 'completed' } }))

    const spans = spansByName()
    expect(spans.get('turn 1')!.attributes['dsh.force_ended']).toBe(true)
    expect(millis(spans.get('turn 1')!.endTime)).toBe(2_000)
    expect(spans.get('turn 2')!.attributes['dsh.force_ended']).toBeUndefined()
  })

  it('folds an owned compaction into one generation beneath its turn', () => {
    folder.fold(ledger('turn/start', 1, 1_000, { turn: 1 }))
    folder.fold(ledger('user/message', 2, 1_010, {
      role: 'user',
      content: [{ type: 'text', text: 'original human prompt' }],
      source: { kind: 'user' },
    }))
    folder.fold(ledger('compaction/start', 3, 1_100, {
      compactionId: 'cmp-1',
      sourceCommandId: 'cmd-1',
      turn: 1,
    }))
    folder.fold(ledger('compaction/summary', 4, 1_500, {
      compactionId: 'cmp-1',
      sourceCommandId: 'cmd-1',
      summary: 'The compacted context',
      shadowedRange: { start: 10, end: 14 },
      shadowedSeqs: [10, 11, 12, 13, 14],
      shadowedTokenCount: 8_000,
      provider: 'anthropic',
      model: 'claude-sonnet',
      maxTokens: 2_048,
      usage: { inputTokens: 100, outputTokens: 12 },
      rawOutput: 'must-never-be-exported',
    }))
    folder.fold(ledger('user/message', 5, 1_510, {
      role: 'user',
      content: [{ type: 'text', text: 'compacted checkpoint replacement' }],
      source: { kind: 'plugin', plugin: 'compact', compactionId: 'cmp-1' },
    }))
    folder.fold(ledger('compaction/end', 6, 1_600, {
      compactionId: 'cmp-1',
      sourceCommandId: 'cmd-1',
      turn: 1,
    }))
    folder.fold(ledger('turn/end', 7, 2_000, { turn: 1, reason: { kind: 'completed' } }))

    const spans = spansByName()
    const turn = spans.get('turn 1')!
    const compaction = spans.get('compaction')!
    expect(compaction.spanContext().traceId).toBe(turn.spanContext().traceId)
    expect(compaction.parentSpanContext?.spanId).toBe(turn.spanContext().spanId)
    expect(compaction.attributes['dsh.session.id']).toBeUndefined()
    expect(compaction.attributes).toMatchObject({
      'langfuse.observation.type': 'generation',
      'dsh.compaction.id': 'cmp-1',
      'dsh.compaction.source_command_id': 'cmd-1',
      'dsh.compaction.duration_scope': 'transaction',
      'dsh.compaction.summary_seen': true,
      'dsh.compaction.shadowed_seq_start': 10,
      'dsh.compaction.shadowed_seq_end': 14,
      'dsh.compaction.shadowed_event_count': 5,
      'dsh.compaction.shadowed_token_count': 8_000,
      'gen_ai.provider.name': 'anthropic',
      'gen_ai.request.model': 'claude-sonnet',
      'gen_ai.request.max_tokens': 2_048,
      'gen_ai.usage.input_tokens': 100,
      'gen_ai.usage.output_tokens': 12,
    })
    expect(compaction.attributes['langfuse.observation.output']).toContain('The compacted context')
    expect(compaction.attributes['langfuse.observation.input']).not.toContain('shadowedSeqs')
    expect(JSON.stringify(compaction.attributes)).not.toContain('must-never-be-exported')
    expect(millis(compaction.startTime)).toBe(1_100)
    expect(millis(compaction.endTime)).toBe(1_600)
    expect(compaction.status.code).toBe(SpanStatusCode.UNSET)
    expect(turn.attributes['langfuse.observation.input']).toContain('original human prompt')
    expect(turn.attributes['langfuse.observation.input']).not.toContain('compacted checkpoint replacement')
  })

  it('gives an ownerless compaction a stable standalone trace identity', () => {
    folder.fold(ledger('compaction/start', 1, 1_000, {
      compactionId: 'cmp-standalone',
      turn: null,
    }, 'info', {
      'langfuse.session.id': 'host-session',
      'langfuse.user.id': 'host-user',
    }))
    folder.fold(ledger('compaction/summary', 2, 1_100, {
      compactionId: 'cmp-standalone',
      summary: 'standalone summary',
      shadowedRange: { start: 1, end: 3 },
      shadowedSeqs: [1, 2, 3],
      shadowedTokenCount: 900,
      provider: 'deepseek',
      model: 'deepseek-chat',
    }))
    folder.fold(ledger('compaction/end', 3, 1_200, {
      compactionId: 'cmp-standalone',
      turn: null,
    }))

    const compaction = spansByName().get('compaction')!
    const traceId = createDshCompactionTraceId(SESSION_ID, 'cmp-standalone')
    expect(compaction.spanContext().traceId).toBe(traceId)
    expect(compaction.parentSpanContext).toMatchObject({
      traceId,
      spanId: SYNTHETIC_PARENT_SPAN_ID,
      traceFlags: TraceFlags.SAMPLED,
    })
    expect(compaction.attributes).toMatchObject({
      'langfuse.session.id': 'host-session',
      'langfuse.user.id': 'host-user',
      'dsh.session.id': SESSION_ID,
      'dsh.trace.deterministic_id': traceId,
      'dsh.trace.logical_root': true,
      'langfuse.internal.is_app_root': true,
      'langfuse.trace.name': 'dsh compaction',
    })
    expect(compaction.attributes['dsh.compaction.orphaned_owner']).toBeUndefined()
  })

  it('surfaces incomplete, orphaned, malformed, and prune compaction states', () => {
    folder.fold(ledger('turn/start', 1, 1_000, { turn: 1 }))
    folder.fold(ledger('compaction/summary', 2, 1_010, {
      compactionId: 'missing-start',
      summary: 'not promoted to a fabricated span',
      shadowedRange: { start: 1, end: 1 },
      shadowedSeqs: [1],
      shadowedTokenCount: 10,
      provider: 'deepseek',
      model: 'deepseek-chat',
    }))
    folder.fold(ledger('compaction/prune', 3, 1_020, {
      shadowedRange: { start: 2, end: 4 },
      shadowedSeqs: [2, 3, 4],
      shadowedTokenCount: 300,
    }))
    folder.fold(ledger('compaction/start', 4, 1_030, {
      compactionId: 'cmp-orphan',
      turn: 99,
    }))
    folder.fold(ledger('compaction/end', 5, 1_040, {
      compactionId: 'cmp-orphan',
      turn: 99,
    }))
    folder.fold(ledger('turn/end', 6, 1_050, { turn: 1, reason: { kind: 'completed' } }))

    const spans = spansByName()
    const turn = spans.get('turn 1')!
    expect(turn.events).toContainEqual(expect.objectContaining({ name: 'compaction/summary' }))
    expect(turn.events).toContainEqual(expect.objectContaining({
      name: 'compaction/prune',
      attributes: expect.objectContaining({
        'dsh.compaction.shadowed_event_count': 3,
        'dsh.compaction.shadowed_token_count': 300,
      }),
    }))
    const compaction = spans.get('compaction')!
    expect(compaction.attributes['dsh.compaction.orphaned_owner']).toBe(true)
    expect(compaction.attributes['dsh.compaction.summary_seen']).toBe(false)
    expect(compaction.status.code).toBe(SpanStatusCode.ERROR)
    expect(compaction.attributes['dsh.compaction.error']).toContain('before compaction/summary')
  })

  it('force-ends an open compaction before its parent turn', () => {
    folder.fold(ledger('turn/start', 1, 1_000, { turn: 1 }))
    folder.fold(ledger('compaction/start', 2, 1_010, { compactionId: 'cmp-open', turn: 1 }))
    folder.endAll(5_000)

    const spans = spansByName()
    const compaction = spans.get('compaction')!
    const turn = spans.get('turn 1')!
    expect(compaction.attributes['dsh.force_ended']).toBe(true)
    expect(compaction.status.code).toBe(SpanStatusCode.ERROR)
    expect(millis(compaction.endTime)).toBe(5_000)
    expect(millis(turn.endTime)).toBe(5_000)
  })

  it('deduplicates the same open id and force-closes a conflicting lifecycle', () => {
    folder.fold(ledger('turn/start', 1, 1_000, { turn: 1 }))
    folder.fold(ledger('compaction/start', 2, 1_010, { compactionId: 'cmp-first', turn: 1 }))
    folder.fold(ledger('compaction/start', 3, 1_020, { compactionId: 'cmp-first', turn: 1 }))
    folder.fold(ledger('compaction/start', 4, 1_030, { compactionId: 'cmp-second', turn: 1 }))
    folder.fold(ledger('compaction/end', 5, 1_040, {
      compactionId: 'cmp-second',
      turn: 1,
      error: 'provider rejected the request',
    }))
    folder.fold(ledger('turn/end', 6, 1_050, { turn: 1, reason: { kind: 'completed' } }))

    const compactions = exporter.getFinishedSpans().filter(span => span.name === 'compaction')
    expect(compactions).toHaveLength(2)
    const first = compactions.find(span => span.attributes['dsh.compaction.id'] === 'cmp-first')!
    const second = compactions.find(span => span.attributes['dsh.compaction.id'] === 'cmp-second')!
    expect(first.events.map(event => event.name)).toContain('compaction/start.duplicate')
    expect(first.attributes['dsh.force_ended']).toBe(true)
    expect(millis(first.endTime)).toBe(1_030)
    expect(second.status.code).toBe(SpanStatusCode.ERROR)
    expect(second.attributes['dsh.compaction.error']).toContain('provider rejected the request')
    expect(second.attributes['dsh.force_ended']).toBeUndefined()
  })

  it('lands unknown event types as span events on the open turn', () => {
    folder.fold(ledger('turn/start', 1, 1_000, { turn: 1 }))
    folder.fold(ledger('todo/write', 2, 1_010, { todos: [] }))
    folder.fold(ledger('turn/end', 3, 1_020, { turn: 1, reason: { kind: 'completed' } }))

    const turn = spansByName().get('turn 1')!
    expect(turn.events.map(event => event.name)).toContain('todo/write')
  })

  it('sweeps one session on its ops shutdown record without touching others', () => {
    folder.fold(ledger('turn/start', 1, 1_000, { turn: 1 }))
    folder.fold({
      channel: 'ops',
      time: 2_000,
      severity: 'info',
      attributes: { 'telemetry.op': 'shutdown', 'session.id': SESSION_ID },
      body: {},
    })
    expect(spansByName().get('turn 1')!.attributes['dsh.force_ended']).toBe(true)
  })

  it('stamps configured correlation identity on every span, keeping dsh.session.id on the root', () => {
    const correlatedExporter = new InMemorySpanExporter()
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(correlatedExporter)],
    })
    const correlated = new SessionSpanFolder(provider.getTracer('test'), {
      correlation: { userId: 'host-user-42', sessionId: 'host-conversation-789' },
    })
    correlated.fold(ledger('turn/start', 1, 1_000, { turn: 1 }))
    correlated.fold(ledger('step/start', 2, 1_010, { turn: 1, step: 0 }))
    correlated.fold(ledger('tool/call', 3, 1_020, { turn: 1, step: 0, callId: 'call-1', name: 'bash', arguments: '{}' }))
    correlated.fold(ledger('tool/result', 4, 1_030, {
      turn: 1,
      step: 0,
      message: createToolResultMessage({ callId: ToolCallId('call-1'), content: [], isError: false }),
    }))
    correlated.fold(ledger('step/end', 5, 1_040, { turn: 1, step: 0 }))
    correlated.fold(ledger('turn/end', 6, 1_050, { turn: 1, reason: { kind: 'completed' } }))

    const spans = new Map(correlatedExporter.getFinishedSpans().map(span => [span.name, span]))
    const turn = spans.get('turn 1')!
    expect(turn.attributes['langfuse.session.id']).toBe('host-conversation-789')
    expect(turn.attributes['langfuse.user.id']).toBe('host-user-42')
    expect(turn.attributes['dsh.session.id']).toBe(SESSION_ID)
    // Identity rides child observations for v4 per-observation queries; the
    // diagnostic dsh.session.id pointer stays root-only.
    for (const name of ['step 0', 'tool bash']) {
      const span = spans.get(name)!
      expect(span.attributes['langfuse.session.id']).toBe('host-conversation-789')
      expect(span.attributes['langfuse.user.id']).toBe('host-user-42')
      expect(span.attributes['dsh.session.id']).toBeUndefined()
    }
  })

  it('locks identity at turn/start: dynamic attributes there win, later ones are ignored', () => {
    const correlatedExporter = new InMemorySpanExporter()
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(correlatedExporter)],
    })
    const correlated = new SessionSpanFolder(provider.getTracer('test'), {
      correlation: { userId: 'config-user', sessionId: 'config-session' },
    })
    // A deployment waterfall listener injected dynamic identity onto the
    // turn/start record; it outranks the static config for this turn.
    correlated.fold(ledger('turn/start', 1, 1_000, { turn: 1 }, 'info', {
      'langfuse.user.id': 'dynamic-user',
      'langfuse.session.id': 'dynamic-session',
    }))
    // Identity attributes on any later record must not reopen the snapshot.
    correlated.fold(ledger('step/start', 2, 1_010, { turn: 1, step: 0 }, 'info', {
      'langfuse.user.id': 'late-user',
      'langfuse.session.id': 'late-session',
    }))
    correlated.fold(ledger('step/end', 3, 1_020, { turn: 1, step: 0 }))
    correlated.fold(ledger('turn/end', 4, 1_030, { turn: 1, reason: { kind: 'completed' } }))
    // The next turn carries no dynamic identity, so the static config resumes.
    correlated.fold(ledger('turn/start', 5, 2_000, { turn: 2 }))
    correlated.fold(ledger('turn/end', 6, 2_010, { turn: 2, reason: { kind: 'completed' } }))

    const spans = new Map(correlatedExporter.getFinishedSpans().map(span => [span.name, span]))
    expect(spans.get('turn 1')!.attributes['langfuse.session.id']).toBe('dynamic-session')
    expect(spans.get('turn 1')!.attributes['langfuse.user.id']).toBe('dynamic-user')
    expect(spans.get('step 0')!.attributes['langfuse.session.id']).toBe('dynamic-session')
    expect(spans.get('step 0')!.attributes['langfuse.user.id']).toBe('dynamic-user')
    expect(spans.get('turn 2')!.attributes['langfuse.session.id']).toBe('config-session')
    expect(spans.get('turn 2')!.attributes['langfuse.user.id']).toBe('config-user')
  })

  it('joins an external per-turn W3C parent while preserving DSH logical identity', () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736'
    const parentSpanId = '00f067aa0ba902b7'
    const secondTraceId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const secondParentSpanId = 'bbbbbbbbbbbbbbbb'
    folder.fold(ledger('turn/start', 1, 1_000, { turn: 1 }, 'info', {
      traceparent: `00-${traceId}-${parentSpanId}-01`,
      tracestate: 'vendor=value',
    }))
    folder.fold(ledger('step/start', 2, 1_010, { turn: 1, step: 0 }))
    folder.fold(ledger('step/end', 3, 1_020, { turn: 1, step: 0 }))
    folder.fold(ledger('turn/end', 4, 1_030, { turn: 1, reason: { kind: 'completed' } }))
    // The same long-lived receiver can join a different host parent for the
    // next turn without inheriting the previous turn's process-local state.
    folder.fold(ledger('turn/start', 5, 2_000, { turn: 2 }, 'info', {
      traceparent: `00-${secondTraceId}-${secondParentSpanId}-01`,
    }))
    folder.fold(ledger('turn/end', 6, 2_010, { turn: 2, reason: { kind: 'completed' } }))

    const spans = spansByName()
    const turn = spans.get('turn 1')!
    expect(turn.spanContext().traceId).toBe(traceId)
    expect(turn.parentSpanContext).toMatchObject({
      traceId,
      spanId: parentSpanId,
      traceFlags: TraceFlags.SAMPLED,
      isRemote: true,
    })
    expect(turn.parentSpanContext?.traceState?.serialize()).toBe('vendor=value')
    expect(turn.attributes['dsh.trace.deterministic_id']).toBe(createDshTurnTraceId(SESSION_ID, 1))
    expect(turn.attributes['langfuse.trace.metadata.dsh_deterministic_trace_id']).toBe(createDshTurnTraceId(SESSION_ID, 1))
    expect(spans.get('step 0')!.spanContext().traceId).toBe(traceId)
    expect(spans.get('step 0')!.parentSpanContext?.spanId).toBe(turn.spanContext().spanId)
    expect(spans.get('step 0')!.attributes['langfuse.trace.metadata.dsh_deterministic_trace_id'])
      .toBe(createDshTurnTraceId(SESSION_ID, 1))
    const secondTurn = spans.get('turn 2')!
    expect(secondTurn.spanContext().traceId).toBe(secondTraceId)
    expect(secondTurn.parentSpanContext?.spanId).toBe(secondParentSpanId)
    expect(secondTurn.attributes['dsh.trace.deterministic_id']).toBe(createDshTurnTraceId(SESSION_ID, 2))
  })

  it('clips oversized payloads at the configured attribute budget', () => {
    const clippedExporter = new InMemorySpanExporter()
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(clippedExporter)],
    })
    const small = new SessionSpanFolder(provider.getTracer('test'), { maxAttributeChars: 64 })
    small.fold(ledger('turn/start', 1, 1_000, { turn: 1 }))
    small.fold(ledger('tool/call', 2, 1_010, { turn: 1, step: 0, callId: 'call-1', name: 'bash', arguments: 'x'.repeat(500) }))
    small.fold(ledger('tool/result', 3, 1_020, {
      turn: 1,
      step: 0,
      message: createToolResultMessage({ callId: ToolCallId('call-1'), content: [{ type: 'text', text: 'y'.repeat(500) }], isError: false }),
    }))
    small.fold(ledger('turn/end', 4, 1_030, { turn: 1, reason: { kind: 'completed' } }))

    const tool = clippedExporter.getFinishedSpans().find(span => span.name === 'tool bash')!
    const input = tool.attributes['langfuse.observation.input'] as string
    const output = tool.attributes['langfuse.observation.output'] as string
    for (const clipped of [input, output]) {
      expect(clipped.endsWith('…[clipped]')).toBe(true)
      expect(clipped.length).toBe(64 + '…[clipped]'.length)
    }
  })

  it('marks the open turn when an agent-error ops record arrives', () => {
    folder.fold(ledger('turn/start', 1, 1_000, { turn: 1 }))
    folder.fold({
      channel: 'ops',
      time: 1_010,
      severity: 'error',
      attributes: {
        'telemetry.op': 'agent-error',
        'session.id': SESSION_ID,
        'error.name': 'TypeError',
      },
      body: { name: 'TypeError', message: 'adapter exploded' },
    })
    folder.fold(ledger('turn/end', 2, 1_020, { turn: 1, reason: { kind: 'error' } }, 'error'))

    const turn = spansByName().get('turn 1')!
    expect(turn.status.code).toBe(SpanStatusCode.ERROR)
    expect(turn.events).toContainEqual(expect.objectContaining({
      name: 'agent-error',
      attributes: { 'error.name': 'TypeError' },
    }))
  })

  it('stitches every child turn to the completed parent boundary and preserves lineage on resume', () => {
    const parentId = 'parent-session'
    const childId = 'child-session'
    folder.fold(ledger('turn/start', 1, 1_000, { turn: 1 }, 'info', { 'session.id': parentId }))
    folder.fold(ledger('turn/end', 5, 1_100, { turn: 1, reason: { kind: 'completed' } }, 'info', { 'session.id': parentId }))

    const childLineage = {
      'session.id': childId,
      'session.parent_id': parentId,
      'session.seed_length': 6,
    }
    folder.fold(ledger('turn/start', 7, 2_000, { turn: 2 }, 'info', childLineage))
    folder.fold(ledger('turn/end', 8, 2_100, { turn: 2, reason: { kind: 'completed' } }, 'info', childLineage))
    // Simulate a later/resumed turn whose waterfall no longer repeats header
    // attributes: the registry retains the session's first lineage snapshot.
    folder.fold(ledger('turn/start', 9, 3_000, { turn: 3 }, 'info', { 'session.id': childId }))
    folder.fold(ledger('turn/end', 10, 3_100, { turn: 3, reason: { kind: 'completed' } }, 'info', { 'session.id': childId }))

    const spans = exporter.getFinishedSpans()
    const parent = spans.find(span => span.attributes['dsh.session.id'] === parentId)!
    const childTurns = spans.filter(span => span.attributes['dsh.session.id'] === childId)
    expect(childTurns).toHaveLength(2)
    for (const child of childTurns) {
      expect(child.attributes).toMatchObject({
        'dsh.session.parent_id': parentId,
        'dsh.session.seed_length': 6,
        'dsh.lineage.parent_trace_id': parent.spanContext().traceId,
        'dsh.lineage.linked': true,
        'langfuse.trace.metadata.dsh_parent_session_id': parentId,
        'langfuse.trace.metadata.dsh_seed_length': 6,
        'langfuse.trace.metadata.dsh_parent_trace_id': parent.spanContext().traceId,
      })
      expect(child.links).toHaveLength(1)
      expect(child.links[0]).toMatchObject({
        context: parent.spanContext(),
        attributes: {
          'dsh.link.type': 'fork',
          'dsh.session.parent_id': parentId,
          'dsh.session.seed_length': 6,
        },
      })
    }
  })

  it('keeps child metadata without fabricating a Link when parent context is unavailable', () => {
    folder.fold(ledger('turn/start', 7, 2_000, { turn: 2 }, 'info', {
      'session.id': 'orphan-child',
      'session.parent_id': 'missing-parent',
      'session.seed_length': 6,
    }))
    folder.fold(ledger('turn/end', 8, 2_100, { turn: 2, reason: { kind: 'completed' } }, 'info', {
      'session.id': 'orphan-child',
    }))

    const child = exporter.getFinishedSpans().find(span => span.attributes['dsh.session.id'] === 'orphan-child')!
    expect(child.attributes).toMatchObject({
      'dsh.session.parent_id': 'missing-parent',
      'dsh.session.seed_length': 6,
      'dsh.lineage.linked': false,
      'langfuse.trace.metadata.dsh_parent_session_id': 'missing-parent',
      'langfuse.trace.metadata.dsh_seed_length': 6,
    })
    expect(child.attributes['dsh.lineage.parent_trace_id']).toBeUndefined()
    expect(child.links).toEqual([])
  })

  it('projects request parameters and retries onto the existing generation', () => {
    folder.fold(ledger('turn/start', 1, 1_000, { turn: 1 }))
    folder.fold(ledger('step/start', 2, 1_010, { turn: 1, step: 1 }))
    folder.fold(ledger('request/header', 3, 1_020, {
      header: { config: {
        provider: 'deepseek',
        model: 'deepseek-reasoner',
        maxTokens: 8_192,
        temperature: 0.2,
        reasoningEffort: 'high',
      } },
      reason: 'initial',
    }))
    folder.fold(ledger('request/context', 4, 1_021, {
      provider: 'deepseek', model: 'deepseek-reasoner', contextWindow: 128_000,
    }))
    folder.fold(ledger('llm/retry', 5, 1_030, {
      retryId: 'retry-1', turn: 1, step: 1, provider: 'deepseek', mode: 'normal',
      policyKey: 'default', retry: 1, maxRetries: 3, delayMs: 500,
      failure: { message: 'rate limited', code: 'RATE_LIMIT', status: 429 },
    }))
    folder.fold(ledger('llm/retry-started', 6, 1_530, {
      retryId: 'retry-1', turn: 1, step: 1, retry: 1,
    }))
    folder.fold(ledger('step/end', 7, 1_600, { turn: 1, step: 1 }))
    folder.fold(ledger('turn/end', 8, 1_610, { turn: 1, reason: { kind: 'completed' } }))

    const spans = exporter.getFinishedSpans()
    expect(spans.filter(span => span.name.startsWith('step '))).toHaveLength(1)
    const step = spans.find(span => span.name === 'step 1')!
    expect(step.attributes).toMatchObject({
      'gen_ai.request.model': 'deepseek-reasoner',
      'gen_ai.provider.name': 'deepseek',
      'gen_ai.request.max_tokens': 8_192,
      'gen_ai.request.temperature': 0.2,
      'dsh.request.reasoning_effort': 'high',
      'dsh.request.context_window': 128_000,
      'dsh.request.header_reason': 'initial',
    })
    expect(step.attributes['langfuse.observation.model.parameters']).toContain('reasoningEffort')
    expect(step.events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'dsh.llm.retry.scheduled',
        attributes: expect.objectContaining({
          'dsh.llm.retry.id': 'retry-1',
          'dsh.llm.retry.attempt': 1,
          'dsh.llm.retry.delay_ms': 500,
          'dsh.llm.retry.failure.code': 'RATE_LIMIT',
          'dsh.llm.retry.failure.status': 429,
        }),
      }),
      expect.objectContaining({ name: 'dsh.llm.retry.started' }),
    ]))
  })

  it('times approval beneath its tool and force-closes an incomplete approval', () => {
    folder.fold(ledger('turn/start', 1, 1_000, { turn: 1 }))
    folder.fold(ledger('step/start', 2, 1_010, { turn: 1, step: 1 }))
    folder.fold(ledger('tool/call', 3, 1_020, {
      turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: '{}',
    }))
    folder.fold(ledger('approval/asked', 4, 1_030, {
      id: 'approval-1', toolName: 'bash', callId: 'call-1', reason: 'writes outside workspace',
    }))
    folder.fold(ledger('approval/decided', 5, 1_130, {
      id: 'approval-1', outcome: 'rejected',
    }))
    folder.fold(ledger('approval/asked', 6, 1_140, {
      id: 'approval-2', toolName: 'bash', callId: 'call-1',
    }))
    folder.endAll(1_200)

    const spans = exporter.getFinishedSpans()
    const tool = spans.find(span => span.name === 'tool bash')!
    const approvals = spans.filter(span => span.name === 'approval bash')
    expect(approvals).toHaveLength(2)
    expect(approvals[0]!.parentSpanContext?.spanId).toBe(tool.spanContext().spanId)
    expect(approvals[0]!.attributes).toMatchObject({
      'langfuse.observation.type': 'span',
      'dsh.approval.id': 'approval-1',
      'dsh.approval.outcome': 'rejected',
      'dsh.approval.reason': 'writes outside workspace',
      'dsh.approval.tool.name': 'bash',
      'dsh.approval.tool.call_id': 'call-1',
    })
    expect(approvals[0]!.attributes['gen_ai.tool.name']).toBeUndefined()
    expect(approvals[0]!.attributes['gen_ai.tool.call.id']).toBeUndefined()
    expect(millis(approvals[0]!.startTime)).toBe(1_030)
    expect(millis(approvals[0]!.endTime)).toBe(1_130)
    expect(approvals[0]!.status.code).toBe(SpanStatusCode.UNSET)
    expect(approvals[1]!.attributes).toMatchObject({
      'dsh.force_ended': true,
      'dsh.incomplete_reason': 'turn-ended',
    })
    expect(approvals[1]!.status.code).toBe(SpanStatusCode.ERROR)
  })

  it('closes turn-owned and standalone inherited orphan compactions at session/end-seed', () => {
    folder.fold(ledger('turn/start', 1, 1_000, { turn: 1 }))
    folder.fold(ledger('compaction/start', 2, 1_010, { compactionId: 'inherited', turn: 1 }))
    folder.fold(ledger('session/end-seed', 3, 1_020, {}))
    folder.fold(ledger('turn/end', 4, 1_030, { turn: 1, reason: { kind: 'completed' } }))

    folder.fold(ledger('compaction/start', 5, 1_040, { compactionId: 'standalone-inherited', turn: null }))
    folder.fold(ledger('session/end-seed', 6, 1_050, {}))

    const compactions = exporter.getFinishedSpans().filter(span => span.name === 'compaction')
    expect(compactions).toHaveLength(2)
    const compaction = compactions.find(span => span.attributes['dsh.compaction.id'] === 'inherited')!
    expect(millis(compaction.endTime)).toBe(1_020)
    expect(compaction.status.code).toBe(SpanStatusCode.ERROR)
    expect(compaction.attributes).toMatchObject({
      'dsh.compaction.incomplete': true,
      'dsh.incomplete_reason': 'seed-boundary',
      'dsh.force_ended': true,
    })
    expect(compaction.attributes['dsh.compaction.error']).toContain('session/end-seed')

    const standalone = compactions.find(span => span.attributes['dsh.compaction.id'] === 'standalone-inherited')!
    expect(millis(standalone.endTime)).toBe(1_050)
    expect(standalone.status.code).toBe(SpanStatusCode.ERROR)
    expect(standalone.attributes).toMatchObject({
      'dsh.compaction.incomplete': true,
      'dsh.incomplete_reason': 'seed-boundary',
      'dsh.force_ended': true,
      'langfuse.trace.name': 'dsh compaction',
    })
  })

  it('aggregates human inputs and requires opt-in for plugin context', () => {
    folder.fold(ledger('turn/start', 1, 1_000, { turn: 1 }))
    folder.fold(ledger('user/message', 2, 1_010, {
      role: 'user', content: [{ type: 'text', text: 'first' }], source: { kind: 'user' },
    }))
    folder.fold(ledger('user/message', 3, 1_020, {
      role: 'user', content: [{ type: 'text', text: 'plugin context' }], source: { kind: 'plugin', plugin: 'context' },
    }))
    folder.fold(ledger('user/message', 4, 1_030, {
      role: 'user', content: [{ type: 'text', text: 'second' }], source: { kind: 'user' },
    }))
    folder.fold(ledger('turn/end', 5, 1_040, { turn: 1, reason: { kind: 'completed' } }))
    const input = spansByName().get('turn 1')!.attributes['langfuse.observation.input'] as string
    expect(input).toContain('first')
    expect(input).toContain('second')
    expect(input).not.toContain('plugin context')

    const contextExporter = new InMemorySpanExporter()
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(contextExporter)] })
    const contextFolder = new SessionSpanFolder(provider.getTracer('test'), {
      content: { turnInputMode: 'user-and-context' },
    })
    contextFolder.fold(ledger('turn/start', 10, 2_000, { turn: 2 }))
    contextFolder.fold(ledger('user/message', 11, 2_010, {
      role: 'user', content: [{ type: 'text', text: 'included context' }], source: { kind: 'plugin', plugin: 'context' },
    }))
    contextFolder.fold(ledger('turn/end', 12, 2_020, { turn: 2, reason: { kind: 'completed' } }))
    expect(contextExporter.getFinishedSpans().find(span => span.name === 'turn 2')!
      .attributes['langfuse.observation.input']).toContain('included context')
  })

  it('applies session naming, safe cwd, environment, and tags to every observation', () => {
    const metadataExporter = new InMemorySpanExporter()
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(metadataExporter)] })
    const metadataFolder = new SessionSpanFolder(provider.getTracer('test'), {
      content: { cwdMode: 'basename' },
      metadata: { environment: 'staging', tags: ['dsh', 'canary'] },
    })
    metadataFolder.fold(ledger('agent-preset/selected', 1, 900, { agentPreset: 'minimal' }))
    metadataFolder.fold(ledger('subagent/descriptor', 2, 910, { label: 'research child' }))
    metadataFolder.fold(ledger('turn/start', 3, 1_000, { turn: 1 }, 'info', {
      'session.cwd': '/workspace/private/project-a',
    }))
    metadataFolder.fold(ledger('step/start', 4, 1_010, { turn: 1, step: 1 }))
    metadataFolder.fold(ledger('session/title', 5, 1_020, { title: 'Final title' }))
    metadataFolder.fold(ledger('step/end', 6, 1_030, { turn: 1, step: 1 }))
    metadataFolder.fold(ledger('turn/end', 7, 1_040, { turn: 1, reason: { kind: 'completed' } }))

    const spans = metadataExporter.getFinishedSpans()
    for (const span of spans) {
      expect(span.attributes).toMatchObject({
        'langfuse.trace.name': 'Final title · turn 1',
        'langfuse.environment': 'staging',
        'langfuse.trace.tags': ['dsh', 'canary'],
        'dsh.session.cwd': 'project-a',
        'langfuse.trace.metadata.dsh_cwd': 'project-a',
        'langfuse.trace.metadata.dsh_agent_preset': 'minimal',
        'langfuse.trace.metadata.dsh_subagent_label': 'research child',
      })
    }
    expect(spans.find(span => span.name === 'turn 1')!.name).toBe('turn 1')
    expect(JSON.stringify(spans[0]!.attributes)).not.toContain('/workspace/private')
  })

  it('exports structured tool errors and only allowlisted tool metadata', () => {
    const metadataExporter = new InMemorySpanExporter()
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(metadataExporter)] })
    const metadataFolder = new SessionSpanFolder(provider.getTracer('test'), {
      content: { toolMetaAllowlist: ['safe', 'nested'] },
    })
    metadataFolder.fold(ledger('turn/start', 1, 1_000, { turn: 1 }))
    metadataFolder.fold(ledger('tool/call', 2, 1_010, {
      turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: '{}',
    }))
    metadataFolder.fold(ledger('tool/result', 3, 1_020, {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: ToolCallId('call-1'), content: [{ type: 'text', text: 'denied' }], isError: true,
      }),
      error: { name: 'ToolExecutionError', code: 'PERMISSION_DENIED' },
      meta: { safe: 'visible', nested: { count: 2 }, secret: 'hidden' },
    }, 'error'))
    metadataFolder.fold(ledger('turn/end', 4, 1_030, { turn: 1, reason: { kind: 'completed' } }))

    const tool = metadataExporter.getFinishedSpans().find(span => span.name === 'tool bash')!
    expect(tool.attributes).toMatchObject({
      'dsh.tool.error.name': 'ToolExecutionError',
      'dsh.tool.error.code': 'PERMISSION_DENIED',
      'dsh.tool.outcome': 'error',
      'langfuse.observation.metadata.tool.safe': '"visible"',
      'langfuse.observation.metadata.tool.nested': '{"count":2}',
    })
    expect(JSON.stringify(tool.attributes)).not.toContain('hidden')
  })
  it('folds failed attempts and a successful settlement once, retaining usage and committed first-token time', () => {
    folder.fold(ledger('turn/start', 0, 1000, { turn: 1 }))
    folder.fold(ledger('step/start', 1, 1010, { turn: 1, step: 0 }))
    const failed = ledger('assistant/attempt', 2, 1500, { turn: 1, step: 0, stream: [
      { type: 'text-chunks', time0: 1200, index: 0, dt: [], texts: ['discarded raw content'] },
      { type: 'chunk', time: 1490, chunk: { type: 'usage', usage: { inputTokens: 2, outputTokens: 1 } } },
      { type: 'chunk', time: 1500, chunk: { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'secret failure body' } } } },
    ] })
    folder.fold(failed); folder.fold(failed)
    folder.fold(ledger('assistant/message', 3, 2000, { turn: 1, step: 0,
      message: { role: 'assistant', content: [{ type: 'text', text: 'success' }] },
      stream: [
        { type: 'text-chunks', time0: 1700, index: 0, dt: [25], texts: ['', 'success'] },
        { type: 'chunk', time: 1950, chunk: { type: 'usage', usage: { inputTokens: 5, outputTokens: 3 } } },
        { type: 'chunk', time: 2000, chunk: { type: 'finish', reason: { kind: 'stop' } } },
      ], usage: { inputTokens: 5, outputTokens: 3 },
    }))
    folder.fold(ledger('step/end', 4, 2010, { turn: 1, step: 0 }))
    folder.fold(ledger('turn/end', 5, 2020, { turn: 1, reason: { kind: 'completed' } }))
    const step = spansByName().get('step 0')!
    expect(step.attributes['dsh.llm.attempt_count']).toBe(2)
    expect(step.attributes['gen_ai.usage.input_tokens']).toBe(7)
    expect(step.attributes['gen_ai.usage.output_tokens']).toBe(4)
    expect(step.attributes['langfuse.observation.completion_start_time']).toBe(new Date(1725).toISOString())
    expect(step.status.code).toBe(SpanStatusCode.UNSET)
    expect(step.events.filter(e => e.name === 'assistant/attempt')).toHaveLength(1)
    expect(JSON.stringify([step.attributes, step.events])).not.toMatch(/discarded raw content|secret failure body/)
  })

  it.each([
    ['error', true], ['aborted', true], ['error', false], ['aborted', false],
  ] as const)('preserves terminal %s with step/end=%s without fabricated output or timing', (outcome, hasStepEnd) => {
    folder.fold(ledger('turn/start', 0, 1000, { turn: 1 }))
    folder.fold(ledger('step/start', 1, 1010, { turn: 1, step: 0 }))
    folder.fold(ledger('assistant/attempt', 2, 1100, { turn: 1, step: 0, stream: [
      { type: 'chunk', time: 1100, chunk: { type: 'finish', reason: { kind: outcome, failure: { code: 'FAILED', message: 'omitted' } } } },
    ] }))
    if (hasStepEnd) folder.fold(ledger('step/end', 3, 1110, { turn: 1, step: 0 }))
    folder.fold(ledger('turn/end', 4, 1120, { turn: 1, reason: { kind: 'interrupted' } }))
    const step = spansByName().get('step 0')!
    expect(step.attributes['dsh.llm.outcome']).toBe(outcome)
    expect(step.status.code).toBe(outcome === 'error' ? SpanStatusCode.ERROR : SpanStatusCode.UNSET)
    expect(step.attributes['langfuse.observation.completion_start_time']).toBeUndefined()
    expect(step.attributes['langfuse.observation.output']).toBeUndefined()
  })

  it('does not expand system prompt or malformed/redacted stream content into exported attributes', () => {
    folder.fold(ledger('turn/start', 0, 1000, { turn: 1 }))
    folder.fold(ledger('step/start', 1, 1010, { turn: 1, step: 0 }))
    folder.fold(ledger('system/message', 2, 1020, { message: { role: 'system', content: [{ type: 'text', text: 'PRIVATE SYSTEM' }] } }))
    folder.fold(ledger('assistant/message', 3, 1030, { turn: 1, step: 0, message: { content: [] }, stream: [null] }))
    folder.fold(ledger('step/end', 4, 1040, { turn: 1, step: 0 }))
    folder.fold(ledger('turn/end', 5, 1050, { turn: 1, reason: { kind: 'completed' } }))
    const step = spansByName().get('step 0')!
    expect(step.attributes['langfuse.observation.completion_start_time']).toBeUndefined()
    expect(JSON.stringify([step.attributes, step.events])).not.toContain('PRIVATE SYSTEM')
  })

  it('keeps redacted accounting and invalid stream timestamps from blocking assembled output', () => {
    folder.fold(ledger('turn/start', 0, 1000, { turn: 1 }))
    folder.fold(ledger('step/start', 1, 1010, { turn: 1, step: 0 }))
    folder.fold(ledger('assistant/message', 2, 1020, { turn: 1, step: 0,
      message: { content: [{ type: 'text', text: 'visible answer' }] },
      usage: { outputTokens: 2 },
      stream: [{ type: 'text-chunks', time0: 1e99, index: 0, dt: [], texts: ['visible answer'] }],
    }))
    folder.fold(ledger('step/end', 3, 1030, { turn: 1, step: 0 }))
    folder.fold(ledger('turn/end', 4, 1040, { turn: 1, reason: { kind: 'completed' } }))
    const step = spansByName().get('step 0')!
    expect(step.attributes['langfuse.observation.output']).toContain('visible answer')
    expect(step.attributes['gen_ai.usage.input_tokens']).toBeUndefined()
    expect(step.attributes['gen_ai.usage.output_tokens']).toBeUndefined()
    expect(step.attributes['langfuse.observation.completion_start_time']).toBeUndefined()
  })

})
