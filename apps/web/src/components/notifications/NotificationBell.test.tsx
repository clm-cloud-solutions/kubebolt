import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { Notice, NoticeCounts } from '@/services/api'

// The bell's contract: three counter states and the «9+», an accessible name
// that says what is waiting, no bell where the API has none, the panel's
// groups in order, and «read» shown the moment a notice is opened.

const navigate = vi.fn()
const openInCluster = vi.fn()

vi.mock('react-router-dom', () => ({ useNavigate: () => navigate }))
vi.mock('@/hooks/useOpenInCluster', () => ({ useOpenInCluster: () => ({ open: openInCluster }) }))
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'u1', username: 'ana', role: 'editor' }, isAuthEnabled: true }),
}))

let counts: NoticeCounts | Error = { needsYou: 0, info: 0, latestAt: null }
let items: Notice[] = []
const markRead = vi.fn((_id: string) => Promise.resolve())
const markAll = vi.fn(() => Promise.resolve())

vi.mock('@/services/api', async () => {
  const actual = await vi.importActual<typeof import('@/services/api')>('@/services/api')
  return {
    ...actual,
    api: {
      getNotificationCounts: () => (counts instanceof Error ? Promise.reject(counts) : Promise.resolve(counts)),
      listNotifications: () => Promise.resolve({ items }),
      markNotificationRead: (id: string) => markRead(id),
      markAllNotificationsRead: () => markAll(),
    },
  }
})

import { ApiError } from '@/services/api'
import { NotificationBell } from './NotificationBell'

function wrap(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>)
}

const notice = (id: string, over: Partial<Notice> = {}): Notice => ({
  id,
  kind: 'plan_verified',
  needsAction: false,
  title: `Title ${id}`,
  createdAt: '2026-12-01T10:00:00Z',
  updatedAt: '2026-12-01T10:00:00Z',
  read: false,
  ...over,
})

beforeEach(() => {
  navigate.mockReset()
  openInCluster.mockReset()
  markRead.mockClear()
  markAll.mockClear()
  items = []
})

describe('NotificationBell', () => {
  it('shows the red count, capped at 9+, and says it in its name', async () => {
    counts = { needsYou: 12, info: 3, latestAt: '2026-12-01T10:00:00Z' }
    wrap(<NotificationBell />)
    const btn = await screen.findByRole('button', { name: 'Notifications, 12 need you, 15 unread' })
    expect(btn.textContent).toContain('9+')
  })

  it('shows a dot, not a number, when everything unread is informative', async () => {
    counts = { needsYou: 0, info: 2, latestAt: '2026-12-01T10:00:00Z' }
    wrap(<NotificationBell />)
    const btn = await screen.findByRole('button', { name: 'Notifications, 2 unread' })
    expect(btn.textContent).toBe('')
    expect(btn.querySelectorAll('span').length).toBe(1)
  })

  it('shows nothing extra when nothing is unread', async () => {
    counts = { needsYou: 0, info: 0, latestAt: null }
    wrap(<NotificationBell />)
    const btn = await screen.findByRole('button', { name: 'Notifications, nothing unread' })
    expect(btn.querySelectorAll('span').length).toBe(0)
  })

  it('does not render where the API has no bell', async () => {
    counts = new ApiError(404, 'Notifications are not available')
    const { container } = wrap(<NotificationBell />)
    await waitFor(() => expect(container.innerHTML).toBe(''))
  })

  it('lists «Needs you» before «For your information» and marks an opened notice read at once', async () => {
    counts = { needsYou: 1, info: 1, latestAt: '2026-12-01T10:00:00Z' }
    items = [
      notice('info-1', { updatedAt: '2026-12-01T11:00:00Z' }),
      notice('appr-1', { kind: 'approval_waiting', needsAction: true, link: '/autopilot', cluster: { id: 'c1', name: 'prod' } }),
    ]
    wrap(<NotificationBell />)
    fireEvent.click(await screen.findByRole('button', { name: /^Notifications,/ }))
    const panel = await screen.findByRole('dialog', { name: 'Notifications' })
    await within(panel).findByText('Title appr-1')
    const text = panel.textContent ?? ''
    expect(text.indexOf('Needs you')).toBeLessThan(text.indexOf('For your information'))
    expect(text.indexOf('Title appr-1')).toBeLessThan(text.indexOf('Title info-1'))

    // The server has not answered yet: what changes now is the optimistic part.
    markRead.mockImplementationOnce(() => new Promise(() => {}))
    fireEvent.click(within(panel).getByText('Title appr-1'))
    await waitFor(() => expect(markRead).toHaveBeenCalledWith('appr-1'))
    // A notice of a cluster opens inside that cluster.
    expect(openInCluster).toHaveBeenCalledWith('c1', '/autopilot')
    // The counter dropped before the server answered.
    await screen.findByRole('button', { name: 'Notifications, 1 unread' })
  })

  it('closes on Escape and gives the focus back to the bell', async () => {
    counts = { needsYou: 0, info: 0, latestAt: null }
    wrap(<NotificationBell />)
    const btn = await screen.findByRole('button', { name: /^Notifications,/ })
    fireEvent.click(btn)
    await screen.findByRole('dialog', { name: 'Notifications' })
    await screen.findByText("You're all caught up")
    expect(screen.getByRole('button', { name: /Mark all as read/ })).toHaveProperty('disabled', true)
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(document.activeElement).toBe(btn)
  })

  it('«Mark all as read» is off with nothing unread and clears the counter when used', async () => {
    counts = { needsYou: 0, info: 2, latestAt: '2026-12-01T10:00:00Z' }
    items = [notice('a'), notice('b')]
    wrap(<NotificationBell />)
    fireEvent.click(await screen.findByRole('button', { name: /^Notifications,/ }))
    const panel = await screen.findByRole('dialog', { name: 'Notifications' })
    await within(panel).findByText('Title a')
    markAll.mockImplementationOnce(() => new Promise(() => {}))
    fireEvent.click(within(panel).getByRole('button', { name: /Mark all as read/ }))
    await waitFor(() => expect(markAll).toHaveBeenCalled())
    await screen.findByRole('button', { name: 'Notifications, nothing unread' })
  })
})
