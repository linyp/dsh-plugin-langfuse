import { describe, expect, it, vi } from 'vitest'
import type { SessionTelemetryRecord } from '@deepseek-ai/dsh-session-telemetry'
import { TelemetryIdentityRegistry } from '../src/identity-registry.ts'
import { createDshFeedbackScoreId, createDshMessageScoreId } from '../src/identity.ts'
import { FeedbackScoreSink, LangfuseScoreHttpTransport, mapFeedbackRecord, mapMessageFeedbackRecord } from '../src/score.ts'

const options = () => ({ identityRegistry: new TelemetryIdentityRegistry(), mode: 'FEEDBACK_ONLY' as const })
function record(type: string, body: unknown, seq = 8): SessionTelemetryRecord {
  return { channel: 'ledger', severity: 'info', time: 1000, body,
    attributes: { 'session.id': 'owner', 'event.type': type, 'event.seq': seq, 'session.format_version': 4 } }
}
function put(rating: 'positive' | 'negative', seq = 8) {
  return record('feedback/message-put', { sessionId: 'owner', item: {
    messageId: 'message-1', rating, note: 'reviewed note', category: 'task-result',
  } }, seq)
}

describe('V4 feedback Scores', () => {
  it('maps ratings to the configured session with stable message identity across edits', () => {
    const positive = mapMessageFeedbackRecord(put('positive'), { ...options(), staticSessionId: 'host' })
    const negative = mapMessageFeedbackRecord(put('negative', 12), options())
    expect(positive).toMatchObject({ kind: 'upsert', score: {
      id: createDshMessageScoreId('owner', 'message-1'), sessionId: 'host',
      name: 'dsh_message_feedback', dataType: 'CATEGORICAL', value: 'positive', comment: 'reviewed note',
      metadata: { dshMessageId: 'message-1', category: 'task-result' },
    } })
    expect(negative).toMatchObject({ kind: 'upsert', score: { id: createDshMessageScoreId('owner', 'message-1'), value: 'negative' } })
    expect(mapMessageFeedbackRecord(record('feedback/message-delete', { sessionId: 'owner', messageId: 'message-1' }), options()))
      .toEqual({ kind: 'delete', id: createDshMessageScoreId('owner', 'message-1') })
  })

  it('refuses foreign, inherited and redacted ratings', () => {
    const foreign = put('positive'); foreign.body = { sessionId: 'parent', item: { messageId: 'm', rating: 'positive' } }
    expect(mapMessageFeedbackRecord(foreign, options())).toBeUndefined()
    const inherited = put('positive'); inherited.attributes['session.seed_length'] = 9
    expect(mapMessageFeedbackRecord(inherited, options())).toBeUndefined()
    expect(mapMessageFeedbackRecord(record('feedback/message-put', { sessionId: 'owner', item: { messageId: 'm' } }), options())).toBeUndefined()
  })

  it('separates V4 seq identities from historical scores and keeps feedback category', () => {
    const score = mapFeedbackRecord(record('feedback/record', { text: 'review', category: 'resource-cost' }), options())!
    expect(score.id).toBe(createDshFeedbackScoreId('owner', 8, 4))
    expect(score.id).not.toBe(createDshFeedbackScoreId('owner', 8))
    expect(score.id).not.toBe(createDshFeedbackScoreId('owner', 8, 3))
    expect(score.metadata).toMatchObject({ category: 'resource-cost', dshSessionFormatVersion: 4 })
  })

  it('treats empty/category-only consent as valid without inventing a text score', async () => {
    const send = vi.fn(); const warning = vi.fn()
    const sink = new FeedbackScoreSink({ ...options(), transport: { send, shutdown: async () => {} }, onWarning: warning })
    sink.accept(record('feedback/record', {}))
    sink.accept(record('feedback/record', { category: 'task-result' }, 9))
    await sink.shutdown()
    expect(send).not.toHaveBeenCalled()
    expect(warning).not.toHaveBeenCalled()
    expect(sink.skippedCount).toBe(0)
  })

  it('serializes retry, edit and deletion without resurrecting an earlier queued rating', async () => {
    const calls: string[] = []; let attempts = 0
    const sink = new FeedbackScoreSink({ ...options(), sleep: async () => {}, transport: {
      async send(score) { calls.push(String(score.value)); if (++attempts === 1) throw new Error('temporary') },
      async delete(id) { calls.push(`delete:${id}`) }, shutdown: async () => {},
    } })
    sink.accept(put('positive'))
    sink.accept(put('negative', 9))
    sink.accept(record('feedback/message-delete', { sessionId: 'owner', messageId: 'message-1' }, 10))
    await sink.shutdown()
    expect(calls).toEqual(['positive', 'positive', 'negative', `delete:${createDshMessageScoreId('owner', 'message-1')}`])
    expect(sink.deliveredCount).toBe(3)
  })

  it('uses authenticated DELETE and treats already absent as success', async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 404 }))
    const transport = new LangfuseScoreHttpTransport({ url: 'https://example.invalid/api/public/scores',
      headers: { authorization: 'Basic test' }, requestTimeoutMillis: 100, fetch: fetcher })
    await expect(transport.delete('a/b')).resolves.toBeUndefined()
    expect(fetcher).toHaveBeenCalledWith('https://example.invalid/api/public/scores/a%2Fb', expect.objectContaining({ method: 'DELETE', body: undefined }))
  })
})
