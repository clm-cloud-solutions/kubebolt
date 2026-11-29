import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { NoticePreference } from '@/services/api'

const setPrefs = vi.fn()
let prefs: NoticePreference[] = []

vi.mock('@/services/api', async () => {
  const actual = await vi.importActual<typeof import('@/services/api')>('@/services/api')
  return {
    ...actual,
    api: {
      getNotificationPreferences: () => Promise.resolve({ kinds: prefs }),
      setNotificationPreferences: (kinds: unknown) => setPrefs(kinds),
    },
  }
})

import { NotificationsTab } from './NotificationsTab'

function renderTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <NotificationsTab />
    </QueryClientProvider>,
  )
}

const saveButton = () => screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement

beforeEach(() => {
  setPrefs.mockReset()
  prefs = [
    { kind: 'plans', inApp: true, locked: false },
    { kind: 'cluster_contact', inApp: true, locked: false },
    { kind: 'insight_critical', inApp: false, locked: false },
  ]
})

describe('NotificationsTab', () => {
  it('shows a box for each category, as the person left it', async () => {
    renderTab()
    const plans = (await screen.findByRole('checkbox', { name: 'Your Kobi Plans in your bell' })) as HTMLInputElement
    expect(plans.checked).toBe(true)
    expect(plans.disabled).toBe(false)
    expect((screen.getByRole('checkbox', { name: 'Your clusters in your bell' }) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByRole('checkbox', { name: 'Critical insights in your clusters in your bell' }) as HTMLInputElement).checked).toBe(false)
    expect(screen.queryByText(/Insight emails/)).toBeNull()
    expect(saveButton().disabled).toBe(true)
  })

  it('saves only what changed, when asked, and marks it unsaved until then', async () => {
    setPrefs.mockResolvedValue({ kinds: prefs.map((p) => (p.kind === 'plans' ? { ...p, inApp: false } : p)) })
    renderTab()
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Your Kobi Plans in your bell' }))
    expect(screen.getByText('Unsaved')).toBeTruthy()
    expect(setPrefs).not.toHaveBeenCalled()
    fireEvent.click(saveButton())
    await waitFor(() => expect(setPrefs).toHaveBeenCalledWith([{ kind: 'plans', inApp: false }]))
    expect(await screen.findByRole('status')).toBeTruthy()
  })

  it('says so when saving fails and keeps the change to try again', async () => {
    setPrefs.mockImplementation(async () => {
      throw new Error('Unknown notification kind')
    })
    renderTab()
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Your Kobi Plans in your bell' }))
    fireEvent.click(saveButton())
    expect((await screen.findByRole('alert')).textContent).toContain('Unknown notification kind')
    expect(saveButton().disabled).toBe(false)
  })
})
