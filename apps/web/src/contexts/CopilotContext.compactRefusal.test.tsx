import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import React from 'react'
import type { CopilotStreamEvent } from '@/services/copilot/types'
import { CopilotRefusal } from '@/services/copilot/chat'

// Finding #116: «New session with summary» now stops where the chat stops. Its
// refusal must read as the chat's does (a limit, in the refusal's colour), not
// as a fault in red.

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'userA' }, isLoading: false, sessionReady: true, isAuthEnabled: true, isAuthenticated: true }),
}))
vi.mock('react-router-dom', () => ({ useLocation: () => ({ pathname: '/home' }) }))
vi.mock('@/hooks/useCopilotLayout', () => ({
  useCopilotLayout: () => ({
    layout: { mode: 'docked', dockedWidth: 400, floatingWidth: 400, floatingHeight: 600 },
    toggleMode: vi.fn(),
    setDockedWidth: vi.fn(),
    setFloatingSize: vi.fn(),
  }),
}))
vi.mock('@/services/api', () => ({
  api: {
    getConversation: () => Promise.reject(new Error('404')),
    getCopilotConfig: () => Promise.resolve({ enabled: true, provider: 'anthropic', model: 'claude' }),
    listClusters: () => Promise.resolve([]),
    patchConversation: vi.fn(),
    listConversations: vi.fn(),
    deleteConversation: vi.fn(),
  },
}))

const sendCopilotChat = vi.fn(async function* (): AsyncGenerator<CopilotStreamEvent> {
  yield { type: 'error', error: 'the model did not answer' }
  yield { type: 'done' }
})
const compactCopilotSession = vi.fn()
vi.mock('@/services/copilot/chat', async (orig) => ({
  ...(await orig<typeof import('@/services/copilot/chat')>()),
  sendCopilotChat: () => sendCopilotChat(),
  compactCopilotSession: (...args: unknown[]) => compactCopilotSession(...args),
}))

let useCopilot: typeof import('./CopilotContext').useCopilot
let CopilotProvider: typeof import('./CopilotContext').CopilotProvider

beforeEach(async () => {
  vi.clearAllMocks()
  localStorage.clear()
  const mod = await import('./CopilotContext')
  useCopilot = mod.useCopilot
  CopilotProvider = mod.CopilotProvider
})

function harness() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  qc.setQueryData(['clusters'], [{ context: 'cluster-a', active: true }] as never)
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>
      <CopilotProvider>{children}</CopilotProvider>
    </QueryClientProvider>
  )
  return renderHook(() => useCopilot(), { wrapper })
}

const CREDITS = "You've used all of this month's AI credits. Your allowance resets on the 1st of next month."

describe('«New session with summary» refused', () => {
  it('says the credits refusal as a limit, and a later fault as a fault', async () => {
    const { result } = harness()
    await waitFor(() => expect(result.current.activeClusterContext).toBe('cluster-a'))
    await act(async () => {
      await result.current.sendMessage('why is checkout failing?')
    })

    compactCopilotSession.mockRejectedValueOnce(new CopilotRefusal('credits', CREDITS))
    await act(async () => {
      await result.current.compactSession(true)
    })
    expect(result.current.error).toBe(CREDITS)
    expect(result.current.errorKind).toBe('credits')

    // A plain failure afterwards never inherits the refusal's kind.
    compactCopilotSession.mockRejectedValueOnce(new Error('copilot compact failed (500)'))
    await act(async () => {
      await result.current.compactSession(true)
    })
    expect(result.current.error).toBe('copilot compact failed (500)')
    expect(result.current.errorKind).toBeNull()
  })
})
