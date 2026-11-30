import { useState } from 'react'

// The grid / table switch the list pages share (Fleet, Clusters, Nodes). Cards
// show one thing well; a table compares many on fewer pixels, which is what a
// laptop screen needs once a cluster has more than a handful of nodes. Each
// page remembers its own choice in this browser.

export type ListView = 'grid' | 'table'

function readView(key: string, fallback: ListView): ListView {
  try {
    const v = localStorage.getItem(key)
    return v === 'grid' || v === 'table' ? v : fallback
  } catch {
    return fallback
  }
}

/** The page's view, remembered under `key` (per browser). */
export function useStoredView(key: string, fallback: ListView = 'grid'): [ListView, (next: ListView) => void] {
  const [view, setView] = useState<ListView>(() => readView(key, fallback))
  function choose(next: ListView) {
    setView(next)
    try {
      localStorage.setItem(key, next)
    } catch {
      // Private mode / quota: the choice just won't survive a reload.
    }
  }
  return [view, choose]
}

export function ViewToggle({ value, onChange, label }: { value: ListView; onChange: (next: ListView) => void; label: string }) {
  return (
    <div className="flex items-center gap-0.5 rounded-md border border-kb-border bg-kb-card p-0.5" role="tablist" aria-label={label}>
      {(['grid', 'table'] as ListView[]).map((v) => (
        <button
          key={v}
          type="button"
          role="tab"
          aria-selected={value === v}
          onClick={() => onChange(v)}
          className={`px-2.5 py-1 text-[10px] font-mono uppercase tracking-[0.06em] rounded transition-colors ${
            value === v
              ? 'bg-kb-accent-light text-kb-accent font-semibold'
              : 'text-kb-text-secondary hover:bg-kb-elevated hover:text-kb-text-primary'
          }`}
        >
          {v}
        </button>
      ))}
    </div>
  )
}
