import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NodesPage } from './NodesPage'

// Two EKS node groups and a node in none: each node says its pool, and the
// list narrows to one pool.
const node = (name: string, pool: string, memoryPercent: number) => ({
  name, namespace: '', status: 'Ready', age: '1d', createdAt: '', annotations: {},
  labels: { 'node.kubernetes.io/instance-type': 'm6i.xlarge', 'topology.kubernetes.io/zone': 'us-east-1a' },
  pool, poolSource: pool ? 'eks' : '', memoryPercent, cpuAllocatable: 4000, memoryAllocatable: 16 * 2 ** 30,
})
const NODES = [node('ip-10-0-1-17', 'ng-a', 60), node('ip-10-0-2-35', 'ng-a', 50), node('ip-10-0-3-12', 'ng-b', 40), node('control-plane', '', 10)]

vi.mock('@/hooks/useResources', () => ({
  useResources: () => ({ data: { kind: 'nodes', items: NODES, total: NODES.length }, isLoading: false, error: null, refetch: vi.fn(), dataUpdatedAt: 0, isFetching: false }),
}))
vi.mock('@/hooks/useClusterOverview', () => ({ useClusterOverview: () => ({ data: undefined }) }))
vi.mock('@/hooks/useNodeStress', () => ({ useNodeStress: () => ({ stress: {} }), classifyPSI: () => 'ok', PSI_WARN: 0.1, PSI_CRIT: 0.25 }))
vi.mock('./NodesSummaryStrip', () => ({ NodesSummaryStrip: () => null }))
vi.mock('./NodeActionMenu', () => ({ NodeActionMenu: () => null }))
vi.mock('@/components/shared/DataFreshnessIndicator', () => ({ DataFreshnessIndicator: () => null }))
vi.mock('@tanstack/react-query', async (orig) => ({ ...(await orig<object>()), useQuery: () => ({ data: undefined, isLoading: true }) }))

describe('NodesPage', () => {
  it('names each node’s pool and narrows the list to one pool', () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/nodes']}>
          <NodesPage />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    expect(screen.getAllByText('pool ng-a · m6i.xlarge · us-east-1a')).toHaveLength(2)
    expect(screen.getByTitle('Pool ng-b · EKS node group')).toBeTruthy()

    const filter = screen.getByRole('group', { name: 'Filter by node pool' })
    expect(within(filter).getAllByRole('button').map((b) => b.textContent)).toEqual(['All 4', 'ng-a 2', 'ng-b 1', 'No pool 1'])

    fireEvent.click(within(filter).getByRole('button', { name: 'ng-b 1' }))
    expect(screen.getByText('1 of 4 nodes')).toBeTruthy()
    expect(screen.getByText('ip-10-0-3-12')).toBeTruthy()
    expect(screen.queryByText('ip-10-0-1-17')).toBeNull()

    fireEvent.click(within(filter).getByRole('button', { name: 'No pool 1' }))
    expect(screen.getByText('control-plane')).toBeTruthy()
    expect(screen.queryByText('ip-10-0-3-12')).toBeNull()
  })
})
