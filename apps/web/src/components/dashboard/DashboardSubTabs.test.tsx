import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { DashboardSubTabs } from './DashboardSubTabs'

const hubble = { available: false, isLoading: false }
const cost = { available: false, isLoading: false }
vi.mock('@/hooks/useHubbleAvailable', () => ({ useHubbleAvailable: () => hubble }))
vi.mock('@/hooks/useCostAvailable', () => ({ useCostAvailable: () => cost }))
vi.mock('@/hooks/useDashboardRange', () => ({ useDashboardRange: () => [60, () => {}] }))

function tabs() {
  render(
    <MemoryRouter>
      <DashboardSubTabs />
    </MemoryRouter>,
  )
}

describe('DashboardSubTabs — never hidden (B1)', () => {
  beforeEach(() => {
    Object.assign(hubble, { available: false, isLoading: false })
    Object.assign(cost, { available: false, isLoading: false })
  })

  it('keeps Reliability and Cost when their add-ons are missing, and says what each needs', () => {
    tabs()
    expect(screen.getByRole('link', { name: /Reliability/ })).toHaveTextContent('needs Hubble')
    expect(screen.getByRole('link', { name: /Cost/ })).toHaveTextContent('needs OpenCost')
    expect(screen.queryByText('Beta')).toBeNull()
  })

  it('drops the chip once the data flows, and Cost shows its Beta pill', () => {
    Object.assign(hubble, { available: true })
    Object.assign(cost, { available: true })
    tabs()
    expect(screen.getByRole('link', { name: /Reliability/ })).not.toHaveTextContent('needs')
    expect(screen.getByRole('link', { name: /Cost/ })).toHaveTextContent('Beta')
  })

  it('says nothing while it is still checking', () => {
    Object.assign(hubble, { isLoading: true })
    Object.assign(cost, { isLoading: true })
    tabs()
    expect(screen.queryByText(/needs/)).toBeNull()
  })
})
