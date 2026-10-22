/**
 * Langfuse Service Provider for the DeepSeek Harness telemetry capability.
 *
 * Registers as the telemetry seam's backend and exports each session as an
 * OpenTelemetry trace tree — GenAI semantic conventions plus `langfuse.*`
 * attributes — through the OTLP/HTTP trace exporter, pointed at Langfuse's
 * OTLP endpoint (`/api/public/otel/v1/traces`; the endpoint accepts traces
 * only, which is why the official OTLP-*logs* backend cannot feed Langfuse).
 * Everything downstream of span creation — batching, retry, queueing, loss
 * policy — is the OTel SDK's documented behavior, configured verbatim through
 * the `exporter`/`processor` passthroughs. Architecture decisions: README.
 *
 * @module dsh-plugin-langfuse
 */

import { createRequire } from 'node:module'
import z from '@deepseek-ai/schemastery'
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Volatile } from '@deepseek-ai/cosmokit'
import type { ConnectionSettings } from './connection.ts'
import type {} from '@deepseek-ai/dsh-command-feedback'
import type {} from '@deepseek-ai/dsh-commands'
import {
  SessionTelemetryBackend,
  type SessionTelemetryRecord,
  type SessionTelemetrySharingStatus,
  type SessionTelemetrySink,
} from '@deepseek-ai/dsh-session-telemetry'
import { APP_IDENTITY } from '@deepseek-ai/dsh-llm'
import { installCapture, isOwnFeedback } from './capture.ts'
import type { OTLPExporterNodeConfigBase } from '@opentelemetry/otlp-exporter-base'
import type { BufferConfig } from '@opentelemetry/sdk-trace-base'
import { TelemetryIdentityRegistry } from './identity-registry.ts'
import {
  DEFAULT_HEALTH_MAX_ERROR_CHARS,
  DEFAULT_HEALTH_WARNING_INTERVAL_MILLIS,
  TelemetryHealthTracker,
  type LangfuseTelemetryStatus,
} from './health.ts'
import { buildBasicAuthHeader, buildTracerPipeline, type TracerPipeline } from './otel.ts'
import { LangfuseTelemetryPipeline } from './pipeline.ts'
import {
  DEFAULT_MAX_ATTRIBUTE_CHARS,
  SessionSpanFolder,
  type CorrelationConfig,
  type ProjectionContentConfig,
  type ProjectionMetadataConfig,
} from './projection.ts'
import {
  DEFAULT_SCORE_QUEUE_SIZE,
  DEFAULT_SCORE_REQUEST_TIMEOUT_MILLIS,
  FeedbackScoreSink,
  LangfuseScoreHttpTransport,
} from './score.ts'
import { installLangfuseStatusCommand } from './command.ts'

export {
  DEFAULT_MAX_ATTRIBUTE_CHARS,
  DEFAULT_MAX_SESSION_STATES,
  type CorrelationConfig,
  type CwdMode,
  type ProjectionContentConfig,
  type ProjectionMetadataConfig,
  type TurnInputMode,
} from './projection.ts'
export {
  DEFAULT_HEALTH_MAX_ERROR_CHARS,
  DEFAULT_HEALTH_WARNING_INTERVAL_MILLIS,
  TelemetryHealthTracker,
  sanitizeTelemetryError,
  type LangfuseTelemetryStatus,
  type SanitizedTelemetryError,
  type ScoreDeliveryEvent,
  type TelemetryHealthState,
} from './health.ts'
export {
  createCompactionParentContext,
  createDshCompactionTraceId,
  createDshFeedbackScoreId,
  createDshMessageScoreId,
  createDshTurnTraceId,
  TRACEPARENT_ATTRIBUTE,
  TRACESTATE_ATTRIBUTE,
} from './identity.ts'
export {
  DEFAULT_SCORE_QUEUE_SIZE,
  DEFAULT_SCORE_REQUEST_TIMEOUT_MILLIS,
  FEEDBACK_SCORE_NAME,
  FeedbackScoreSink,
  LangfuseScoreHttpTransport,
  MAX_TEXT_SCORE_CHARS,
  ScoreTransportError,
  mapFeedbackRecord,
  mapMessageFeedbackRecord,
  type LangfuseScore,
  type MessageRatingScore,
  type ScoreOperation,
  type ScoreTransport,
  type SessionTextScore,
} from './score.ts'
export {
  LANGFUSE_STATUS_USAGE,
  createLangfuseStatusReport,
  executeLangfuseCommand,
  formatLangfuseStatus,
  type LangfuseStatusReport,
  type LangfuseStatusSource,
} from './command.ts'

