import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { DensityControl } from './DensityControl'

describe('DensityControl', () => {
  beforeEach(() => localStorage.clear())

  it('shows the active density and changes it from its menu', () => {
    const applied: (string | undefined)[] = []
    ;(window as unknown as { __kbApplyDensity?: (d?: string) => void }).__kbApplyDensity = (d) => applied.push(d)
    render(<DensityControl />)

    const button = screen.getByRole('button', { name: 'Density: Auto' })
    fireEvent.click(button)
    expect(screen.getByRole('menuitemradio', { name: /Auto/ }).getAttribute('aria-checked')).toBe('true')

    fireEvent.click(screen.getByRole('menuitemradio', { name: /Compact/ }))
    expect(localStorage.getItem('kb-density')).toBe('compact')
    expect(applied).toContain('compact')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole('button', { name: 'Density: Compact' })).toBeTruthy()
  })

  it('says nothing when the view was not scaled down', () => {
    // jsdom lays nothing out, so the root reads as unzoomed: no notice.
    render(<DensityControl />)
    expect(screen.queryByRole('status')).toBeNull()
    expect(localStorage.getItem('kb-density-notice-seen')).toBeNull()
  })
})
