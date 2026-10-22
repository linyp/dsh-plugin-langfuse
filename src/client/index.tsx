/** Browser half, loaded by Harness only when this plugin is enabled. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import { LANGFUSE_REMOTE } from '../remote.ts'
import { ConnectionForm } from './ConnectionForm.tsx'
import { connectionApi } from './api.ts'
import { en, zh, type LocaleKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { langfuse: LocaleKey }
}

export const inject = ['slots', 'locale', 'remote']

export async function apply(ctx: Context): Promise<void> {
  ctx.effect(() => ctx.locale.register('langfuse', { en, zh }), 'langfuse: translations')
  const dispose = await ctx.remote.$mount(LANGFUSE_REMOTE)
  ctx.effect(() => dispose, 'langfuse: configuration RPC client')
  ctx.inject(['remote.langfuseSettings'], scope => {
    const api = connectionApi(scope)
    scope.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
      name: 'plugins.bundle.config', key: 'dsh-plugin-langfuse', locale: 'langfuse',
    }, ({ t }) => <ConnectionForm api={api} t={t} />)), 'langfuse: plugin configuration page')
  })
}
