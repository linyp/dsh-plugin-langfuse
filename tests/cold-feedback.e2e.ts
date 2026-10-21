import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { Session, SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import MessageFeedback from '@deepseek-ai/dsh-message-feedback'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { imageOffloadProjection } from '@deepseek-ai/dsh-compaction-image-offload/projection'
import { describe, expect, it, vi } from 'vitest'
import { createDshMessageScoreId } from '../src/identity.ts'

describe('V4 cold feedback with real persistence and built backend', () => {
  it.each(['FULL', 'FEEDBACK_ONLY'] as const)('replays cold image-offload history and ordered rating mutations without retaining the write lock in %s', async mode => {
    const captures: { method: string; path: string; body: Record<string, unknown> }[] = []
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString()
        captures.push({ method: req.method!, path: req.url!, body: text ? JSON.parse(text) : {} })
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
      })
    })
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing collector address')
    const root = await mkdtemp(join(tmpdir(), 'langfuse-cold-feedback-'))
    const ctx = new Context()
    try {
      const { LangfuseSessionTelemetryBackend, LangfuseTelemetryMode } = await import(new URL('../lib/index.js', import.meta.url).href) as typeof import('../src/index.ts')
      await ctx.plugin(SessionStore)
      ctx.sessions.registerMessageProjection(imageOffloadProjection)
      await ctx.plugin(JsonlPersistence, { root, compression: 'none' })
      await ctx.plugin(MessageFeedback, { maxNoteBytes: 2048 })
      await ctx.plugin(LangfuseSessionTelemetryBackend, {
        mode: LangfuseTelemetryMode[mode],
        auth: { publicKey: 'pk-test', secretKey: 'sk-test' },
        exporter: { url: `http://127.0.0.1:${address.port}/api/public/otel/v1/traces` },
        feedbackScores: { enabled: true, url: `http://127.0.0.1:${address.port}/api/public/scores` },
        processor: { scheduledDelayMillis: 10 },
      })
      const id = SessionId('cold-persisted')
      const session = Session.create(id, [], { id, version: SESSION_FORMAT_VERSION, createdAt: Date.now(), isSeeded: false }, undefined, ctx.sessions.messageProjections)
      const message = createAssistantMessage({ content: [{ type: 'text', text: 'cold answer' }], source: { provider: 'test', model: 'test' } })
      session.append('turn/start', { turn: 1 })
      session.append('step/start', { turn: 1, step: 1 })
      const input = session.append('user/message', createUserMessage({ content: [
        { type: 'text', text: 'cold question' },
        { type: 'image', attachment: { attachmentId: `sha256:${'a'.repeat(64)}` as never, mediaType: 'image/png', bytes: 1, width: 1, height: 1 } },
      ], source: { kind: 'user' } }), { surfaceOp: 'append' })
      session.append('image/offload', { targets: [{ seq: input.seq, imageIndexes: [0] }] })
      session.append('assistant/message', { turn: 1, step: 1, message, stream: [] }, { surfaceOp: 'append' })
      session.append('step/end', { turn: 1, step: 1 })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      const handle = await ctx.sessionPersistence.create(session.header)
      try { await handle.append(session.snapshotEvents()); await handle.flush() } finally { await handle.close() }
      expect(ctx.sessions.get(id)).toBeUndefined()
      expect(captures).toHaveLength(0)
      const positive = await ctx.messageFeedback.put({ sessionId: id, messageId: message.id, rating: 'positive', ifVersion: null })
      if (!positive.ok) throw new Error(JSON.stringify(positive.error))
      const negative = await ctx.messageFeedback.put({ sessionId: id, messageId: message.id, rating: 'negative', note: 'revised', ifVersion: positive.value.version })
      if (!negative.ok) throw new Error(JSON.stringify(negative.error))
      await ctx.messageFeedback.delete({ sessionId: id, messageId: message.id, ifVersion: negative.value.version })
      const reopened = await ctx.sessionPersistence.open(id, 'write')
      await reopened.close()
      await vi.waitFor(() => expect(captures.filter(c => c.path.includes('/scores'))).toHaveLength(3))
      expect(ctx.sessions.get(id)).toBeUndefined()
      await ctx.fiber.dispose()
      const scores = captures.filter(c => c.path.includes('/scores'))
      expect(scores.map(c => [c.method, c.body.value])).toEqual([['POST', 'positive'], ['POST', 'negative'], ['DELETE', undefined]])
      expect(scores[2]!.path).toBe(`/api/public/scores/${createDshMessageScoreId(id, message.id)}`)
      const spans = captures.filter(c => c.path.includes('/traces')).flatMap(c => {
        const b = c.body as { resourceSpans?: { scopeSpans?: { spans?: { name: string }[] }[] }[] }
        return b.resourceSpans?.flatMap(r => r.scopeSpans?.flatMap(s => s.spans ?? []) ?? []) ?? []
      })
      expect(spans.map(s => s.name).sort()).toEqual(['step 1', 'turn 1'])
    } finally {
      await ctx.fiber.dispose()
      server.close(); server.closeAllConnections()
      await rm(root, { recursive: true, force: true })
    }
  })
})
