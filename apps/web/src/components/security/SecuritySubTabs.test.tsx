import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { SecuritySubTabs } from './SecuritySubTabs'

function tabs(noScanner?: boolean) {
  render(
    <MemoryRouter>
      <SecuritySubTabs noScanner={noScanner} />
    </MemoryRouter>,
  )
}

describe('SecuritySubTabs', () => {
  it('names the scanner each lens needs while none reports', () => {
    tabs(true)
    expect(screen.getByRole('link', { name: /Vulnerabilities/ })).toHaveTextContent('needs Trivy')
    expect(screen.getByRole('link', { name: /Configuration/ })).toHaveTextContent('needs Trivy or Kyverno')
    expect(screen.getByRole('link', { name: /Runtime/ })).toHaveTextContent('needs Falco')
  })

  it('carries no chip once a scanner reports', () => {
    tabs(false)
    expect(screen.queryByText(/needs/)).toBeNull()
  })
})
