/** Bind calls to a Context that explicitly injects remote.langfuseSettings. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { ConnectionApi } from './ConnectionForm.tsx'

export function connectionApi(ctx: Context): ConnectionApi {
  const unwrap = async <T>(result: Promise<RemoteResult<T>>): Promise<T> => {
    const response = await result
    if (!response.ok) throw new Error('Langfuse configuration is unavailable')
    return response.value
  }
  return {
    describe: () => unwrap(ctx.remote.langfuseSettings.describe()),
    save: request => unwrap(ctx.remote.langfuseSettings.save(request)),
    clearCredentials: request => unwrap(ctx.remote.langfuseSettings.clearCredentials(request)),
    testConnection: (request, signal) => unwrap(ctx.remote.langfuseSettings.testConnection(request, signal)),
  }
}
