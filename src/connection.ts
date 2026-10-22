/** Connection resolution shared by the managed deployment and its configuration UI. */
export const DEFAULT_LANGFUSE_URL = 'https://cloud.langfuse.com'
export const CONNECTION_MODES = ['DISABLED', 'FEEDBACK_ONLY', 'FULL'] as const
export type ConnectionMode = typeof CONNECTION_MODES[number]
export type ConfigurationSource = 'environment' | 'form' | 'default' | 'deployment'

export interface ConnectionSettings {
  baseUrl: string
  mode: ConnectionMode
  /** Host-created record id; never contains a secret. */
  credentialId: string
}

export interface ConnectionCredentials { publicKey: string; secretKey: string }
export type ConnectionEnvironment = Readonly<Partial<Record<
  'LANGFUSE_HOST' | 'LANGFUSE_PUBLIC_KEY' | 'LANGFUSE_SECRET_KEY' | 'LANGFUSE_TELEMETRY_MODE', string>>>

export const DEFAULT_CONNECTION: Readonly<ConnectionSettings> = {
  baseUrl: DEFAULT_LANGFUSE_URL, mode: 'DISABLED', credentialId: '',
}

export type ConnectionIssue = 'invalid-url' | 'invalid-mode' | 'missing-public-key' | 'missing-secret-key' | 'credential-unavailable'

export interface ResolvedConnection {
  baseUrl: string
  mode: ConnectionMode
  requestedMode: ConnectionMode
  credentials?: ConnectionCredentials
  issues: ConnectionIssue[]
  sources: { baseUrl: ConfigurationSource; mode: ConfigurationSource; credentials: ConfigurationSource }
  locked: { baseUrl: boolean; mode: boolean; credentials: boolean }
}

/** Deliberately static messages: invalid input may contain a pasted secret. */
export class ConnectionError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'ConnectionError' }
}

/** Validate a base URL without ever quoting rejected input in diagnostics. */
export function normalizeBaseUrl(input: string): string {
  let url: URL
  try { url = new URL(input.trim()) } catch { throw new ConnectionError('invalid-url') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new ConnectionError('invalid-url')
  }
  if (/\/api\/public(?:\/|$)/.test(url.pathname)) throw new ConnectionError('invalid-url')
  return url.href.replace(/\/+$/, '')
}

/** Preserve the launcher's environment precedence; never read or mutate dotenv files here. */
export function captureConnectionEnvironment(env: NodeJS.ProcessEnv): ConnectionEnvironment {
  return Object.freeze(Object.fromEntries([
    'LANGFUSE_HOST', 'LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY', 'LANGFUSE_TELEMETRY_MODE',
  ].flatMap(name => env[name] === undefined ? [] : [[name, env[name]]])))
}

