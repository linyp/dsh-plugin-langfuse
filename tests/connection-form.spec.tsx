// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ConnectionForm, type ConnectionApi } from '../src/client/ConnectionForm.tsx'
import { en } from '../src/client/locales.ts'
import type { ConnectionView } from '../src/remote.ts'

afterEach(cleanup)
const view = (): ConnectionView => ({
  revision: 0, writable: true, hasStoredCredentials: false,
  saved: { baseUrl: 'https://cloud.langfuse.com', mode: 'DISABLED' },
  effective: { baseUrl: 'https://cloud.langfuse.com', mode: 'DISABLED', requestedMode: 'DISABLED', issues: ['missing-public-key', 'missing-secret-key'],
    publicKeyConfigured: false, secretKeyConfigured: false,
    sources: { baseUrl: 'default', mode: 'form', credentials: 'default' }, locked: { baseUrl: false, mode: false, credentials: false } },
  running: { baseUrl: 'https://cloud.langfuse.com', mode: 'DISABLED', pendingRestart: false, stopped: false },
  delivery: { state: 'disabled', traces: { state: 'disabled', successfulBatches: 0, failedBatches: 0 }, scores: { state: 'disabled', delivered: 0, failed: 0, queued: 0 } },
})
function api(current = view()) {
  return {
    describe: vi.fn<ConnectionApi['describe']>().mockResolvedValue({ ok: true, value: current }),
    save: vi.fn<ConnectionApi['save']>().mockResolvedValue({ ok: true, value: { ...current, hasStoredCredentials: true, running: { ...current.running, pendingRestart: true } } }),
    clearCredentials: vi.fn<ConnectionApi['clearCredentials']>().mockResolvedValue({ ok: true, value: current }),
    testConnection: vi.fn<ConnectionApi['testConnection']>().mockResolvedValue({ ok: true, code: 'authenticated', projects: [{ id: 'project-id', name: 'My project' }] }),
  }
}
const t = (key: keyof typeof en) => en[key]

describe('desktop connection form', () => {
  it('opens without writes or external authentication checks, then saves only on explicit action', async () => {
    const client = api()
    const first = render(<ConnectionForm api={client} t={t} />)
    await screen.findByLabelText('Collection mode')
    expect(client.save).not.toHaveBeenCalled()
    expect(client.testConnection).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText(/Public Key/), { target: { value: 'pk-draft' } })
    fireEvent.change(screen.getByLabelText(/Secret Key/), { target: { value: 'sk-draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText(en.restart)
    expect(client.save).toHaveBeenCalledWith(expect.objectContaining({ mode: 'DISABLED', publicKey: 'pk-draft', secretKey: 'sk-draft', revision: 0 }))
    expect((screen.getByLabelText(/Secret Key/) as HTMLInputElement).value).toBe('')
    expect(client.testConnection).not.toHaveBeenCalled()
    first.unmount()
  })
  it('checks project authentication without saving or changing collection mode', async () => {
    const client = api()
    render(<ConnectionForm api={client} t={t} />)
    await screen.findByLabelText('Collection mode')
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))
    await screen.findByText(/My project \(project-id\)/)
    expect(client.save).not.toHaveBeenCalled()
    expect((screen.getByLabelText('Collection mode') as HTMLSelectElement).value).toBe('DISABLED')
  })
  it('locks environmental values and never displays saved key material', async () => {
    const current = view()
    current.effective.sources = { baseUrl: 'environment', mode: 'environment', credentials: 'environment' }
    current.effective.locked = { baseUrl: true, mode: true, credentials: true }
    current.effective.publicKeyConfigured = current.effective.secretKeyConfigured = true
    render(<ConnectionForm api={api(current)} t={t} />)
    const input = await screen.findByLabelText(/Secret Key/)
    expect((input as HTMLInputElement).disabled).toBe(true)
    expect((input as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('Collection mode') as HTMLSelectElement).disabled).toBe(true)
    expect(screen.getAllByText(en.environment).length).toBeGreaterThan(0)
  })
  it('retains the draft after a rejected save and refreshes the actual state', async () => {
    const client = api()
    client.save.mockResolvedValue({ ok: false, code: 'save-failed-refresh' })
    render(<ConnectionForm api={client} t={t} />)
    await screen.findByLabelText('Collection mode')
    fireEvent.change(screen.getByLabelText(/Secret Key/), { target: { value: 'sk-retry' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByRole('alert')
    await waitFor(() => expect(client.describe).toHaveBeenCalledTimes(2))
    expect((screen.getByLabelText(/Secret Key/) as HTMLInputElement).value).toBe('sk-retry')
  })
  it('reports a stopped connection after clearing keys without claiming the old connection is still running', async () => {
    const current = view()
    current.hasStoredCredentials = true
    const client = api(current)
    client.clearCredentials.mockResolvedValue({ ok: true, value: {
      ...current, hasStoredCredentials: false,
      running: { ...current.running, stopped: true, pendingRestart: true },
      delivery: { ...current.delivery, state: 'stopped' },
    } })
    render(<ConnectionForm api={client} t={t} />)
    fireEvent.click(await screen.findByRole('button', { name: en.clear }))
    await screen.findByText(en.restartStopped)
    expect(screen.queryByText(en.restart)).toBeNull()
    expect(client.clearCredentials).toHaveBeenCalledWith({ revision: 0 })
    expect(client.testConnection).not.toHaveBeenCalled()
  })
})
