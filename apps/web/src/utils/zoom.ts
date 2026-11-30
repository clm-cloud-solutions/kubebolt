// UI density: on a laptop screen the whole app is scaled down with CSS `zoom`
// on <html>, like the browser's own zoom, so more fits without scrolling. The
// scale is set before the first paint by the inline script in index.html
// (`--kz`), from the person's density choice (`kb-density`: auto, comfortable,
// compact) and the window's size. It is only applied where the browser
// measures zoom the standard way (Chromium 128+, Firefox 126+); elsewhere
// (Safari) the scale stays 1. kubebolt-site does the same, scaling up.
//
// Under zoom, Chromium measures boxes (getBoundingClientRect) and the window
// (innerWidth / innerHeight) in SCREEN pixels, but what a component writes
// (style.top, left, width) is in LOCAL pixels, which the zoom then scales. A
// popover placed at rect.bottom would land short by the zoom factor. Every
// component that positions something from a measured box reads it through
// localRect / viewportWidth / viewportHeight, which return local pixels and
// equal the plain measures at scale 1.

export type Density = 'auto' | 'comfortable' | 'compact'
export const DENSITY_KEY = 'kb-density'

/** Screen pixels per local CSS pixel at the root: the applied zoom, or 1. */
export function rootZoom(): number {
  if (typeof document === 'undefined') return 1
  const d = document.documentElement
  const w = d.getBoundingClientRect().width
  return d.offsetWidth && w ? w / d.offsetWidth : 1
}

/** el's box in local pixels, the units style.top / left / width use. */
export function localRect(el: Element): DOMRect {
  const r = el.getBoundingClientRect()
  const z = rootZoom()
  if (z === 1) return r
  return new DOMRect(r.left / z, r.top / z, r.width / z, r.height / z)
}

/** The window's width in local pixels. */
export function viewportWidth(): number {
  return window.innerWidth / rootZoom()
}

/** The window's height in local pixels. */
export function viewportHeight(): number {
  return window.innerHeight / rootZoom()
}

export function readDensity(): Density {
  try {
    const v = localStorage.getItem(DENSITY_KEY)
    return v === 'comfortable' || v === 'compact' ? v : 'auto'
  } catch {
    return 'auto'
  }
}

/** Stores the choice and re-applies the scale (index.html's script). */
export function setDensity(next: Density) {
  try {
    localStorage.setItem(DENSITY_KEY, next)
  } catch {
    // Private mode: applies now, not after a reload.
  }
  const apply = (window as unknown as { __kbApplyDensity?: (d?: Density) => void }).__kbApplyDensity
  apply?.(next)
  window.dispatchEvent(new Event('resize')) // charts and measured layouts re-measure
}