const { version } = createRequire(import.meta.url)('../package.json') as { version: string }

/** Session-sharing policy selected by {@link Config.mode}; mirrors the official OTel backend's vocabulary. */
export enum LangfuseTelemetryMode {
  FULL = 'FULL',
  FEEDBACK_ONLY = 'FEEDBACK_ONLY',
  DISABLED = 'DISABLED',
}

/** Default sharing policy for schema and direct construction: local-only. */
export const DEFAULT_TELEMETRY_MODE = LangfuseTelemetryMode.DISABLED

const DISABLED_FEEDBACK_WARNING = 'dsh-plugin-langfuse is DISABLED; nothing will be shared and this feedback remains local'
const NON_CANONICAL_FEEDBACK_WARNING = 'dsh-plugin-langfuse ignored a feedback event absent from the canonical session log'
const DROP_RECORD: SessionTelemetrySink['emit'] = () => {}

/** Resolve the default and reject unknown runtime values before transport setup. */
function resolveMode(mode: LangfuseTelemetryMode | undefined): LangfuseTelemetryMode {
  const resolved = mode ?? DEFAULT_TELEMETRY_MODE
  switch (resolved) {
    case LangfuseTelemetryMode.FULL:
    case LangfuseTelemetryMode.FEEDBACK_ONLY:
    case LangfuseTelemetryMode.DISABLED:
      return resolved
    default:
      return assertNever(resolved)
  }
}

/** Fail closed when direct construction bypasses the runtime config schema. */
function assertNever(value: never): never {
  throw new Error(`dsh-plugin-langfuse: unsupported mode ${JSON.stringify(value)}`)
}

/** Map the serialized mode onto the seam's backend-independent sharing vocabulary. */
function sharingStatusFor(mode: LangfuseTelemetryMode): SessionTelemetrySharingStatus {
  switch (mode) {
    case LangfuseTelemetryMode.FULL: return 'full'
    case LangfuseTelemetryMode.FEEDBACK_ONLY: return 'feedback-only'
    case LangfuseTelemetryMode.DISABLED: return 'disabled'
    /* v8 ignore next 2 -- resolveMode already rejected unknown values before this switch. */
    default: return assertNever(mode)
  }
}

/**
 * Plugin configuration: one sharing policy, the Langfuse credentials, two
 * SDK option objects, and one plugin-owned shutdown bound.
 * Uploading modes validate endpoint and credentials at plugin load;
 * `DISABLED` reads neither.
 */
export interface Config {
  /** Managed desktop connection. Absent in the original programmatic API. */
  connection?: Volatile<ConnectionSettings | undefined>
  /** Sharing policy; defaults to local-only `DISABLED` behavior. */
  mode?: LangfuseTelemetryMode
  /**
   * The complete SDK-owned `OTLPExporterNodeConfigBase` shape. The package
   * validates `url` and defaults/wraps `headers` for Langfuse v4 ingestion;
   * every other option passes through unchanged.
   */
  exporter?: OTLPExporterNodeConfigBase & {
    /** Full traces endpoint, e.g. `https://cloud.langfuse.com/api/public/otel/v1/traces`. Required outside `DISABLED`. */
    url?: string
  }
  /**
   * Langfuse project key pair, turned into the endpoint's Basic-auth header.
   * Mutually exclusive with an explicit `exporter.headers.authorization`;
   * uploading modes require exactly one of the two.
   */
  auth?: {
    publicKey?: string
    secretKey?: string
  }
  /**
   * Host-identity correlation for embedding hosts: `userId`/`sessionId` are
   * stamped as `langfuse.user.id`/`langfuse.session.id` on every exported
   * span so the host's own traces and this plugin's group under one Langfuse
   * user/session. `sessionId` defaults to the dsh session id, which always
   * stays on the turn root as `dsh.session.id`. A `turn/start` record
   * carrying either attribute key (a deployment's `session-telemetry/record`
   * waterfall listener injects them) overrides per turn; the resolved
   * snapshot is locked at `turn/start`. NOTE: these static values bypass the
   * redaction waterfall — it transforms records, and these never transit one.
   */
  correlation?: CorrelationConfig
  /**
   * Optional delivery of canonical feedback as Langfuse session-level TEXT
   * remarks and CATEGORICAL message ratings. Disabled by default and failure-isolated from
   * trace export. `url` is the full `/api/public/scores` endpoint.
   */
  feedbackScores?: {
    enabled?: boolean
    url?: string
    maxQueueSize?: number
    requestTimeoutMillis?: number
  }
  /** Export/Score delivery diagnostics; all values are local-only. */
  health?: {
    /** Minimum interval between repeated OTLP failure warnings. */
    warningIntervalMillis?: number
    /** Maximum retained characters in a sanitized transport error message. */
    maxErrorChars?: number
  }
  /** Privacy-sensitive content projection controls. */
  content?: ProjectionContentConfig
  /** Static Langfuse grouping metadata propagated to every observation. */
  metadata?: ProjectionMetadataConfig
  /** Passed verbatim to `BatchSpanProcessor`; the SDK owns and documents these knobs. */
  processor?: BufferConfig
  /**
   * Serialized-payload ceiling per span attribute (characters); longer
   * payloads are clipped with an `…[clipped]` marker. The canonical session
   * log keeps the full bytes. Defaults to
   * {@link DEFAULT_MAX_ATTRIBUTE_CHARS}.
   */
  maxAttributeChars?: number
  /** Maximum time spent awaiting the SDK provider's complete shutdown path. */
  shutdownTimeoutMillis?: number
}

