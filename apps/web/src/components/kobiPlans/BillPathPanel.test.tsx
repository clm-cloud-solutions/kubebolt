import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { BillPathBody, rightsizingWords } from './BillPathPanel'
import type { PlanBillPath } from '@/types/kobiPlans'

// Finding #115: a right-sizing plan fits requests both ways. The bill's path
// shows what it frees and what its raised requests reserve more, apart, and
// neither in the total: the nodes stay.
describe('BillPathBody', () => {
  const mi = 1024 * 1024
  const eur = (monthly: number) => ({ monthly, currency: 'eur', source: 'opencost' })
  const path: PlanBillPath = {
    clusterId: 'c-dev',
    bill: eur(1189.67),
    reachable: eur(1189.67),
    rightsizing: [
      {
        id: 'pln_1', title: 'Right-sizing', kind: 'rightsizing', effectiveStatus: 'exported', stepCount: 7, appliedCount: 0,
        estimated: { cpuMilli: 150, memBytes: 0, money: eur(3.12) },
        adds: { cpuMilli: 680, memBytes: 1935 * mi, money: eur(19.45) },
      },
    ],
    consolidation: [],
  }

  it('shows what right-sizing reserves more beside what it frees, out of the total', () => {
    render(
      <MemoryRouter>
        <BillPathBody path={path} />
      </MemoryRouter>,
    )
    expect(screen.getByText('frees 150m CPU, left idle · reserves 680m CPU · 1.89 Gi memory more')).toBeTruthy()
    expect(screen.getByText(/^\+19[.,]45$/)).toBeTruthy()
    expect(screen.getByText(/what the capacity it frees and the capacity it reserves more cost/)).toBeTruthy()
  })

  it('words a plan that only raises, and one fully applied', () => {
    expect(rightsizingWords(1, null, '120m CPU', 0, 1)).toBe('reserves 120m CPU more')
    expect(rightsizingWords(1, '150m CPU', '680m CPU', 7, 7)).toBe('freed 150m CPU, left idle · reserved 680m CPU more')
    expect(rightsizingWords(1, '150m CPU', null, 2, 7)).toBe('frees 150m CPU, left idle · 2 of 7 steps applied')
    expect(rightsizingWords(0, null, null, 0, 0)).toBe('no live plan')
  })
})
