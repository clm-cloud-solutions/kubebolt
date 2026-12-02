import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ClusterInfo } from '@/types/kubernetes'
import { ClusterExit, GlobalClusterList } from './SidebarClusters'

const cluster = (name: string, clusterId: string, active = false): ClusterInfo =>
  ({ name, context: `agent:${clusterId}`, displayName: name, clusterId, source: 'agent-proxy', agentConnected: true, active, server: '' }) as ClusterInfo

const CLUSTERS = [cluster('kind-kubebolt-dev', 'dev', true), cluster('kind-kubebolt-lab', 'lab')]
const mutate = vi.fn()

vi.mock('@/services/api', () => ({
  api: {
    listClusters: () => Promise.resolve(CLUSTERS),
    getInsightsSummary: () => Promise.resolve({ bySeverityCluster: { dev: { warning: 4 }, lab: {} }, bySeverity: {} }),
  },
}))
vi.mock('@/hooks/useSwitchCluster', () => ({ useSwitchCluster: () => ({ mutate, isPending: false }) }))

function renderAt(ui: React.ReactNode) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/home']}>
        <Routes>
          <Route path="/home" element={ui} />
          <Route path="/" element={<div>overview page</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('the sidebar’s door between the two altitudes', () => {
  beforeEach(() => mutate.mockReset())

  it('in global, lists the clusters worst first and enters one', async () => {
    renderAt(<GlobalClusterList collapsed={false} />)
    const dev = await screen.findByRole('button', { name: /kind-kubebolt-dev/ })
    expect(dev.textContent).toContain('4 warn')
    // The cluster you were in is marked, the others are not.
    expect(dev.textContent).toContain('last opened · 4 warn')
    expect(screen.getByRole('button', { name: /kind-kubebolt-lab/ }).textContent).not.toContain('last')
    const names = screen.getAllByRole('button').map((b) => b.textContent)
    expect(names[0]).toContain('kind-kubebolt-dev')
    expect(screen.getByRole('link', { name: /All clusters/ }).getAttribute('href')).toBe('/fleet')

    // Another cluster switches; the switch lands on its Overview.
    fireEvent.click(screen.getByRole('button', { name: /kind-kubebolt-lab/ }))
    expect(mutate).toHaveBeenCalledWith('agent:lab')

    // The cluster already selected goes straight in.
    fireEvent.click(dev)
    expect(await screen.findByText('overview page')).toBeTruthy()
  })

  it('inside a cluster, leads Home and leaves naming the cluster to the topbar', () => {
    renderAt(<ClusterExit collapsed={false} />)
    expect(screen.getByRole('link', { name: /Home/ }).getAttribute('href')).toBe('/home')
    // A name right over Overview read as a link to the dashboard and was not
    // one: the only link here is Home.
    expect(screen.getAllByRole('link')).toHaveLength(1)
    expect(screen.queryByText('kind-kubebolt-dev')).toBeNull()
    expect(screen.queryByText('Cluster')).toBeNull()
  })
})
