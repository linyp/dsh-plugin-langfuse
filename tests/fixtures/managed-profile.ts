/** Real Loader, profile patches, Settings and credential storage; no real user files or credentials. */
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished } from 'vitest'
import { boot, initProfile, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import Settings from '@deepseek-ai/dsh-settings'
import Credentials from '@deepseek-ai/dsh-credentials-local'
import Typert from '@deepseek-ai/dsh-typert-registry'
import SessionStore from '@deepseek-ai/dsh-session'
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import type { Context } from '@deepseek-ai/cordis'
import { LangfuseSessionTelemetryBackend } from '../../src/index.ts'
import type { ConnectionEnvironment } from '../../src/connection.ts'

export async function managedProfile(env: ConnectionEnvironment = {}, backend = LangfuseSessionTelemetryBackend, advanced: Record<string, unknown> = {}) {
  const home = await mkdtemp(join(tmpdir(), 'langfuse-managed-'))
  const dir = join(home, 'profiles', 'desktop')
  initProfile(dir, ['test-bundle'])
  const bundle = join(dir, 'node_modules', 'test-bundle')
  await mkdir(bundle, { recursive: true })
  await writeFile(join(home, 'package.json'), '{"name":"managed-profile-fixture"}')
  await writeFile(join(home, '.env'), Object.entries(env).map(([key, value]) => `${key}=${value}`).join('\n'))
  await writeFile(join(bundle, 'package.json'), JSON.stringify({ name: 'test-bundle', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } } }))
  await writeFile(join(bundle, 'cordis.patch.yml'), JSON.stringify([{ insert: [
    { id: 'sessions', name: 'cordis:sessions' },
    { id: 'config-editor', name: 'cordis:editor' },
    { id: 'settings', name: 'cordis:settings' },
    { id: 'credentials', name: 'cordis:credentials', config: { path: join(home, '.credentials.yaml'), watch: false } },
    { id: 'typert', name: 'cordis:typert' },
    { id: 'session-telemetry-langfuse', name: 'cordis:langfuse', inject: ['credentials', 'settings', 'typert'], config: { connection: {}, ...advanced } },
  ] }]))
  await writeFile(join(dir, 'cordis.yml'), '[]\n')
  const profile: ProfileContext = {
    name: 'desktop', startedBundles: ['test-bundle'], dir, patchPath: join(dir, 'cordis.patch.yml'),
    installAnchor: join(home, 'package.json'), cwd: home, home, overlays: [], telemetryDisabledEnv: undefined,
  }
  const contexts: Context[] = []
  const start = async () => {
    const ctx = await boot('managed-profile', join(dir, 'cordis.yml'), readProfilePatches('managed-profile', profile), ctx => {
      ctx.provide('profileContext', profile)
      ctx.provide('launchEnvironment', createLaunchEnvironmentSnapshot([{ source: 'user-env', values: env, path: join(home, '.env') }]))
      Object.assign(ctx.loader.builtins, { editor: ConfigEditor, settings: Settings, credentials: Credentials, typert: Typert, sessions: SessionStore, langfuse: backend })
    })
    contexts.push(ctx)
    return ctx
  }
  onTestFinished(async () => {
    for (const ctx of contexts.reverse()) await ctx.fiber.dispose()
    await rm(home, { recursive: true, force: true })
  })
  return { ctx: await start(), start, home, dir, profile }
}