/**
 * Schemastery validator for {@link Config}; cordis runs it before the plugin
 * starts. It declares the small correlation object but leaves the SDK option
 * objects open so unlisted upstream fields are not silently dropped. Runtime
 * value checks remain in the constructor so direct construction fails with
 * the same field-specific errors.
 */
export const Config: z<Config> = z.object({
  connection: z.object({
    baseUrl: z.string().default('https://cloud.langfuse.com'),
    mode: z.union(['DISABLED', 'FEEDBACK_ONLY', 'FULL']).default('DISABLED'),
    credentialId: z.string().default(''),
  }).volatile(),
  mode: z.union(Object.values(LangfuseTelemetryMode)).default(DEFAULT_TELEMETRY_MODE),
  exporter: z.any(),
  auth: z.any(),
  correlation: z.object({
    userId: z.string(),
    sessionId: z.string(),
  }),
  feedbackScores: z.object({
    enabled: z.boolean(),
    url: z.string(),
    maxQueueSize: z.number(),
    requestTimeoutMillis: z.number(),
  }),
  health: z.object({
    warningIntervalMillis: z.number(),
    maxErrorChars: z.number(),
  }),
  content: z.object({
    turnInputMode: z.union(['none', 'user', 'user-and-context']),
    cwdMode: z.union(['omit', 'basename', 'full']),
    toolMetaAllowlist: z.array(z.string()),
  }),
  metadata: z.object({
    environment: z.string(),
    tags: z.array(z.string()),
  }),
  processor: z.any(),
  maxAttributeChars: z.number(),
  shutdownTimeoutMillis: z.number(),
})

/** Default outer allowance for the SDK's complete shutdown sequence. */
export const DEFAULT_SHUTDOWN_TIMEOUT_MILLIS = 3_000

// Node clamps larger timer delays to one millisecond. Runtime protocol
// limit, not a deployment default.
const MAX_TIMER_DELAY_MILLIS = 2_147_483_647

/**
 * The backend plugin — the only entry a deployment loads. It always registers
 * the `sessionTelemetry` service (a duplicate backend load throws — see the
 * bundled `cordis.patch.yml`, which disables the base profile's OTLP-logs
 * row). Uploading modes wire the SDK pipeline and compose
 * canonical capture through {@link installCapture}; `DISABLED` constructs no SDK state and
 * listens only to warn when recorded feedback stays local. When the optional
 * Harness commands service is composed, every mode also exposes the local-only
 * `/langfuse status` diagnostic.
 */
export class LangfuseSessionTelemetryBackend extends SessionTelemetryBackend {
  static inject = ['sessions']
  static Config = Config

  private directEmit: SessionTelemetrySink['emit'] = DROP_RECORD
  private telemetryPipeline: LangfuseTelemetryPipeline | undefined
  private healthTracker = new TelemetryHealthTracker({ enabled: false, scoresEnabled: false })
  private shutdownTimeoutMillis = DEFAULT_SHUTDOWN_TIMEOUT_MILLIS
  private managedSetup?: () => Promise<void>
  private sharingValue: SessionTelemetrySharingStatus = 'disabled'
  override get sharing(): SessionTelemetrySharingStatus { return this.sharingValue }

