import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MissingAddonView } from './MissingAddonView'

describe('MissingAddonView', () => {
  it('draws every KPI and panel by its title, with no figure in any of them', () => {
    const { container } = render(
      <MissingAddonView
        icon={null}
        title="See what this cluster costs"
        footnote="needs OpenCost"
        actions={<a href="#x">How to connect OpenCost</a>}
        kpis={[{ label: 'Idle', unit: '/mo idle', what: 'Paid for and not requested' }]}
        panels={[{ title: 'Cost breakdown', what: 'By namespace and workload', wide: true }]}
        emptyMessage="No data until OpenCost reports"
      >
        What each namespace costs.
      </MissingAddonView>,
    )
    expect(screen.getByRole('heading', { name: 'See what this cluster costs' })).toBeInTheDocument()
    expect(screen.getByText('Idle')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Cost breakdown' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'How to connect OpenCost' })).toBeInTheDocument()
    // An empty panel says why it is empty.
    expect(screen.getByText('No data until OpenCost reports')).toBeInTheDocument()
    // Never an invented number: the KPI frames hold «—» only.
    expect(container.textContent).not.toMatch(/\d/)
  })
})
