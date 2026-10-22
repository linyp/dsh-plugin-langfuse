import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import { LangfuseSessionTelemetryBackend } from '../src/index.ts'
import { managedProfile } from './fixtures/managed-profile.ts'

describe('managed profile configuration', () => {
  it('persists a credential pair separately from the profile and applies it only after restart', async () => {
    const f = await managedProfile()
    const before = await f.ctx.langfuseSettings.describe()
    expect(before.ok).toBe(true)
    if (!before.ok) throw new Error('configuration unavailable')
    expect(before.value).toMatchObject({ writable: true, effective: { mode: 'DISABLED' }, running: { mode: 'DISABLED' } })
    const result = await f.ctx.langfuseSettings.save({ revision: before.value.revision,
      baseUrl: 'https://self.example/langfuse/', mode: 'FULL', publicKey: 'pk-persist', secretKey: 'sk-persist',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.code)
    expect(result.value).toMatchObject({ effective: { baseUrl: 'https://self.example/langfuse', mode: 'FULL' }, running: { mode: 'DISABLED', pendingRestart: true } })
    expect(f.ctx.sessionTelemetry.sharing).toBe('disabled')
    const patch = await readFile(f.profile.patchPath, 'utf8')
    expect(patch).toContain('credentialId')
    expect(patch).not.toMatch(/pk-persist|sk-persist/)
    expect(JSON.stringify(result)).not.toMatch(/pk-persist|sk-persist/)
    expect((await stat(join(f.home, '.credentials.yaml'))).mode & 0o777).toBe(0o600)
    await f.ctx.fiber.dispose()
    const second = await f.start()
    expect(second.sessionTelemetry.sharing).toBe('full')
    const after = await second.langfuseSettings.describe()
    expect(after.ok && after.value.running.pendingRestart).toBe(false)
  })

  it('keeps environment configuration authoritative and leaves the dotenv bytes untouched', async () => {
    const f = await managedProfile({ LANGFUSE_HOST: 'https://us.cloud.langfuse.com', LANGFUSE_PUBLIC_KEY: 'pk-env', LANGFUSE_SECRET_KEY: 'sk-env' })
    const bytes = await readFile(join(f.home, '.env'))
    const result = await f.ctx.langfuseSettings.describe()
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.code)
    expect(result.value.effective).toMatchObject({ mode: 'FULL', sources: { credentials: 'environment' }, locked: { credentials: true, mode: true } })
    expect(f.ctx.sessionTelemetry.sharing).toBe('full')
    const save = await f.ctx.langfuseSettings.save({ revision: result.value.revision, baseUrl: result.value.effective.baseUrl,
      mode: 'FULL', publicKey: 'pk-replace', secretKey: 'sk-replace' })
    expect(save).toEqual({ ok: false, code: 'environment-owned' })
    expect(await readFile(join(f.home, '.env'))).toEqual(bytes)
    expect(JSON.stringify(result)).not.toMatch(/pk-env|sk-env/)
  })

  it('rejects stale saves and cleans an unpublished pair after a persistence failure', async () => {
    const f = await managedProfile()
    const view = await f.ctx.langfuseSettings.describe()
    if (!view.ok) throw new Error(view.code)
    const mutate = vi.spyOn(f.ctx.settings, 'mutate').mockRejectedValueOnce(new Error('disk failed with sk-unpublished'))
    expect(await f.ctx.langfuseSettings.save({ revision: view.value.revision, baseUrl: 'https://test.example', mode: 'DISABLED', publicKey: 'pk-unpublished', secretKey: 'sk-unpublished' }))
      .toEqual({ ok: false, code: 'save-failed-refresh' })
    expect(await f.ctx.credentials.listRecords()).toHaveLength(0)
    mutate.mockRestore()
    const first = await f.ctx.langfuseSettings.save({ revision: view.value.revision, baseUrl: 'https://test.example', mode: 'DISABLED' })
    expect(first.ok).toBe(true)
    expect(await f.ctx.langfuseSettings.save({ revision: view.value.revision, baseUrl: 'https://changed.example', mode: 'DISABLED' }))
      .toEqual({ ok: false, code: 'configuration-conflict' })
  })

  it('clears only this profile’s records and publishes disabled before stopping', async () => {
    const f = await managedProfile()
    const unrelated = credentialKey('other-plugin', 'default')
    await f.ctx.credentials.modifyRecord(unrelated, async () => ({ kind: 'api-key', key: 'other-secret' }))
    const view = await f.ctx.langfuseSettings.describe()
    if (!view.ok) throw new Error(view.code)
    const saved = await f.ctx.langfuseSettings.save({ revision: view.value.revision, baseUrl: 'https://test.example', mode: 'FULL', publicKey: 'pk-clear', secretKey: 'sk-clear' })
    if (!saved.ok) throw new Error(saved.code)
    const cleared = await f.ctx.langfuseSettings.clearCredentials({ revision: saved.value.revision })
    expect(cleared.ok && cleared.value).toMatchObject({ hasStoredCredentials: false, effective: { mode: 'DISABLED' }, running: { stopped: true } })
    expect((await f.ctx.credentials.listRecords()).map(row => row.key)).toEqual([unrelated])
    expect(await readFile(f.profile.patchPath, 'utf8')).toContain('DISABLED')
  })

  it('keeps an advanced backend override authoritative and reports its actual destination', async () => {
    const f = await managedProfile({}, LangfuseSessionTelemetryBackend, {
      mode: 'FULL', exporter: { url: 'https://collector.example/prefix/api/public/otel/v1/traces' },
      auth: { publicKey: 'pk-deployment', secretKey: 'sk-deployment' },
    })
    const result = await f.ctx.langfuseSettings.describe()
    expect(result.ok && result.value).toMatchObject({ writable: false,
      effective: { baseUrl: 'https://collector.example/prefix', mode: 'FULL', issues: [], sources: { baseUrl: 'deployment' } },
      running: { baseUrl: 'https://collector.example/prefix', mode: 'FULL', pendingRestart: false },
    })
    expect(JSON.stringify(result)).not.toMatch(/pk-deployment|sk-deployment/)
  })

  it('persists disabled before a failed stop so a restart cannot re-enable a cleared connection', async () => {
    const f = await managedProfile()
    const before = await f.ctx.langfuseSettings.describe()
    if (!before.ok) throw new Error(before.code)
    const saved = await f.ctx.langfuseSettings.save({ revision: before.value.revision, baseUrl: 'https://test.example', mode: 'FULL', publicKey: 'pk-stop', secretKey: 'sk-stop' })
    if (!saved.ok) throw new Error(saved.code)
    const stop = vi.spyOn(f.ctx.langfuseSettings.manager.owner.backend, 'stop').mockRejectedValueOnce(new Error('stop timed out'))
    expect((await f.ctx.langfuseSettings.clearCredentials({ revision: saved.value.revision })).ok).toBe(false)
    const failed = await f.ctx.langfuseSettings.describe()
    expect(failed.ok && failed.value).toMatchObject({ hasStoredCredentials: true, effective: { mode: 'DISABLED' }, running: { stopped: true } })
    stop.mockRestore()
    if (!failed.ok) throw new Error(failed.code)
    const retry = await f.ctx.langfuseSettings.clearCredentials({ revision: failed.value.revision })
    expect(retry.ok && retry.value.hasStoredCredentials).toBe(false)
  })

  it('shows an environment-requested mode before credentials exist and still permits clearing form-owned keys', async () => {
    const f = await managedProfile({ LANGFUSE_TELEMETRY_MODE: 'FULL' })
    const before = await f.ctx.langfuseSettings.describe()
    if (!before.ok) throw new Error(before.code)
    expect(before.value.effective).toMatchObject({ mode: 'DISABLED', requestedMode: 'FULL', locked: { mode: true, credentials: false } })
    const saved = await f.ctx.langfuseSettings.save({ revision: before.value.revision, baseUrl: 'https://test.example', mode: 'FULL', publicKey: 'pk-mode', secretKey: 'sk-mode' })
    if (!saved.ok) throw new Error(saved.code)
    const cleared = await f.ctx.langfuseSettings.clearCredentials({ revision: saved.value.revision })
    expect(cleared.ok && cleared.value.effective).toMatchObject({ mode: 'DISABLED', requestedMode: 'FULL', publicKeyConfigured: false })
  })
})