  constructor(ctx: Context, config: Config) {
    super(ctx)
    installLangfuseStatusCommand(ctx, this, version)
    const raw = (ctx.fiber._config ?? config) as Record<string, unknown>
    if (Object.hasOwn(raw, 'connection') && config.connection?.get() !== undefined) {
      this.managedSetup = async () => {
        const { installConnectionSetup } = await import('./setup.ts')
        await installConnectionSetup(ctx, config, raw ?? {}, {
          start: resolved => this.initialize(ctx, resolved),
          stop: async () => { this.directEmit = DROP_RECORD; this.sharingValue = 'disabled'; await this.shutdown() },
          status: () => this.status(),
          sharing: () => this.sharing,
        })
      }
    } else {
      this.initialize(ctx, config)
    }
  }

  async [Service.init](): Promise<void> {
    await this.managedSetup?.()
  }

  private initialize(ctx: Context, config: Config): void {
    const mode = resolveMode(config.mode)
    const health = validateHealth(config)
    this.sharingValue = sharingStatusFor(mode)
    if (mode === LangfuseTelemetryMode.DISABLED) {
      this.healthTracker = new TelemetryHealthTracker({ enabled: false, scoresEnabled: false })
      this.directEmit = DROP_RECORD
      this.telemetryPipeline = undefined
      this.shutdownTimeoutMillis = DEFAULT_SHUTDOWN_TIMEOUT_MILLIS
      ctx.on('session/event', (session, event) => {
        if (isOwnFeedback(session, event)) ctx.logger.warn(DISABLED_FEEDBACK_WARNING)
      })
      return
    }

    const url = config.exporter?.url
    if (url === undefined || url.length === 0) {
      throw new Error('dsh-plugin-langfuse: exporter.url is required (the full OTLP traces endpoint, e.g. https://cloud.langfuse.com/api/public/otel/v1/traces)')
    }
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      // Re-thrown as a config error: the only way here is a malformed url string.
      throw new Error(`dsh-plugin-langfuse: exporter.url is not a valid URL: ${JSON.stringify(url)}`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`dsh-plugin-langfuse: exporter.url must be http(s), got ${parsed.protocol}`)
    }
    const authHeaders = resolveAuthHeaders(config)
    const headers = withDefaultIngestionVersion(authHeaders)
    const correlation = validateCorrelation(config)
    const feedbackScores = validateFeedbackScores(config)
    const content = validateContent(config)
    const metadata = validateMetadata(config)
    this.healthTracker = new TelemetryHealthTracker({
      enabled: true,
      scoresEnabled: feedbackScores !== undefined,
      warningIntervalMillis: health.warningIntervalMillis,
      maxErrorChars: health.maxErrorChars,
      onWarning: message => ctx.logger.warn(message),
      onInfo: message => ctx.logger.info(message),
    })
    const batchSize = config.processor?.maxExportBatchSize
    if (batchSize !== undefined && (!Number.isInteger(batchSize) || batchSize < 1)) {
      throw new Error(`dsh-plugin-langfuse: processor.maxExportBatchSize must be a positive integer, got ${String(batchSize)}`)
    }
    const maxAttributeChars = config.maxAttributeChars
    if (maxAttributeChars !== undefined && (!Number.isInteger(maxAttributeChars) || maxAttributeChars < 1)) {
      throw new Error(`dsh-plugin-langfuse: maxAttributeChars must be a positive integer, got ${String(maxAttributeChars)}`)
    }
    const shutdownTimeoutMillis = config.shutdownTimeoutMillis ?? DEFAULT_SHUTDOWN_TIMEOUT_MILLIS
    if (!Number.isFinite(shutdownTimeoutMillis) || shutdownTimeoutMillis <= 0 || shutdownTimeoutMillis > MAX_TIMER_DELAY_MILLIS) {
      throw new Error(`dsh-plugin-langfuse: shutdownTimeoutMillis must be a positive finite number no greater than ${MAX_TIMER_DELAY_MILLIS}, got ${String(shutdownTimeoutMillis)}`)
    }
    this.shutdownTimeoutMillis = shutdownTimeoutMillis
    const identityRegistry = new TelemetryIdentityRegistry({
      onWarning: message => ctx.logger.warn(message),
    })
    const otelPipeline: TracerPipeline = buildTracerPipeline({
      exporter: { ...config.exporter, url, headers },
      processor: config.processor,
      resourceAttributes: {
        'service.name': APP_IDENTITY.product,
        'service.version': APP_IDENTITY.version,
      },
      scopeName: 'dsh-plugin-langfuse',
      scopeVersion: version,
      onExportResult: (success, spanCount, error) => this.healthTracker.observeTraceExport(success, spanCount, error),
    })
    const folder = new SessionSpanFolder(otelPipeline.tracer, {
      maxAttributeChars,
      correlation,
      identityRegistry,
      content,
      metadata,
      onWarning: message => ctx.logger.warn(message),
    })
    const scoreSink = feedbackScores === undefined
      ? undefined
      : new FeedbackScoreSink({
          transport: new LangfuseScoreHttpTransport({
            url: feedbackScores.url,
            headers: authHeaders,
            requestTimeoutMillis: feedbackScores.requestTimeoutMillis,
          }),
          identityRegistry,
          mode,
          staticSessionId: correlation?.sessionId,
          maxQueueSize: feedbackScores.maxQueueSize,
          onWarning: message => ctx.logger.warn(message),
          onEvent: event => this.healthTracker.observeScore(event),
        })
    const telemetryPipeline = new LangfuseTelemetryPipeline({
      folder,
      scoreSink,
      shutdownTraces: () => otelPipeline.provider.shutdown(),
    })
    this.telemetryPipeline = telemetryPipeline
    const enqueue: SessionTelemetrySink['emit'] = record => telemetryPipeline.emit(record)
    const backend: SessionTelemetrySink = {
      emit: enqueue,
      shutdown: () => this.shutdown(),
    }
    this.directEmit = mode === LangfuseTelemetryMode.FULL ? enqueue : DROP_RECORD
    installCapture(ctx, backend, mode === LangfuseTelemetryMode.FULL, NON_CANONICAL_FEEDBACK_WARNING)
  }

  /**
   * Hand a direct service record to the folder only in `FULL`. Direct calls
   * are no-ops in `FEEDBACK_ONLY` and `DISABLED`; feedback replay uses the
   * private backend capability created for the canonical feedback listener.
   * @param record - the logical record offered directly to the service.
   */
  emit(record: SessionTelemetryRecord): void {
    this.directEmit(record)
  }

  /** Return a detached, local-only delivery-health snapshot. */
  status(): LangfuseTelemetryStatus {
    return this.healthTracker.status()
  }

  // The seam's optional flush() hint is deliberately NOT implemented, for the
  // same hazard the official OTel backend documents: the batch processor is
  // this pipeline's only flusher, and forwarding the hint would be the sole
  // source of concurrent flushes against shutdown's internal drain.

  /**
   * Sweep open spans closed, then concurrently drain the OTel provider and
   * Score queue under one plugin-owned deadline. The SDK's export timeout
   * does not bound its preceding `forceFlush()` wait, which can remain pending
   * when the transport never obtains a socket. Both promises remain observed
   * after the deadline so later rejections cannot become unhandled.
   * `DISABLED` has no pipeline and resolves immediately.
   * @returns resolves when both channels quiesce or are disabled, or rejects at the configured deadline.
   */
  async shutdown(): Promise<void> {
    if (this.telemetryPipeline === undefined) return
    const telemetryShutdown = this.telemetryPipeline.shutdown().finally(() => this.healthTracker.markStopped())
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`dsh-plugin-langfuse: telemetry shutdown exceeded ${this.shutdownTimeoutMillis}ms`))
      }, this.shutdownTimeoutMillis)
    })
    try {
      await Promise.race([telemetryShutdown, deadline])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}

