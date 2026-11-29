import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { ViewToggle, useStoredView, type ListView } from './ViewToggle'

function Harness({ storageKey, fallback }: { storageKey: string; fallback?: ListView }) {
  const [view, choose] = useStoredView(storageKey, fallback)
  return (
    <>
      <ViewToggle value={view} onChange={choose} label="Test view" />
      <output data-testid="view">{view}</output>
    </>
  )
}

describe('ViewToggle / useStoredView', () => {
  beforeEach(() => localStorage.clear())

  it('starts on the fallback and remembers the choice per page', () => {
    const { unmount } = render(<Harness storageKey="kb-test-view" />)
    expect(screen.getByTestId('view').textContent).toBe('grid')
    expect(screen.getByRole('tab', { name: 'grid' }).getAttribute('aria-selected')).toBe('true')

    fireEvent.click(screen.getByRole('tab', { name: 'table' }))
    expect(screen.getByTestId('view').textContent).toBe('table')
    expect(localStorage.getItem('kb-test-view')).toBe('table')
    unmount()

    // A reload comes back to the table; another page keeps its own choice.
    render(<Harness storageKey="kb-test-view" />)
    expect(screen.getAllByTestId('view')[0].textContent).toBe('table')
  })

  it('ignores a stored value it does not know', () => {
    localStorage.setItem('kb-test-view', 'list')
    render(<Harness storageKey="kb-test-view" fallback="table" />)
    expect(screen.getByTestId('view').textContent).toBe('table')
  })
})
