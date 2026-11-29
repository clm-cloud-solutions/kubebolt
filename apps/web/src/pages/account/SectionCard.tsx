import type { ReactNode } from 'react'

// The card every settings screen is built from (the Administration tabs keep
// their own copy of the same markup), so Account settings reads like them.
export function SectionCard({
  icon,
  title,
  subtitle,
  children,
}: {
  icon?: ReactNode
  title: string
  subtitle?: string
  children: ReactNode
}) {
  return (
    <section className="bg-kb-card border border-kb-border rounded-xl">
      <header className="flex items-start gap-2 px-5 py-4 border-b border-kb-border">
        {icon && <div className="mt-0.5 shrink-0">{icon}</div>}
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-kb-text-primary">{title}</h2>
          {subtitle && <p className="text-[11px] text-kb-text-tertiary mt-0.5 leading-snug">{subtitle}</p>}
        </div>
      </header>
      <div className="px-5 py-4 space-y-4">{children}</div>
    </section>
  )
}