interface ResolvedFeedbackScoresConfig {
  url: string
  maxQueueSize: number
  requestTimeoutMillis: number
}

interface ResolvedHealthConfig {
  warningIntervalMillis: number
  maxErrorChars: number
}

function validateContent(config: Config): ProjectionContentConfig | undefined {
  const value = config.content
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`dsh-plugin-langfuse: content must be an object, got ${JSON.stringify(value)}`)
  }
  const turnInputMode = value.turnInputMode ?? 'user'
  if (turnInputMode !== 'none' && turnInputMode !== 'user' && turnInputMode !== 'user-and-context') {
    throw new Error(`dsh-plugin-langfuse: content.turnInputMode must be none, user, or user-and-context, got ${JSON.stringify(turnInputMode)}`)
  }
  const cwdMode = value.cwdMode ?? 'omit'
  if (cwdMode !== 'omit' && cwdMode !== 'basename' && cwdMode !== 'full') {
    throw new Error(`dsh-plugin-langfuse: content.cwdMode must be omit, basename, or full, got ${JSON.stringify(cwdMode)}`)
  }
  const toolMetaAllowlist = value.toolMetaAllowlist ?? []
  if (!Array.isArray(toolMetaAllowlist) || toolMetaAllowlist.length > 64
    || toolMetaAllowlist.some(key => typeof key !== 'string' || key.length === 0 || key.length > 100)) {
    throw new Error('dsh-plugin-langfuse: content.toolMetaAllowlist must contain at most 64 non-empty strings of at most 100 characters')
  }
  return { turnInputMode, cwdMode, toolMetaAllowlist: [...new Set(toolMetaAllowlist)] }
}

