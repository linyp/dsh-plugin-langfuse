/** Desktop form; reads are local-only, writes and network tests require explicit actions. */
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConnectionResult, ConnectionView, SaveConnectionRequest, TestConnectionRequest } from '../remote.ts'
import type { ConnectionTestResult, ConnectionMode } from '../connection.ts'
import { errorKey, type LocaleKey } from './locales.ts'

export interface ConnectionApi {
  describe(): Promise<ConnectionResult>
  save(request: SaveConnectionRequest): Promise<ConnectionResult>
  clearCredentials(request: { revision: number }): Promise<ConnectionResult>
  testConnection(request: TestConnectionRequest, signal: AbortSignal): Promise<ConnectionTestResult>
}
export type Translate = (key: LocaleKey) => string
const section: CSSProperties = { display: 'grid', gap: 12, paddingBlock: 16, borderBottom: '1px solid var(--border-color, #8884)' }
const field: CSSProperties = { display: 'grid', gap: 6 }
const hint: CSSProperties = { fontSize: 12, opacity: 0.75, margin: 0 }

export function ConnectionForm({ api, t }: { api: ConnectionApi; t: Translate }) {
  const [view, setView] = useState<ConnectionView>()
  const [baseUrl, setBaseUrl] = useState('https://cloud.langfuse.com')
  const [mode, setMode] = useState<ConnectionMode>('DISABLED')
  const [publicKey, setPublicKey] = useState(''), [secretKey, setSecretKey] = useState('')
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('')
  const [test, setTest] = useState<ConnectionTestResult>()
  const alive = useRef(true), abort = useRef<AbortController | undefined>(undefined)

  const adopt = (next: ConnectionView, inputs: boolean) => {
    setView(next)
    if (inputs) { setBaseUrl(next.effective.baseUrl); setMode(next.effective.requestedMode) }
  }
  const load = async (inputs: boolean) => {
    setBusy(true); setError('')
    try {
      const result = await api.describe()
      if (!alive.current) return
      if (result.ok) adopt(result.value, inputs)
      else setError(t(errorKey(result.code)))
    } catch { if (alive.current) setError(t('unavailable')) }
    finally { if (alive.current) setBusy(false) }
  }
  useEffect(() => {
    alive.current = true
    void load(true)
    return () => { alive.current = false; abort.current?.abort() }
  }, [api])

  const commit = async (clear: boolean) => {
    if (!view) return
    setBusy(true); setError(''); setNotice(''); setTest(undefined)
    try {
      const result = clear ? await api.clearCredentials({ revision: view.revision }) : await api.save({
        revision: view.revision, baseUrl, mode,
        ...(publicKey ? { publicKey } : {}), ...(secretKey ? { secretKey } : {}),
      })
      if (!alive.current) return
      if (result.ok) {
        adopt(result.value, true); setPublicKey(''); setSecretKey('')
        setNotice(t(clear ? 'cleared' : 'saved'))
      } else {
        setError(t(errorKey(result.code)))
        // A failed multi-store operation may have persisted a subset. Re-read without losing the draft.
        const fresh = await api.describe()
        if (alive.current && fresh.ok) setView(fresh.value)
      }
    } catch { if (alive.current) setError(t('failure')) }
    finally { if (alive.current) setBusy(false) }
  }
  const check = async () => {
    setBusy(true); setError(''); setNotice(''); setTest(undefined)
    abort.current = new AbortController()
    try {
      const result = await api.testConnection({ baseUrl,
        ...(publicKey ? { publicKey } : {}), ...(secretKey ? { secretKey } : {}),
      }, abort.current.signal)
      if (alive.current) setTest(result)
    } catch { if (alive.current) setError(t('failure')) }
    finally { if (alive.current) setBusy(false) }
  }
  const source = (value: string) => value === 'environment' ? t('environment') : value === 'deployment' ? t('deployment') : value === 'form' ? t('sourceForm') : t('sourceDefault')
  const modeText = (value: string) => t(value === 'FULL' ? 'full' : value === 'FEEDBACK_ONLY' ? 'feedback' : 'disabled')
  const stateText = (value: string) => t(value === 'healthy' ? 'stateHealthy' : value === 'degraded' ? 'stateDegraded' : value === 'stopped' ? 'stateStopped' : value === 'disabled' ? 'stateDisabled' : 'stateStarting')
  const canEdit = Boolean(view?.writable && !busy)
  return <div style={{ maxWidth: 760, display: 'grid', gap: 12 }} aria-busy={busy}>
    <p>{t('intro')}</p>
    {!view && !error ? <p role="status">{t('loading')}</p> : null}
    {error ? <p role="alert">{error}</p> : null}
    {notice ? <p role="status">{notice}</p> : null}
    {view ? <>
      {!view.writable ? <p>{t('readonly')}</p> : null}
      <form onSubmit={event => { event.preventDefault(); void commit(false) }}>
        <section style={section}>
          <label style={field}>
            {t('address')}
            <Input type="url" aria-label={t('address')} value={baseUrl} autoComplete="off" disabled={!canEdit || view.effective.locked.baseUrl}
              onChange={event => { setBaseUrl(event.target.value); setTest(undefined) }} />
            <span style={hint}>{source(view.effective.sources.baseUrl)}</span>
          </label>
          <label style={field}>
            {t('publicKey')} · {t(view.effective.publicKeyConfigured ? 'configured' : 'missing')}
            <Input type="password" aria-label={t('publicKey')} value={publicKey} autoComplete="new-password" maxLength={4096}
              disabled={!canEdit || view.effective.locked.credentials} onChange={event => { setPublicKey(event.target.value); setTest(undefined) }} />
          </label>
          <label style={field}>
            {t('secretKey')} · {t(view.effective.secretKeyConfigured ? 'configured' : 'missing')}
            <Input type="password" aria-label={t('secretKey')} value={secretKey} autoComplete="new-password" maxLength={4096}
              disabled={!canEdit || view.effective.locked.credentials} onChange={event => { setSecretKey(event.target.value); setTest(undefined) }} />
          </label>
          <p style={hint}>{view.effective.locked.credentials ? source(view.effective.sources.credentials) : t('retain')}</p>
          {view.effective.issues.length ? <p role="status">{t(errorKey(view.effective.issues[0]))}</p> : null}
          <label style={field}>
            {t('mode')}
            <select aria-label={t('mode')} value={mode} disabled={!canEdit || view.effective.locked.mode}
              onChange={event => { setMode(event.target.value as ConnectionMode) }} style={{ padding: 8, font: 'inherit', color: 'inherit', background: 'inherit' }}>
              <option value="DISABLED">{t('disabled')}</option><option value="FEEDBACK_ONLY">{t('feedback')}</option><option value="FULL">{t('full')}</option>
            </select>
            <span style={hint}>{view.effective.locked.mode ? source(view.effective.sources.mode) : t('modeHint')}</span>
          </label>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button type="submit" variant="primary" disabled={!canEdit}>{t('save')}</Button>
            <Button type="button" disabled={busy || view.effective.sources.baseUrl === 'deployment'} onClick={() => { void check() }}>{t('test')}</Button>
          </div>
          <p style={hint}>{t('testHint')}</p>
          {test ? <p role={test.ok ? 'status' : 'alert'}>{test.ok
            ? `${t('authenticated')}: ${test.projects.map(project => `${project.name} (${project.id})`).join(', ')}`
            : t(errorKey(test.code))}</p> : null}
        </section>
      </form>
      {view.running.pendingRestart ? <p role="status">{t(view.running.stopped ? 'restartStopped' : 'restart')}</p> : null}
      <section style={section}>
        <strong>{t('runtime')}</strong>
        <div>{t('target')}: {view.running.baseUrl}</div>
        <div>{t('mode')}: {view.running.stopped ? t('stopped') : modeText(view.running.mode)}</div>
        <strong>{t('delivery')}: {stateText(view.delivery.state)}</strong>
        <div>{t('traces')}: {view.delivery.traces.successfulBatches} / {view.delivery.traces.failedBatches}</div>
        <div>{t('scores')}: {view.delivery.scores.delivered} / {view.delivery.scores.failed} / {view.delivery.scores.queued}</div>
        {!view.delivery.traces.successfulBatches && !view.delivery.scores.delivered ? <p style={hint}>{t('noUpload')}</p> : null}
      </section>
      <Button type="button" disabled={!canEdit || view.effective.locked.credentials || !view.hasStoredCredentials}
        onClick={() => { void commit(true) }}>{t('clear')}</Button>
    </> : null}
    <div><Button type="button" disabled={busy} onClick={() => { void load(!view) }}>{t('refresh')}</Button></div>
  </div>
}
