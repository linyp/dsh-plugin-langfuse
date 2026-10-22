/** Built managed deployment: save, authenticate, restart, upload, and clear against a local server. */
import { createServer } from 'node:http'
import { once } from 'node:events'
import { describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { recordFeedback } from '@deepseek-ai/dsh-command-feedback'
import { managedProfile } from './fixtures/managed-profile.ts'

describe('managed connection end to end', () => {
  it('keeps save/test local until consent and restart, then exports to the selected project', async () => {
    const captures: { method?: string; path?: string; authorization?: string; body: unknown }[] = []
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', chunk => chunks.push(chunk as Buffer))
      request.on('end', () => {
        const body = Buffer.concat(chunks).toString()
        captures.push({ method: request.method, path: request.url, authorization: request.headers.authorization, body: body ? JSON.parse(body) : null })
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(
          request.method === 'GET' ? { data: [{ id: 'local-project', name: 'Local project' }] } : {},
        ))
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('collector has no address')
      const baseUrl = `http://127.0.0.1:${address.port}/langfuse`
      const built = await import(new URL('../lib/index.js', import.meta.url).href) as typeof import('../src/index.ts')
      const f = await managedProfile({}, built.LangfuseSessionTelemetryBackend)
      const initial = await f.ctx.langfuseSettings.describe()
      if (!initial.ok) throw new Error(initial.code)
      const saved = await f.ctx.langfuseSettings.save({ revision: initial.value.revision, baseUrl, mode: 'FULL', publicKey: 'pk-local', secretKey: 'sk-local' })
      if (!saved.ok) throw new Error(saved.code)
      expect(captures).toHaveLength(0)
      expect(f.ctx.sessionTelemetry.sharing).toBe('disabled')
      expect(await f.ctx.langfuseSettings.testConnection({ baseUrl }, new AbortController().signal))
        .toEqual({ ok: true, code: 'authenticated', projects: [{ id: 'local-project', name: 'Local project' }] })
      expect(captures.map(item => item.method)).toEqual(['GET'])
      await f.ctx.fiber.dispose()
      const ctx = await f.start()
      expect(ctx.sessionTelemetry.sharing).toBe('full')
      const session = ctx.sessions.create(SessionId('managed-e2e'))
      session.append('turn/start', { turn: 1 })
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'local fixture conversation' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      recordFeedback(session, { text: 'local feedback' })
      const current = await ctx.langfuseSettings.describe()
      if (!current.ok) throw new Error(current.code)
      const cleared = await ctx.langfuseSettings.clearCredentials({ revision: current.value.revision })
      expect(cleared.ok && cleared.value).toMatchObject({ hasStoredCredentials: false, running: { stopped: true }, effective: { mode: 'DISABLED' } })
      expect(captures.some(item => item.path === '/langfuse/api/public/otel/v1/traces' && item.method === 'POST')).toBe(true)
      expect(captures.filter(item => item.path === '/langfuse/api/public/scores' && item.method === 'POST')).toHaveLength(1)
      expect(captures.every(item => item.authorization === `Basic ${Buffer.from('pk-local:sk-local').toString('base64')}`)).toBe(true)
      expect(await ctx.credentials.listRecords()).toHaveLength(0)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
