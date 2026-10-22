/** Profile-owned connection persistence and its strictly described Remote surface. */
import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type { SettingsForms } from '@deepseek-ai/dsh-settings'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { LangfuseTelemetryStatus } from './health.ts'
import {
  ConnectionError, normalizeBaseUrl, resolveConnection, testLangfuseConnection,
  type ConnectionSettings, type ConnectionEnvironment, type ConnectionCredentials, type ResolvedConnection,
} from './connection.ts'
import {
  SaveConnectionSchema, TestConnectionSchema, ClearConnectionSchema,
  type ConnectionView, type ConnectionResult, type SaveConnectionRequest, type TestConnectionRequest,
} from './remote.ts'

export interface ManagedBackend {
  start(config: import('./index.ts').Config): void
  stop(): Promise<void>
  status(): LangfuseTelemetryStatus
  sharing(): string
}

export interface ConnectionOwner {
  settings?: SettingsForms
  credentials?: CredentialProvider
  namespace: string
  read(): Readonly<ConnectionSettings>
  environment: ConnectionEnvironment
  backend: ManagedBackend
  /** Explicit legacy backend fields take precedence over the managed form. */
  deploymentOverride: boolean
}

/** An immutable credential record is published only by a successful Settings write. */
export class ConnectionManager {
  readonly prefix: string
  private running?: { baseUrl: string; mode: ConnectionSettings['mode']; credentialId: string }
  private stopped = false
  private deploymentConnection?: ResolvedConnection
  private headerAuthentication = false
  private serial: Promise<unknown> = Promise.resolve()

  constructor(readonly owner: ConnectionOwner) {
    this.prefix = `profile-${createHash('sha256').update(`${owner.settings?.documentPath ?? ''}\0${owner.namespace}`).digest('hex').slice(0, 24)}-`
  }

  markRunning(connection: ResolvedConnection, headerAuthentication = false): void {
    this.running = { baseUrl: connection.baseUrl, mode: connection.mode, credentialId: this.owner.read().credentialId }
    if (this.owner.deploymentOverride) this.deploymentConnection = { ...connection, issues: [] }
    this.headerAuthentication = headerAuthentication
  }

  private recordKey(id: string) {
    if (!id.startsWith(this.prefix) || !/^[a-z][a-z0-9-]{1,160}$/.test(id)) throw new ConnectionError('invalid-credential-reference')
    return credentialKey('dsh-plugin-langfuse', id)
  }

  async readCredentials(id = this.owner.read().credentialId): Promise<ConnectionCredentials | undefined> {
    if (!id || !this.owner.credentials) return undefined
    const record = await this.owner.credentials.readRecord(this.recordKey(id))
    if (record?.kind !== 'api-key') return undefined
    const publicKey = record.env?.LANGFUSE_PUBLIC_KEY
    const secretKey = record.env?.LANGFUSE_SECRET_KEY
    return publicKey && secretKey ? { publicKey, secretKey } : undefined
  }

  async resolve(): Promise<ResolvedConnection> {
    // Environment-owned connections do not touch the lower-priority credential store.
    const env = this.owner.environment
    if (env.LANGFUSE_PUBLIC_KEY !== undefined || env.LANGFUSE_SECRET_KEY !== undefined) {
      return this.withSources(resolveConnection(this.owner.read(), env))
    }
    try { return this.withSources(resolveConnection(this.owner.read(), env, await this.readCredentials())) } catch {
      const result = resolveConnection(this.owner.read(), env)
      result.issues.unshift('credential-unavailable')
      return result
    }
  }

  private section() {
    return this.owner.settings?.describe({ redactSecrets: true }).find(row => row.ns === this.owner.namespace)
  }

  private withSources(connection: ResolvedConnection): ResolvedConnection {
    const user = this.section()?.user as { connection?: Record<string, unknown> } | undefined
    for (const key of ['baseUrl', 'mode'] as const) {
      if (connection.sources[key] !== 'environment') {
        connection.sources[key] = user?.connection && Object.hasOwn(user.connection, key) ? 'form' : 'default'
      }
    }
    return connection
  }

  private async ownedRecords() {
    const records = await this.owner.credentials?.listRecords() ?? []
    return records.filter(row => row.key.startsWith(`dsh-plugin-langfuse/${this.prefix}`))
  }

  async describe(): Promise<ConnectionView> {
    const current = this.owner.read()
    const resolved = { ...(this.deploymentConnection ?? await this.resolve()) }
    const runtime = this.running ?? { baseUrl: resolved.baseUrl, mode: 'DISABLED' as const, credentialId: '' }
    const health = this.owner.backend.status()
    if (this.owner.deploymentOverride) {
      resolved.locked = { baseUrl: true, mode: true, credentials: true }
      resolved.sources = { baseUrl: 'deployment', mode: 'deployment', credentials: 'deployment' }
    }
    return {
      revision: this.section()?.revision ?? 0,
      writable: Boolean(this.owner.settings?.writable && this.owner.credentials && this.section() && !this.owner.deploymentOverride),
      hasStoredCredentials: (await this.ownedRecords()).length > 0,
      saved: { baseUrl: current.baseUrl, mode: current.mode },
      effective: {
        baseUrl: resolved.baseUrl, mode: resolved.mode, requestedMode: resolved.requestedMode, issues: [...resolved.issues], sources: { ...resolved.sources }, locked: { ...resolved.locked },
        publicKeyConfigured: Boolean(resolved.credentials?.publicKey || this.headerAuthentication), secretKeyConfigured: Boolean(resolved.credentials?.secretKey || this.headerAuthentication),
      },
      running: {
        baseUrl: runtime.baseUrl, mode: runtime.mode, stopped: this.stopped,
        pendingRestart: runtime.baseUrl !== resolved.baseUrl || runtime.mode !== resolved.mode || runtime.credentialId !== current.credentialId || this.stopped,
      },
      delivery: {
        state: health.state,
        traces: { state: health.traces.state, successfulBatches: health.traces.successfulBatches, failedBatches: health.traces.failedBatches },
        scores: { state: health.scores.state, delivered: health.scores.delivered, failed: health.scores.failed, queued: health.scores.queued },
      },
    }
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.serial.then(operation, operation)
    this.serial = result.catch(() => {})
    return result
  }

