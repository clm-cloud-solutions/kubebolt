import { describe, it, expect, beforeEach } from 'vitest'
import { localRect, readDensity, rootZoom, setDensity, viewportHeight, viewportWidth } from './zoom'

describe('density zoom helpers', () => {
  beforeEach(() => localStorage.clear())

  it('defaults to auto and keeps a known choice', () => {
    expect(readDensity()).toBe('auto')
    setDensity('compact')
    expect(readDensity()).toBe('compact')
    localStorage.setItem('kb-density', 'huge')
    expect(readDensity()).toBe('auto')
  })

  it('measures exactly like the browser when nothing is zoomed', () => {
    // jsdom lays nothing out: the root reads as unzoomed, and the helpers must
    // then return the plain measures, so scale 1 changes nothing anywhere.
    expect(rootZoom()).toBe(1)
    const el = document.createElement('div')
    document.body.appendChild(el)
    expect(localRect(el)).toEqual(el.getBoundingClientRect())
    expect(viewportWidth()).toBe(window.innerWidth)
    expect(viewportHeight()).toBe(window.innerHeight)
  })

  it('re-applies the scale through the page script when the choice changes', () => {
    const seen: (string | undefined)[] = []
    ;(window as unknown as { __kbApplyDensity?: (d?: string) => void }).__kbApplyDensity = (d) => seen.push(d)
    setDensity('comfortable')
    expect(seen[0]).toBe('comfortable')
  })
})
