import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import * as ClientGateway from '@deepseek-ai/dsh-api-gateway/client'
import Registry from '@deepseek-ai/dsh-typert-registry'
import { RemoteAccessService } from '@deepseek-ai/dsh-api-remote-access'
import type { PeerScope, PeerId } from '@deepseek-ai/dsh-typert-protocol'
import { managedProfile } from './fixtures/managed-profile.ts'
import { ConnectionResultSchema, LANGFUSE_REMOTE } from '../src/remote.ts'
import { connectionApi } from '../src/client/api.ts'

describe('strict configuration Remote', () => {
  it('dispatches registered descriptors without source fallback and rejects malformed input', async () => {
    const { ctx } = await managedProfile()
    await ctx.plugin(RemoteAccessService)
    await ctx.plugin(TypertGatewayService)
    const peer: PeerScope = { id: 'test-owner' as PeerId, ctx, principal: { kind: 'owner' },
      signal: new AbortController().signal, interactions: 'none', dispose: async () => {} }
    const invoke = (method: string, args = {}) => ctx.typertGateway.invoke({ namespace: 'langfuseSettings', method, args, peer })
    const view = ConnectionResultSchema.parse(await invoke('describe'))
    expect(view.ok).toBe(true)
    expect(ctx.typert.local.get('langfuseSettings/save')?.parameters[0].codec.mode).toBe('strict')
    await expect(invoke('save', { request: { revision: -1, baseUrl: 'https://test.example', mode: 'FULL' } })).rejects.toMatchObject({ code: 'gateway/input-invalid' })
    await expect(invoke('save', { request: { revision: 0, baseUrl: 'https://test.example', mode: 'DISABLED', credentialId: 'arbitrary-record' } })).rejects.toMatchObject({ code: 'gateway/input-invalid' })
    expect(await ctx.credentials.listRecords()).toHaveLength(0)
    expect(LANGFUSE_REMOTE.descriptors.every(descriptor => descriptor.result.mode === 'strict')).toBe(true)
  })

  it('denies configuration reads and writes to non-owner peers without a grant', async () => {
    const { ctx } = await managedProfile()
    await ctx.plugin(RemoteAccessService)
    await ctx.plugin(TypertGatewayService)
    const peer: PeerScope = { id: 'untrusted-peer' as PeerId, ctx, principal: { kind: 'test-untrusted' } as never,
      signal: new AbortController().signal, interactions: 'none', dispose: async () => {} }
    for (const method of ['describe', 'clearCredentials']) {
      await expect(ctx.typertGateway.invoke({ namespace: 'langfuseSettings', method,
        args: method === 'describe' ? {} : { request: { revision: 0 } }, peer,
      })).rejects.toMatchObject({ code: 'remote-access/denied' })
    }
  })

  it('calls through the real Client namespace with the required dependency scope', async () => {
    const { ctx } = await managedProfile()
    await ctx.plugin(RemoteAccessService)
    await ctx.plugin(TypertGatewayService)
    const peer: PeerScope = { id: 'client-roundtrip' as PeerId, ctx, principal: { kind: 'owner' },
      signal: new AbortController().signal, interactions: 'none', dispose: async () => {} }
    const client = new Context()
    client.provide('connection', { interactions: 'none', rpc: {
      open: () => {}, call: async (_path: string, endpoint: string, payload: { args: Record<string, unknown> }) => {
        const [namespace, method] = endpoint.split('/')
        return { ok: true, value: await ctx.typertGateway.invoke({ namespace, method, args: payload.args, peer }) }
      },
    } } as never)
    try {
      await client.plugin(Registry)
      await client.plugin(ClientGateway)
      let result: unknown
      await client.plugin({ inject: ['remote'], apply: async scope => {
        await scope.remote.$mount(LANGFUSE_REMOTE)
        const calls = scope.inject(['remote.langfuseSettings'], async injected => {
          result = await connectionApi(injected).describe()
        })
        await calls
      } })
      expect(result).toMatchObject({ ok: true, value: { effective: { mode: 'DISABLED' } } })
    } finally { await client.fiber.dispose() }
  })
})
