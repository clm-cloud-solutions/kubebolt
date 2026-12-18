import { NavLink } from 'react-router-dom'
import type { ReactNode } from 'react'
import { LayoutDashboard, Gauge, Activity, DollarSign } from 'lucide-react'
import { useHubbleAvailable } from '@/hooks/useHubbleAvailable'
import { useCostAvailable } from '@/hooks/useCostAvailable'
import { useDashboardRange } from '@/hooks/useDashboardRange'

// DashboardSubTabs is the sub-navigation bar shown at the top of the
// dashboard surfaces (Overview, Capacity, Reliability). Sits BELOW
// the Topbar's primary toggle (Dashboard / Cluster Map), not in it —
// Cluster Map is a different mode of looking at the cluster
// (topology), while these are sub-views of the same "monitoring"
// mode.
//
// Reliability and Cost are never hidden (beta feedback, B1, 2026-12-17).
// Both used to disappear without their add-on — Hubble flows in VM
// (`useHubbleAvailable`) and OpenCost's cost series (`useCostAvailable`) —
// and nobody who lacked the add-on found out what they were missing. Now
// the tab stays with a «needs Hubble» / «needs OpenCost» chip, and its page
// says what it would show and how to get it (`HubbleMissingPlaceholder`,
// `CostUnavailablePlaceholder`). Cost carries a "Beta" pill once its data
// flows: available to every plan while in beta.
//
// Visual: underline-active pattern with a small lucide icon ahead
// of each label. Icons are 14px so they don't compete with the
// underline for visual weight — the active tab is still primarily
// signaled by the underline + text color, with the icon as a
// secondary identifier matching the Sidebar's icon-per-item rhythm.
// Border-bottom on the nav itself + per-tab border lifted via
// -mb-px so the active tab's underline merges into the nav's
// bottom edge instead of stacking awkwardly.
export function DashboardSubTabs() {
  // Same range as the page below: the tab shows while the range on
  // screen holds Hubble flows, even if the feed has paused since.
  const [rangeMinutes] = useDashboardRange()
  const { available: hubbleAvailable, isLoading: hubbleLoading } = useHubbleAvailable(rangeMinutes)
  const { available: costAvailable, isLoading: costLoading } = useCostAvailable()
  // Never hidden (beta feedback, B1): a tab that disappeared without its
  // add-on hid the capability from everyone who lacked it. It stays, and says
  // what it needs; its page explains how to get it.
  const hubbleMissing = !hubbleAvailable && !hubbleLoading
  const costMissing = !costAvailable && !costLoading
  return (
    <nav className="flex items-center gap-1 border-b border-kb-border -mt-1 mb-4">
      <SubTab to="/" end icon={<LayoutDashboard className="w-3.5 h-3.5" />}>
        Overview
      </SubTab>
      <SubTab to="/capacity" icon={<Gauge className="w-3.5 h-3.5" />}>
        Capacity
      </SubTab>
      <SubTab to="/reliability" icon={<Activity className="w-3.5 h-3.5" />} needs={hubbleMissing ? 'Hubble' : undefined}>
        Reliability
      </SubTab>
      <SubTab
        to="/cost"
        icon={<DollarSign className="w-3.5 h-3.5" />}
        badge={costMissing ? undefined : 'Beta'}
        needs={costMissing ? 'OpenCost' : undefined}
      >
        Cost
      </SubTab>
    </nav>
  )
}

function SubTab({
  to,
  end,
  icon,
  badge,
  needs,
  children,
}: {
  to: string
  end?: boolean
  icon: ReactNode
  badge?: string
  /** The add-on this tab's data comes from, when it is missing. */
  needs?: string
  children: ReactNode
}) {
  return (
    <NavLink
      to={to}
      end={end}
      className={({ isActive }) =>
        `flex items-center gap-1.5 px-3 py-2 text-xs font-medium border-b-2 -mb-px transition-colors ${
          isActive
            ? 'border-kb-accent text-kb-text-primary'
            : 'border-transparent text-kb-text-tertiary hover:text-kb-text-secondary'
        }`
      }
    >
      <span className="shrink-0">{icon}</span>
      <span>{children}</span>
      {badge && (
        <span className="ml-0.5 px-1.5 py-0.5 rounded-full bg-kb-accent-light text-kb-accent text-[9px] font-mono uppercase tracking-[0.06em] leading-none">
          {badge}
        </span>
      )}
      {needs && (
        <span className="ml-0.5 px-1.5 py-0.5 rounded-full bg-kb-elevated text-kb-text-tertiary text-[9px] font-mono leading-none">
          needs {needs}
        </span>
      )}
    </NavLink>
  )
}
