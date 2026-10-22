/** Strict, browser-safe RPC contract. Schemas are the single Host/Client source of truth. */
import { z } from 'zod'
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info'
import type { TypertRemoteMethodSpec, RemoteResult } from '@deepseek-ai/dsh-typert-protocol'

const mode = z.enum(['DISABLED', 'FEEDBACK_ONLY', 'FULL'])
const sources = z.object({ baseUrl: z.string(), mode: z.string(), credentials: z.string() }).strict()
const locked = z.object({ baseUrl: z.boolean(), mode: z.boolean(), credentials: z.boolean() }).strict()
export const ConnectionViewSchema = z.object({
  revision: z.number().int().nonnegative(), writable: z.boolean(), hasStoredCredentials: z.boolean(),
  saved: z.object({ baseUrl: z.string(), mode }).strict(),
  effective: z.object({
    baseUrl: z.string(), mode, requestedMode: mode, sources, locked, issues: z.array(z.string()),
    publicKeyConfigured: z.boolean(), secretKeyConfigured: z.boolean(),
  }).strict(),
  running: z.object({ baseUrl: z.string(), mode, pendingRestart: z.boolean(), stopped: z.boolean() }).strict(),
  delivery: z.object({
    state: z.string(), traces: z.object({ state: z.string(), successfulBatches: z.number(), failedBatches: z.number() }).strict(),
    scores: z.object({ state: z.string(), delivered: z.number(), failed: z.number(), queued: z.number() }).strict(),
  }).strict(),
}).strict()
export type ConnectionView = z.infer<typeof ConnectionViewSchema>
export const SaveConnectionSchema = z.object({
  revision: z.number().int().nonnegative(), baseUrl: z.string().max(2048), mode,
  publicKey: z.string().max(4096).optional(), secretKey: z.string().max(4096).optional(),
}).strict()
export type SaveConnectionRequest = z.infer<typeof SaveConnectionSchema>
export const ClearConnectionSchema = z.object({ revision: z.number().int().nonnegative() }).strict()
export const TestConnectionSchema = z.object({
  baseUrl: z.string().max(2048), publicKey: z.string().max(4096).optional(), secretKey: z.string().max(4096).optional(),
}).strict()
export type TestConnectionRequest = z.infer<typeof TestConnectionSchema>
export const ConnectionTestSchema = z.object({
  ok: z.boolean(), code: z.string(), projects: z.array(z.object({ id: z.string(), name: z.string() }).strict()),
}).strict()
export const ConnectionResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), value: ConnectionViewSchema }).strict(),
  z.object({ ok: z.literal(false), code: z.string() }).strict(),
])
export type ConnectionResult = z.infer<typeof ConnectionResultSchema>

function descriptor(name: string, input: z.ZodType | undefined, output: z.ZodType, cancel = false): TypertRemoteMethodSpec {
  const codec = (schema: z.ZodType, part: string) => ({ mode: 'strict' as const, typeSymbol: `dsh-plugin-langfuse#${name}/${part}`, create: () => schema })
  return {
    service: 'langfuseSettings', invocation: { kind: 'direct' },
    parameters: input ? [{ name: 'request', source: 'json', codec: codec(input, 'request'), strictCodec: codec(input, 'request') }] : [],
    result: codec(output, 'result'), ...(cancel ? { cancellation: { parameter: 'signal' as const } } : {}),
  }
}

export const LANGFUSE_REMOTE = createTypertRemoteInfo({
  package: 'dsh-plugin-langfuse', methods: {
    'langfuseSettings/describe': descriptor('describe', undefined, ConnectionResultSchema),
    'langfuseSettings/save': descriptor('save', SaveConnectionSchema, ConnectionResultSchema),
    'langfuseSettings/clearCredentials': descriptor('clearCredentials', ClearConnectionSchema, ConnectionResultSchema),
    'langfuseSettings/testConnection': descriptor('testConnection', TestConnectionSchema, ConnectionTestSchema, true),
  },
}, z)

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteNamespaceMap {
    langfuseSettings: {
      describe(): Promise<RemoteResult<ConnectionResult>>
      save(request: SaveConnectionRequest): Promise<RemoteResult<ConnectionResult>>
      clearCredentials(request: { revision: number }): Promise<RemoteResult<ConnectionResult>>
      testConnection(request: TestConnectionRequest, signal?: AbortSignal): Promise<RemoteResult<z.infer<typeof ConnectionTestSchema>>>
    }
  }
}
