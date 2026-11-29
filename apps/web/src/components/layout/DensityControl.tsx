import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, Monitor, Rows2, Rows4, X, type LucideIcon } from 'lucide-react'
import { readDensity, rootZoom, setDensity, type Density } from '@/utils/zoom'

// DensityControl: how much the app fits on screen (utils/zoom.ts), beside the
// theme switch. Both say how the app looks and are set once, so they sit
// together in the topbar instead of inside the user menu, where nobody found
// the choice. The icon shows the active density.
//
// The first time Auto scales the view down in a browser, a notice says so and
// where to change it: someone who opens KubeBolt on a laptop and finds it
// smaller than yesterday should know why, and how to undo it.

const OPTIONS: { value: Density; label: string; hint: string; Icon: LucideIcon }[] = [
  { value: 'auto', label: 'Auto', hint: 'Smaller on laptop-sized windows, full size on large screens', Icon: Monitor },
  { value: 'comfortable', label: 'Comfortable', hint: 'Always full size', Icon: Rows2 },
  { value: 'compact', label: 'Compact', hint: 'Always smaller, so more fits on screen', Icon: Rows4 },
]

const NOTICE_KEY = 'kb-density-notice-seen'

export function DensityControl() {
  const [density, setLocal] = useState<Density>(readDensity)
  const [open, setOpen] = useState(false)
  const [notice, setNotice] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  // Once per browser, and only when Auto actually scaled the view down.
  useEffect(() => {
    if (readDensity() !== 'auto' || rootZoom() >= 1) return
    try {
      if (localStorage.getItem(NOTICE_KEY)) return
      localStorage.setItem(NOTICE_KEY, '1')
    } catch {
      return // no storage: it would show on every load
    }
    setNotice(true)
  }, [])

  useEffect(() => {
    if (!notice) return
    const t = setTimeout(() => setNotice(false), 6_000)
    return () => clearTimeout(t)
  }, [notice])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  function choose(next: Density) {
    setDensity(next)
    setLocal(next)
    setOpen(false)
    setNotice(false)
  }

  const current = OPTIONS.find((o) => o.value === density) ?? OPTIONS[0]
  const scaled = rootZoom() < 1

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Density: ${current.label}`}
        title={`Density: ${current.label}${density === 'auto' && scaled ? ' (smaller on this screen)' : ''}`}
        className="p-1.5 rounded-md text-kb-text-tertiary hover:text-kb-text-primary hover:bg-kb-card border border-kb-border transition-colors"
      >
        <current.Icon className="w-3.5 h-3.5" />
      </button>

      {open && (
        <div role="menu" aria-label="Density" className="absolute top-full right-0 mt-1 w-64 bg-kb-card border border-kb-border rounded-lg shadow-xl z-50 py-1">
          <div className="px-3 pt-1.5 pb-1 text-[10px] font-mono uppercase tracking-[0.08em] text-kb-text-tertiary">Density</div>
          {OPTIONS.map((o) => (
            <button
              key={o.value}
              type="button"
              role="menuitemradio"
              aria-checked={density === o.value}
              onClick={() => choose(o.value)}
              className="w-full text-left px-3 py-2 flex items-start gap-2.5 hover:bg-kb-card-hover transition-colors"
            >
              <o.Icon className={`w-3.5 h-3.5 mt-0.5 shrink-0 ${density === o.value ? 'text-kb-accent' : 'text-kb-text-tertiary'}`} />
              <span className="flex-1 min-w-0">
                <span className={`block text-xs ${density === o.value ? 'text-kb-text-primary font-medium' : 'text-kb-text-secondary'}`}>{o.label}</span>
                <span className="block text-[11px] text-kb-text-tertiary leading-snug">{o.hint}</span>
              </span>
              {density === o.value && <Check className="w-3.5 h-3.5 mt-0.5 shrink-0 text-kb-accent" />}
            </button>
          ))}
        </div>
      )}

      {notice &&
        createPortal(
          <div role="status" className="fixed bottom-6 right-6 z-[300] w-[380px] max-w-[calc(100vw-3rem)] bg-kb-card border border-kb-border rounded-lg shadow-2xl">
            <div className="flex items-start gap-3 p-4">
              <Monitor className="w-5 h-5 text-kb-accent shrink-0 mt-0.5" />
              <div className="flex-1 min-w-0">
                <div className="text-sm font-semibold text-kb-text-primary">A more compact view for this screen</div>
                <div className="text-xs text-kb-text-secondary mt-1 leading-relaxed">
                  KubeBolt scaled the view down so more fits on your screen. Change it anytime with the density button
                  next to the theme switch.
                </div>
                <button
                  type="button"
                  onClick={() => choose('comfortable')}
                  className="mt-3 px-3 py-1.5 rounded-lg border border-kb-border text-xs text-kb-text-secondary hover:bg-kb-elevated hover:text-kb-text-primary transition-colors"
                >
                  Show full size
                </button>
              </div>
              <button
                type="button"
                onClick={() => setNotice(false)}
                className="text-kb-text-tertiary hover:text-kb-text-primary transition-colors"
                aria-label="Dismiss"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>,
          document.body,
        )}
    </div>
  )
}
