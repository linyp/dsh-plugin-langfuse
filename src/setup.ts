/** Optional managed-deployment layer. Imported only when the bundle opts into connection settings. */
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-typert-registry'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import type { Config } from './index.ts'
import { DEFAULT_CONNECTION, captureConnectionEnvironment } from './connection.ts'
import { ConnectionManager, LangfuseSettingsController, type ManagedBackend } from './settings-controller.ts'
import { LANGFUSE_REMOTE } from './remote.ts'

export async function installConnectionSetup(
  ctx: Context, config: Config, raw: Record<string, unknown>, backend: ManagedBackend,
): Promise<void> {
  const environment = launchEnvironmentOf(ctx)
  const env = captureConnectionEnvironment(Object.fromEntries([
    'LANGFUSE_HOST', 'LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY', 'LANGFUSE_TELEMETRY_MODE',
  ].flatMap(name => {
    const entry = environment.get(name)
    return entry ? [[name, entry.value]] : []
  })))
  const deploymentOverride = ['mode', 'auth', 'exporter'].some(key => Object.hasOwn(raw, key))
  const manager = new ConnectionManager({
    namespace: ctx.fiber.entry?.options.id ?? 'session-telemetry-langfuse',
    settings: ctx.get('settings'), credentials: ctx.get('credentials'),
    read: () => config.connection?.get() ?? DEFAULT_CONNECTION,
    environment: env, backend, deploymentOverride,
  })
  const connection = await manager.resolve()
  const credentialId = manager.owner.read().credentialId
  const headers = async (): Promise<Record<string, string>> => {
    const pair = connection.sources.credentials === 'environment'
      ? connection.credentials : await manager.readCredentials(credentialId)
    if (!pair) throw new Error('Langfuse credentials are unavailable')
    return { authorization: `Basic ${Buffer.from(`${pair.publicKey}:${pair.secretKey}`).toString('base64')}` }
  }
  const hasCustomAuth = Boolean(config.auth || config.exporter?.headers)
  const resolved: Config = {
    ...config,
    mode: (Object.hasOwn(raw, 'mode') ? config.mode : connection.mode) as Config['mode'],
    exporter: {
      ...config.exporter,
      url: config.exporter?.url ?? `${connection.baseUrl}/api/public/otel/v1/traces`,
      ...(hasCustomAuth ? {} : { headers }),
    },
    feedbackScores: {
      enabled: Boolean(connection.credentials), url: `${connection.baseUrl}/api/public/scores`, ...config.feedbackScores,
    },
  }
  backend.start(resolved)
  let destination = connection.baseUrl
  if (deploymentOverride && resolved.exporter?.url) {
    try {
      const url = new URL(resolved.exporter.url)
      url.username = ''; url.password = ''; url.search = ''; url.hash = ''
      destination = url.href.replace(/\/api\/public\/otel\/v1\/traces\/?$/, '').replace(/\/+$/, '')
    } catch { /* A disabled deployment may intentionally omit a usable endpoint. */ }
  }
  manager.markRunning({ ...connection, baseUrl: destination, mode: resolved.mode ?? 'DISABLED', requestedMode: resolved.mode ?? 'DISABLED',
    credentials: config.auth?.publicKey && config.auth.secretKey ? { publicKey: config.auth.publicKey, secretKey: config.auth.secretKey } : connection.credentials,
  }, hasCustomAuth)
  // Shutdown is idempotent in the original backend. It also runs when the bundle is disabled.
  ctx.effect(() => () => backend.stop(), 'langfuse: managed connection shutdown')

  ctx.inject(['settings'], scope => {
    scope.effect(() => scope.settings.configure({ auto: false }, ctx.fiber), 'langfuse: custom configuration page')
  })
  ctx.inject(['typert'], scope => {
    scope.effect(() => scope.typert.register({
      package: 'dsh-plugin-langfuse', face: 'host', schemas: [],
      model: { services: [], objects: [], events: [] }, invocations: LANGFUSE_REMOTE.descriptors,
    }), 'langfuse: strict configuration RPC')
    scope.plugin(LangfuseSettingsController, manager)
  })
}
