import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONNECTION, normalizeBaseUrl, resolveConnection, testLangfuseConnection } from '../src/connection.ts'

const pair = { publicKey: 'pk-test', secretKey: 'sk-test' }

describe('managed connection resolution', () => {
  it('starts new installations disabled and unconfigured', () => {
    expect(resolveConnection(DEFAULT_CONNECTION, {})).toMatchObject({ mode: 'DISABLED', issues: ['missing-public-key', 'missing-secret-key'] })
  })
  it('preserves environment credentials, region, and the legacy FULL default', () => {
    expect(resolveConnection({ ...DEFAULT_CONNECTION, mode: 'FEEDBACK_ONLY' }, {
      LANGFUSE_HOST: 'https://us.cloud.langfuse.com/', LANGFUSE_PUBLIC_KEY: 'pk-env', LANGFUSE_SECRET_KEY: 'sk-env',
    }, pair)).toMatchObject({
      baseUrl: 'https://us.cloud.langfuse.com', mode: 'FULL', credentials: { publicKey: 'pk-env', secretKey: 'sk-env' },
      locked: { baseUrl: true, mode: true, credentials: true },
    })
  })
  it.each(['DISABLED', 'FEEDBACK_ONLY', 'FULL'] as const)('preserves explicit environment mode %s', mode => {
    expect(resolveConnection(DEFAULT_CONNECTION, { LANGFUSE_PUBLIC_KEY: pair.publicKey, LANGFUSE_SECRET_KEY: pair.secretKey, LANGFUSE_TELEMETRY_MODE: mode }).mode).toBe(mode)
  })
  it('never mixes a partial environment pair with stored credentials', () => {
    expect(resolveConnection(DEFAULT_CONNECTION, { LANGFUSE_PUBLIC_KEY: 'pk-env' }, pair)).toMatchObject({
      mode: 'DISABLED', credentials: { publicKey: 'pk-env', secretKey: '' }, issues: ['missing-secret-key'],
    })
  })
  it('uses form credentials and mode only when the environment does not provide them', () => {
    expect(resolveConnection({ ...DEFAULT_CONNECTION, baseUrl: 'https://self.test/langfuse/', mode: 'FEEDBACK_ONLY' }, {}, pair))
      .toMatchObject({ baseUrl: 'https://self.test/langfuse', mode: 'FEEDBACK_ONLY', credentials: pair, issues: [] })
  })
  it.each(['javascript:alert(1)', 'https://user:secret@example.com', 'https://example.com?token=secret', 'https://example.com/#secret', 'https://example.com/api/public/otel/v1/traces'])('rejects unsafe or non-base addresses without echoing them: %s', address => {
    expect(() => normalizeBaseUrl(address)).toThrow(/^invalid-url$/)
  })
  it('fails closed on invalid environment mode', () => {
    expect(resolveConnection(DEFAULT_CONNECTION, { LANGFUSE_TELEMETRY_MODE: 'INVALID' }, pair)).toMatchObject({ mode: 'DISABLED', issues: ['invalid-mode'] })
  })
})

describe('read-only project authentication', () => {
  it('uses one GET, blocks redirects, and returns only bounded project identity', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ data: [{ id: 'project', name: 'Example', extra: 'secret' }] })))
    const result = await testLangfuseConnection(resolveConnection(DEFAULT_CONNECTION, {}, pair), undefined, fetcher)
    expect(result).toEqual({ ok: true, code: 'authenticated', projects: [{ id: 'project', name: 'Example' }] })
    expect(fetcher).toHaveBeenCalledWith('https://cloud.langfuse.com/api/public/projects', expect.objectContaining({
      method: 'GET', redirect: 'error', headers: { authorization: `Basic ${Buffer.from('pk-test:sk-test').toString('base64')}` },
    }))
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('does not issue a request without both credentials or after cancellation', async () => {
    const fetcher = vi.fn<typeof fetch>()
    await testLangfuseConnection(resolveConnection(DEFAULT_CONNECTION, {}), undefined, fetcher)
    await testLangfuseConnection(resolveConnection(DEFAULT_CONNECTION, {}, pair), AbortSignal.abort(), fetcher)
    expect(fetcher).not.toHaveBeenCalled()
  })
  it('never returns a raw server error or echoed credentials', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('sk-test Basic secret', { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ id: 'sk-test', name: 'pk-test' }] })))
    const connection = resolveConnection(DEFAULT_CONNECTION, {}, pair)
    expect(await testLangfuseConnection(connection, undefined, fetcher)).toEqual({ ok: false, code: 'authentication-failed', projects: [] })
    expect(JSON.stringify(await testLangfuseConnection(connection, undefined, fetcher))).not.toMatch(/pk-test|sk-test/)
  })
  it('rejects oversized and malformed project responses', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('x'.repeat(64_001)))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ id: 1, name: 'bad' }] })))
    const connection = resolveConnection(DEFAULT_CONNECTION, {}, pair)
    expect((await testLangfuseConnection(connection, undefined, fetcher)).code).toBe('invalid-response')
    expect((await testLangfuseConnection(connection, undefined, fetcher)).code).toBe('invalid-response')
  })
})
