/**
 * Release smoke: pack exactly what npm would publish, inspect the manifest,
 * install the tarball into an empty consumer, import its public entry, and
 * compose the bundled profile patch through the real DSH patch parser.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import * as ClientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { composeEntries, evaluatePluginCompatibility, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'

const root = process.cwd()
const sourceManifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const PACKAGE_NAME = sourceManifest.name
const PACKAGE_VERSION = sourceManifest.version
const temporary = mkdtempSync(join(tmpdir(), 'dsh-plugin-langfuse-package-'))
const cache = join(temporary, 'npm-cache')

try {
  const packed = JSON.parse(execFileSync('npm', [
    'pack',
    '--json',
    '--pack-destination', temporary,
    '--cache', cache,
  ], { cwd: root, encoding: 'utf8' }))
  assert.equal(packed.length, 1)
  const artifact = packed[0]
  assert.equal(artifact.name, PACKAGE_NAME)
  assert.equal(artifact.version, PACKAGE_VERSION)

  const files = new Set(artifact.files.map(file => file.path))
  for (const required of [
    'package.json',
    'cordis.patch.yml',
    'README.md',
    'README.zh.md',
    'lib/command.js',
    'lib/index.js',
    'lib/client.js',
    'lib/remote.js',
    'lib/setup.js',
    'lib/settings-controller.js',
    'lib/types/command.d.ts',
    'lib/types/index.d.ts',
    'src/command.ts',
    'src/index.ts',
  ]) assert(files.has(required), `packed artifact is missing ${required}`)
  for (const file of files) {
    assert(!file.startsWith('tests/'), `packed artifact leaked test file ${file}`)
    assert(!file.includes('.env'), `packed artifact leaked environment file ${file}`)
  }

  const consumer = join(temporary, 'consumer')
  mkdirSync(consumer)
  const tarball = join(temporary, artifact.filename)
  writeFileSync(join(consumer, 'package.json'), `${JSON.stringify({
    name: 'dsh-plugin-langfuse-clean-install',
    private: true,
    type: 'module',
    dependencies: { [PACKAGE_NAME]: `file:${tarball}` },
  }, null, 2)}\n`)
  execFileSync('npm', [
    'install',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--package-lock=false',
    '--cache', cache,
  ], { cwd: consumer, stdio: 'inherit' })

  const installedRoot = join(consumer, 'node_modules', PACKAGE_NAME)
  const installedManifest = JSON.parse(readFileSync(join(installedRoot, 'package.json'), 'utf8'))
  assert.equal(installedManifest.version, PACKAGE_VERSION)
  assert.equal(installedManifest.dsh?.bundle?.patch, './cordis.patch.yml')
  const runtimeVersion = sourceManifest.devDependencies['@deepseek-ai/dsh-session']
  assert.equal(evaluatePluginCompatibility(installedManifest, {}, runtimeVersion), undefined)
  const oldRuntime = evaluatePluginCompatibility(installedManifest, {}, '0.1.5-rc.1')
  assert.equal(oldRuntime?.exempted, false)
  assert.equal(Object.keys(oldRuntime.requirements).length, Object.keys(sourceManifest.peerDependencies).filter(name => name.startsWith('@deepseek-ai/dsh-')).length)
  const publicApi = await import(pathToFileURL(join(installedRoot, 'lib/index.js')).href)
  assert.equal(typeof publicApi.createDshTurnTraceId, 'function')
  assert.equal(typeof publicApi.FeedbackScoreSink, 'function')
  assert.equal(typeof publicApi.TelemetryHealthTracker, 'function')
  assert.equal(typeof publicApi.sanitizeTelemetryError, 'function')
  assert.equal(typeof publicApi.createLangfuseStatusReport, 'function')
  assert.equal(typeof publicApi.executeLangfuseCommand, 'function')
  assert.equal(typeof publicApi.formatLangfuseStatus, 'function')

  const patches = loadOverlayPatches('dsh-plugin-langfuse-package-smoke', join(installedRoot, 'cordis.patch.yml'))
  const warnings = []
  const entries = composeEntries([[
    { insert: [{ id: 'session-telemetry-otel', name: '@deepseek-ai/dsh-session-telemetry-otel', config: {} }] },
  ], patches], warning => warnings.push(warning))
  assert.deepEqual(warnings, [])
  const official = entries.find(entry => entry.id === 'session-telemetry-otel')
  const langfuse = entries.find(entry => entry.id === 'session-telemetry-langfuse')
  assert.equal(official?.disabled, true)
  assert.equal(langfuse?.name, PACKAGE_NAME)
  assert.deepEqual(langfuse?.inject, ['credentials', 'settings', 'typert'])
  assert.equal(langfuse?.config?.connection?.baseUrl, 'https://cloud.langfuse.com')
  assert.equal(langfuse?.config?.connection?.mode, 'DISABLED')
  assert.match(readFileSync(join(installedRoot, 'lib/client.js'), 'utf8'), /window\.__ModuleLoader__\.load/)
  assert.equal(installedManifest.dsh.client.platform, 'web')

  // Execute the shipped browser factory and its real Client Gateway scope.
  // Rendering primitives are host externals; DOM behavior is tested separately.
  let registration
  runInNewContext(readFileSync(join(installedRoot, 'lib/client.js'), 'utf8'), {
    window: { __ModuleLoader__: { load: value => { registration = value } } },
  })
  assert.equal(registration?.id, PACKAGE_NAME)
  const browserPlugin = registration.factory(name => {
    if (name === 'react/jsx-runtime') return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) }
    if (name === 'react' || name === '@deepseek-ai/dsh-client-ui-primitives') return {}
    throw new Error(`unexpected browser external ${name}`)
  })
  const client = new Context()
  let renderConfig
  const calls = []
  client.provide('connection', { interactions: 'none', rpc: {
    open: () => {}, call: async (_path, endpoint, payload) => {
      calls.push({ endpoint, payload })
      return { ok: true, value: { ok: false, code: 'package-scope-probe' } }
    },
  } })
  client.provide('locale', { register: () => () => {} })
  client.provide('slots', {
    inject: (_name, register) => register(),
    register: (options, render) => { assert.equal(options.key, PACKAGE_NAME); renderConfig = render; return () => {} },
  })
  try {
    await client.plugin(TypertRegistry)
    await client.plugin(ClientGateway)
    await client.plugin(browserPlugin)
    assert.equal(typeof renderConfig, 'function')
    const element = renderConfig({ t: key => key, view: 'page' })
    assert.deepEqual(await element.props.api.describe(), { ok: false, code: 'package-scope-probe' })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].endpoint, 'langfuseSettings/describe')
  } finally { await client.fiber.dispose() }

  console.log(`verified ${artifact.filename}: ${files.size} files, clean import, bundle composition`)
} finally {
  rmSync(temporary, { recursive: true, force: true })
}