  private async writable(revision: number): Promise<ConnectionView> {
    const view = await this.describe()
    if (!view.writable) throw new ConnectionError('configuration-read-only')
    if (view.revision !== revision) throw new ConnectionError('configuration-conflict')
    return view
  }

  save(request: SaveConnectionRequest): Promise<ConnectionView> {
    return this.exclusive(async () => {
      const input = SaveConnectionSchema.parse(request)
      const view = await this.writable(input.revision)
      const baseUrl = normalizeBaseUrl(input.baseUrl)
      const current = this.owner.read()
      const pk = input.publicKey || undefined, sk = input.secretKey || undefined
      if (view.effective.locked.baseUrl && baseUrl !== view.effective.baseUrl
        || view.effective.locked.mode && input.mode !== view.effective.requestedMode
        || view.effective.locked.credentials && (pk || sk)) throw new ConnectionError('environment-owned')
      if (Boolean(pk) !== Boolean(sk)) throw new ConnectionError('credential-pair-required')
      if (input.mode !== 'DISABLED' && !pk && (!view.effective.publicKeyConfigured || !view.effective.secretKeyConfigured)) throw new ConnectionError('credentials-required')
      let credentialId = current.credentialId
      if (pk && sk) {
        credentialId = `${this.prefix}${randomUUID()}`
        await this.owner.credentials!.modifyRecord(this.recordKey(credentialId), async () => ({
          kind: 'api-key', env: { LANGFUSE_PUBLIC_KEY: pk, LANGFUSE_SECRET_KEY: sk },
        }))
      }
      try {
        await this.owner.settings!.mutate(this.owner.namespace, [{ op: 'set', path: ['connection'], value: {
          baseUrl, mode: input.mode, credentialId,
        } }], input.revision)
      } catch {
        if (credentialId !== current.credentialId) {
          try { await this.owner.credentials!.deleteRecord(this.recordKey(credentialId)) } catch { throw new ConnectionError('save-failed-cleanup-required') }
        }
        throw new ConnectionError('save-failed-refresh')
      }
      return this.describe()
    })
  }

  clearCredentials(revision: number): Promise<ConnectionView> {
    return this.exclusive(async () => {
      const view = await this.writable(revision)
      if (view.effective.locked.credentials) throw new ConnectionError('environment-owned')
      const current = this.owner.read()
      // Publish disabled first: a stop timeout or deletion failure must not re-enable on restart.
      await this.owner.settings!.mutate(this.owner.namespace, [{ op: 'set', path: ['connection'], value: {
        baseUrl: current.baseUrl, mode: 'DISABLED', credentialId: '',
      } }], revision)
      this.stopped = true
      await this.owner.backend.stop()
      for (const row of await this.ownedRecords()) await this.owner.credentials!.deleteRecord(row.key)
      return this.describe()
    })
  }

  async testConnection(request: TestConnectionRequest, signal?: AbortSignal) {
    const input = TestConnectionSchema.parse(request)
    const current = await this.resolve()
    if (this.owner.deploymentOverride) return { ok: false, code: 'configuration-read-only', projects: [] }
    const pk = input.publicKey || undefined, sk = input.secretKey || undefined
    if (Boolean(pk) !== Boolean(sk)) return { ok: false, code: 'credential-pair-required', projects: [] }
    if (current.locked.credentials && (pk || sk) || current.locked.baseUrl && normalizeBaseUrl(input.baseUrl) !== current.baseUrl) {
      return { ok: false, code: 'environment-owned', projects: [] }
    }
    return testLangfuseConnection(resolveConnection(
      { ...this.owner.read(), baseUrl: normalizeBaseUrl(input.baseUrl) }, this.owner.environment,
      pk && sk ? { publicKey: pk, secretKey: sk } : current.credentials,
    ), signal)
  }
}

/** Gateway access control applies before these global, owner configuration methods run. */
export class LangfuseSettingsController extends TypertRemoteService {
  constructor(ctx: Context, readonly manager: ConnectionManager) { super(ctx, 'langfuseSettings') }

  private async result(operation: () => Promise<ConnectionView>): Promise<ConnectionResult> {
    try { return { ok: true, value: await operation() } } catch (error) {
      return { ok: false, code: error instanceof ConnectionError ? error.code : 'configuration-failed-refresh' }
    }
  }

  describe(): Promise<ConnectionResult> { return this.result(() => this.manager.describe()) }
  save(request: SaveConnectionRequest): Promise<ConnectionResult> { return this.result(() => this.manager.save(request)) }
  clearCredentials(request: { revision: number }): Promise<ConnectionResult> {
    return this.result(() => this.manager.clearCredentials(ClearConnectionSchema.parse(request).revision))
  }
  async testConnection(request: TestConnectionRequest, signal: AbortSignal) {
    try { return await this.manager.testConnection(request, signal) } catch {
      return { ok: false, code: 'configuration-failed-refresh', projects: [] }
    }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context { langfuseSettings: LangfuseSettingsController }
}