/** Environment credentials are one indivisible pair; saved values never fill a missing half. */
export function resolveConnection(
  settings: Readonly<ConnectionSettings>, env: ConnectionEnvironment, stored?: ConnectionCredentials,
): ResolvedConnection {
  const environmentalPair = env.LANGFUSE_PUBLIC_KEY !== undefined || env.LANGFUSE_SECRET_KEY !== undefined
  const explicitMode = Boolean(env.LANGFUSE_TELEMETRY_MODE)
  const legacyMode = Boolean(env.LANGFUSE_PUBLIC_KEY)
  const sources: ResolvedConnection['sources'] = {
    baseUrl: env.LANGFUSE_HOST !== undefined ? 'environment' : settings.baseUrl === DEFAULT_LANGFUSE_URL ? 'default' : 'form',
    mode: explicitMode || legacyMode ? 'environment' : 'form',
    credentials: environmentalPair ? 'environment' : stored ? 'form' : 'default',
  }
  const issues: ConnectionIssue[] = []
  let baseUrl = DEFAULT_LANGFUSE_URL
  try { baseUrl = normalizeBaseUrl(env.LANGFUSE_HOST ?? settings.baseUrl) } catch { issues.push('invalid-url') }
  const requestedMode = env.LANGFUSE_TELEMETRY_MODE || (legacyMode ? 'FULL' : settings.mode)
  if (!(CONNECTION_MODES as readonly string[]).includes(requestedMode)) issues.push('invalid-mode')
  const credentials = environmentalPair
    ? { publicKey: env.LANGFUSE_PUBLIC_KEY ?? '', secretKey: env.LANGFUSE_SECRET_KEY ?? '' }
    : stored
  if (!credentials?.publicKey) issues.push('missing-public-key')
  if (!credentials?.secretKey) issues.push('missing-secret-key')
  return {
    baseUrl,
    mode: issues.length === 0 ? requestedMode as ConnectionMode : 'DISABLED',
    requestedMode: (CONNECTION_MODES as readonly string[]).includes(requestedMode) ? requestedMode as ConnectionMode : 'DISABLED',
    credentials,
    issues,
    sources,
    locked: { baseUrl: env.LANGFUSE_HOST !== undefined, mode: explicitMode || legacyMode, credentials: environmentalPair },
  }
}

export interface ConnectionTestResult {
  ok: boolean
  code: string
  projects: { id: string; name: string }[]
}

/** Read-only project authentication check. Never follows redirects or emits telemetry. */
export async function testLangfuseConnection(
  connection: ResolvedConnection, signal?: AbortSignal, fetcher: typeof fetch = fetch,
): Promise<ConnectionTestResult> {
  if (connection.issues.length || !connection.credentials) {
    return { ok: false, code: connection.issues[0] ?? 'credential-unavailable', projects: [] }
  }
  if (signal?.aborted) return { ok: false, code: 'cancelled', projects: [] }
  const timeout = AbortSignal.timeout(10_000)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    const response = await fetcher(`${connection.baseUrl}/api/public/projects`, {
      method: 'GET', redirect: 'error', signal: requestSignal,
      headers: { authorization: `Basic ${Buffer.from(`${connection.credentials.publicKey}:${connection.credentials.secretKey}`).toString('base64')}` },
    })
    if (!response.ok) {
      await response.body?.cancel()
      return { ok: false, code: [401, 403].includes(response.status) ? 'authentication-failed' : response.status === 404 ? 'unsupported-endpoint' : 'http-error', projects: [] }
    }
    // Bound untrusted responses before parsing; never retain or return their raw body.
    if (Number(response.headers.get('content-length')) > 64_000) {
      await response.body?.cancel()
      return { ok: false, code: 'invalid-response', projects: [] }
    }
    const reader = response.body?.getReader()
    if (!reader) return { ok: false, code: 'invalid-response', projects: [] }
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.length
        if (size > 64_000) { await reader.cancel(); return { ok: false, code: 'invalid-response', projects: [] } }
        chunks.push(value)
      }
    } finally { reader.releaseLock() }
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const data = body && typeof body === 'object' && 'data' in body ? body.data : undefined
    if (!Array.isArray(data) || !data.length || data.length > 100
      || !data.every(item => item && typeof item.id === 'string' && typeof item.name === 'string')) {
      return { ok: false, code: 'invalid-response', projects: [] }
    }
    const redact = (text: string) => {
      for (const secret of [connection.credentials!.publicKey, connection.credentials!.secretKey,
        Buffer.from(`${connection.credentials!.publicKey}:${connection.credentials!.secretKey}`).toString('base64')]) {
        if (secret) text = text.split(secret).join('[redacted]')
      }
      return text.slice(0, 256)
    }
    return { ok: true, code: 'authenticated', projects: data.map(item => ({ id: redact(item.id), name: redact(item.name) })) }
  } catch {
    return { ok: false, code: signal?.aborted ? 'cancelled' : timeout.aborted ? 'timeout' : 'network-error', projects: [] }
  }
}
