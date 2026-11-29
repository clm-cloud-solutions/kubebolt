import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const changePassword = vi.fn()

// A viewer: the account's tabs are for everyone, unlike Administration's.
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 'u1', username: 'ana', email: 'ana@example.com', name: 'Ana', role: 'viewer', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', org: { id: 'o1', name: 'Acme' }, team: { id: 't1', name: 'Platform', role: 'viewer' } },
    hasRole: () => false,
  }),
}))

vi.mock('@/services/api', async () => {
  const actual = await vi.importActual<typeof import('@/services/api')>('@/services/api')
  return {
    ...actual,
    api: {
      changePassword: (a: string, b: string) => changePassword(a, b),
      getNotificationPreferences: () => Promise.resolve({ kinds: [] }),
    },
  }
})

import { AccountSettingsPage } from './AccountSettingsPage'

function renderAt(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/settings" element={<AccountSettingsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function fillPassword(current: string, next: string, confirm: string) {
  fireEvent.change(screen.getByLabelText('Current password'), { target: { value: current } })
  fireEvent.change(screen.getByLabelText('New password'), { target: { value: next } })
  fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: confirm } })
}


// No beforeEach touching changePassword: with one, vitest 1.6 reported the
// refused test's rejection as unhandled although SecurityTab catches it (the
// alert renders). Each test sets its own implementation instead.
describe('AccountSettingsPage', () => {
  it('opens on the profile, for a viewer too, with the org and the team', () => {
    renderAt('/settings')
    expect(screen.getByRole('heading', { name: 'Profile' })).toBeTruthy()
    expect(screen.getByText('Acme')).toBeTruthy()
    expect(screen.getByText('Platform')).toBeTruthy()
    for (const tab of ['Profile', 'Security', 'Notifications']) expect(screen.getByRole('button', { name: tab })).toBeTruthy()
  })

  it('opens the tab the URL names', () => {
    renderAt('/settings?tab=security')
    expect(screen.getByRole('heading', { name: 'Security' })).toBeTruthy()
    expect(screen.getByLabelText('Current password')).toBeTruthy()
  })

  it('changes the password only when the new one is long enough and confirmed', async () => {
    changePassword.mockResolvedValue({ status: 'ok' })
    renderAt('/settings?tab=security')
    const save = screen.getByRole('button', { name: 'Change password' }) as HTMLButtonElement
    fillPassword('old-secret', 'new-secret-1', 'new-secret-2')
    expect(save.disabled).toBe(true)
    expect(screen.getByText('The two passwords do not match.')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: 'new-secret-1' } })
    expect(save.disabled).toBe(false)
    fireEvent.click(save)
    await waitFor(() => expect(changePassword).toHaveBeenCalledWith('old-secret', 'new-secret-1'))
    expect((await screen.findByRole('status')).textContent).toContain('Other devices were signed out')
  })

  it('says why a password change was refused', async () => {
    changePassword.mockImplementation(async () => {
      throw new Error('current password is incorrect')
    })
    renderAt('/settings?tab=security')
    fillPassword('wrong', 'new-secret-1', 'new-secret-1')
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    expect((await screen.findByRole('alert')).textContent).toContain('current password is incorrect')
  })
})