function validateMetadata(config: Config): ProjectionMetadataConfig | undefined {
  const value = config.metadata
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`dsh-plugin-langfuse: metadata must be an object, got ${JSON.stringify(value)}`)
  }
  const environment = value.environment
  if (environment !== undefined && (
    typeof environment !== 'string'
    || environment.length > 40
    || !/^(?!langfuse)[a-z0-9-_]+$/u.test(environment)
  )) {
    throw new Error(`dsh-plugin-langfuse: metadata.environment must match ^(?!langfuse)[a-z0-9-_]+$ and be at most 40 characters, got ${JSON.stringify(environment)}`)
  }
  const tags = value.tags ?? []
  if (!Array.isArray(tags) || tags.length > 50
    || tags.some(tag => typeof tag !== 'string' || tag.length === 0 || tag.length > 200)) {
    throw new Error('dsh-plugin-langfuse: metadata.tags must contain at most 50 non-empty strings of at most 200 characters')
  }
  return {
    ...environment === undefined ? {} : { environment },
    ...tags.length === 0 ? {} : { tags: [...new Set(tags)] },
  }
}

/** Validate local diagnostics independently from transport credentials. */
function validateHealth(config: Config): ResolvedHealthConfig {
  const value = config.health
  if (value !== undefined && (value === null || typeof value !== 'object' || Array.isArray(value))) {
    throw new Error(`dsh-plugin-langfuse: health must be an object, got ${JSON.stringify(value)}`)
  }
  const warningIntervalMillis = value?.warningIntervalMillis ?? DEFAULT_HEALTH_WARNING_INTERVAL_MILLIS
  if (!Number.isFinite(warningIntervalMillis) || warningIntervalMillis < 0 || warningIntervalMillis > MAX_TIMER_DELAY_MILLIS) {
    throw new Error(`dsh-plugin-langfuse: health.warningIntervalMillis must be a non-negative finite number no greater than ${MAX_TIMER_DELAY_MILLIS}, got ${String(warningIntervalMillis)}`)
  }
  const maxErrorChars = value?.maxErrorChars ?? DEFAULT_HEALTH_MAX_ERROR_CHARS
  if (!Number.isSafeInteger(maxErrorChars) || maxErrorChars < 32) {
    throw new Error(`dsh-plugin-langfuse: health.maxErrorChars must be a safe integer of at least 32, got ${String(maxErrorChars)}`)
  }
  return { warningIntervalMillis, maxErrorChars }
}

