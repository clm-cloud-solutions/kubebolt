import type { ReactNode } from 'react'

export type MissingAddonKpi = { label: string; unit: string; what: string }
export type MissingAddonPanel = { title: string; what: string; wide?: boolean }

// MissingAddonView — a dashboard tab whose add-on is missing on this cluster
// (beta feedback, B1 = b, 2026-12-17). The tab used to disappear, and nobody
// without the add-on learned what it shows. Now the page draws its own
// structure: each KPI and panel with its real title and what it would answer,
// «—» where the KPI figures go, a line saying why each panel is empty, and on
// top a card with what the add-on brings and how to get it. Never invented
// numbers: an empty frame cannot be mistaken for real data (the empty-state
// rule: no fake data behind a call to action).
export function MissingAddonView({
  icon,
  title,
  children,
  footnote,
  actions,
  kpis,
  panels,
  emptyMessage,
  extra,
}: {
  icon: ReactNode
  title: string
  /** What the add-on brings, in a sentence or two. */
  children: ReactNode
  /** What it needs, in one short line. */
  footnote: string
  /** How to get it: links, the first one the main action. */
  actions: ReactNode
  kpis: MissingAddonKpi[]
  panels: MissingAddonPanel[]
  /** What an empty panel says, in place of its chart: why it is empty. */
  emptyMessage: string
  /** More for the card, under its text: the add-ons to choose from, when there are several. */
  extra?: ReactNode
}) {
  return (
    <div className="space-y-4">
      <section
        className="rounded-xl border bg-kb-card p-5 flex flex-wrap items-start gap-5"
        style={{ borderColor: 'color-mix(in srgb, var(--kb-accent) 40%, transparent)' }}
      >
        <div className="flex-[999_1_480px] min-w-0 space-y-2">
          <div className="flex items-center gap-2">
            <span className="text-kb-accent shrink-0">{icon}</span>
            <h3 className="text-sm font-semibold text-kb-text-primary">{title}</h3>
          </div>
          <p className="text-xs text-kb-text-secondary leading-relaxed">{children}</p>
          <p className="text-[10px] font-mono text-kb-text-tertiary">{footnote}</p>
        </div>
        <div className="flex-[1_1_200px] flex flex-col gap-2">{actions}</div>
        {extra && <div className="basis-full">{extra}</div>}
      </section>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {kpis.map((k) => (
          <div key={k.label} className="rounded-xl border border-kb-border bg-kb-card p-4 space-y-1 min-w-0">
            <div className="text-[10px] font-mono uppercase tracking-wider text-kb-text-tertiary">{k.label}</div>
            <div className="flex items-baseline gap-1.5 text-kb-text-tertiary">
              <span className="text-2xl font-semibold">—</span>
              <span className="text-sm">{k.unit}</span>
            </div>
            <p className="text-xs text-kb-text-secondary">{k.what}</p>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        {panels.map((p) => (
          <div
            key={p.title}
            className={`rounded-xl border border-kb-border bg-kb-card p-4 space-y-2 min-w-0 ${p.wide ? 'lg:col-span-2' : ''}`}
          >
            <h4 className="text-sm font-semibold text-kb-text-primary">{p.title}</h4>
            <p className="text-xs text-kb-text-secondary">{p.what}</p>
            <div className="h-28 rounded-lg border border-dashed border-kb-border flex items-center justify-center px-4 text-center text-xs text-kb-text-tertiary">
              {emptyMessage}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