/** Validate the opt-in Score channel before constructing either transport. */
function validateFeedbackScores(config: Config): ResolvedFeedbackScoresConfig | undefined {
  const value = config.feedbackScores
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`dsh-plugin-langfuse: feedbackScores must be an object, got ${JSON.stringify(value)}`)
  }
  const enabled = value.enabled ?? false
  if (typeof enabled !== 'boolean') {
    throw new Error(`dsh-plugin-langfuse: feedbackScores.enabled must be a boolean, got ${JSON.stringify(enabled)}`)
  }
  if (!enabled) return undefined

  const url = value.url
  if (typeof url !== 'string' || url.length === 0) {
    throw new Error('dsh-plugin-langfuse: feedbackScores.url is required when feedbackScores.enabled is true (the full https://.../api/public/scores endpoint)')
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`dsh-plugin-langfuse: feedbackScores.url is not a valid URL: ${JSON.stringify(url)}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`dsh-plugin-langfuse: feedbackScores.url must be http(s), got ${parsed.protocol}`)
  }

  const maxQueueSize = value.maxQueueSize ?? DEFAULT_SCORE_QUEUE_SIZE
  if (!Number.isSafeInteger(maxQueueSize) || maxQueueSize < 1) {
    throw new Error(`dsh-plugin-langfuse: feedbackScores.maxQueueSize must be a positive safe integer, got ${String(maxQueueSize)}`)
  }
  const requestTimeoutMillis = value.requestTimeoutMillis ?? DEFAULT_SCORE_REQUEST_TIMEOUT_MILLIS
  if (!Number.isFinite(requestTimeoutMillis) || requestTimeoutMillis <= 0 || requestTimeoutMillis > MAX_TIMER_DELAY_MILLIS) {
    throw new Error(`dsh-plugin-langfuse: feedbackScores.requestTimeoutMillis must be a positive finite number no greater than ${MAX_TIMER_DELAY_MILLIS}, got ${String(requestTimeoutMillis)}`)
  }
  return { url, maxQueueSize, requestTimeoutMillis }
}

/** Header selecting Langfuse's ingestion pipeline version. */
const INGESTION_VERSION_HEADER = 'x-langfuse-ingestion-version'

/**
 * Default the `x-langfuse-ingestion-version: 4` header: without it, newly
 * exported spans do not appear in real time on Langfuse's v4 data model. An
 * explicit `exporter.headers` entry (any casing) wins. A `HeadersFactory`
 * is wrapped so the same rule applies to the headers it resolves at export
 * time, including rotating credentials.
 */
export function withDefaultIngestionVersion(headers: OTLPExporterNodeConfigBase['headers']): OTLPExporterNodeConfigBase['headers'] {
  if (typeof headers === 'function') {
    return async () => withDefaultIngestionVersionObject(await headers())
  }
  return withDefaultIngestionVersionObject(headers)
}

/** Apply the ingestion default to one resolved headers object. */
function withDefaultIngestionVersionObject(headers: Record<string, string> | undefined): Record<string, string> {
  const explicit = Object.keys(headers ?? {}).some(key => key.toLowerCase() === INGESTION_VERSION_HEADER)
  if (explicit && headers !== undefined) return headers
  return { [INGESTION_VERSION_HEADER]: '4', ...headers }
}

/**
 * Fail loud on unusable identity values before any span carries them. These
 * checks also protect direct construction that bypasses Cordis/Schemastery.
 */
function validateCorrelation(config: Config): CorrelationConfig | undefined {
  const correlation = config.correlation
  if (correlation === undefined) return undefined
  if (correlation === null || typeof correlation !== 'object' || Array.isArray(correlation)) {
    throw new Error(`dsh-plugin-langfuse: correlation must be an object with optional userId/sessionId strings, got ${JSON.stringify(correlation)}`)
  }
  for (const field of ['userId', 'sessionId'] as const) {
    const value = correlation[field]
    if (value !== undefined && (typeof value !== 'string' || value.length === 0)) {
      throw new Error(`dsh-plugin-langfuse: correlation.${field} must be a non-empty string, got ${JSON.stringify(value)}`)
    }
  }
  return correlation
}

/**
 * Resolve the exporter's `headers`: the `auth` key pair becomes the Basic-auth
 * `authorization` header, or the deployment supplies its own — an explicit
 * `authorization` entry or the SDK's `HeadersFactory` function — never both,
 * never neither.
 */
function resolveAuthHeaders(config: Config): OTLPExporterNodeConfigBase['headers'] {
  const headers = config.exporter?.headers
  const explicit = typeof headers === 'function'
    ? headers
    : headers?.['authorization'] ?? headers?.['Authorization']
  const publicKey = config.auth?.publicKey
  const secretKey = config.auth?.secretKey
  const hasPair = publicKey !== undefined && publicKey.length > 0 && secretKey !== undefined && secretKey.length > 0
  if (explicit !== undefined && hasPair) {
    throw new Error('dsh-plugin-langfuse: set either auth.publicKey/secretKey or exporter.headers authorization, not both')
  }
  if (explicit !== undefined) return headers
  if (!hasPair) {
    throw new Error('dsh-plugin-langfuse: uploading modes require auth.publicKey and auth.secretKey (or an explicit exporter.headers authorization)')
  }
  return { ...headers, authorization: buildBasicAuthHeader(publicKey, secretKey) }
}

export default LangfuseSessionTelemetryBackend
