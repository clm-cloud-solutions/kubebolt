import { DollarSign, LineChart } from 'lucide-react'
import { Link } from 'react-router-dom'
import { useAuth } from '@/contexts/AuthContext'
import { useClusterOverview } from '@/hooks/useClusterOverview'
import { useDashboardRange } from '@/hooks/useDashboardRange'
import { useAgentInstalled } from '@/hooks/useAgentInstalled'
import { useCostAvailable } from '@/hooks/useCostAvailable'
import {
  useClusterCost,
  useNodeRates,
  estimateMonthlySavings,
  STORAGE_COST_QUERY,
  LOAD_BALANCER_COST_QUERY,
  MANAGEMENT_COST_QUERY,
  ALLOCATED_TOTAL_QUERY,
} from '@/hooks/useClusterCost'
import { useRightSizing, rightSizingState } from '@/hooks/useRightSizing'
import { LoadingSpinner } from '@/components/shared/LoadingSpinner'
import { ErrorState } from '@/components/shared/ErrorState'
import { MetricChart } from '@/components/shared/MetricChart'
import { RangeSelector } from '@/components/shared/RangeSelector'
import { DataFreshnessIndicator } from '@/components/shared/DataFreshnessIndicator'
import { DashboardSubTabs } from './DashboardSubTabs'
import { OverviewHeader } from './OverviewHeader'
import { CostKpis } from './CostKpis'
import { CostBreakdown } from './CostBreakdown'
import { CostRightsizing } from './CostRightsizing'
import { siteDoc } from '@/utils/docs'
import { MissingAddonView } from './MissingAddonView'

// CostPage is the fourth dashboard sub-tab — the per-cluster FinOps
// lens on the spend the other tabs generate (design/
// kubebolt-cost-redesign.html). It's gated on OpenCost shipping cost
// series into VM (useCostAvailable); without them the tab stays, with a
// «needs OpenCost» chip, and this page shows CostUnavailablePlaceholder. It
// carries a Beta pill: available to every plan while in beta; the Team-tier
// gate lands here later.
//
// Everything is client-side over the generic PromQL proxy — no cost-
// specific API route. The backend scopes each query to the active
// cluster (cluster_id injection), so this is per-cluster cost. The
// $/mo savings figure comes from the SAME useRightSizing engine the
// Capacity panel uses, priced at the cluster's node rates — one
// engine, two lenses (sizing on Capacity, savings here).
//
// Direct-nav defense: if reached on a cluster with no cost feed
// (stale link, agent restarted, OpenCost uninstalled), an explanatory
// empty state renders instead of empty panels.
export function CostPage() {
  const { data: overview, isLoading, error, refetch, dataUpdatedAt, isFetching } = useClusterOverview()
  // Shared session-scoped range — sticky across the sub-tab switch.
  const [rangeMinutes, setRangeMinutes] = useDashboardRange()
  const { available: costAvailable, isLoading: costLoading } = useCostAvailable()
  const { installed } = useAgentInstalled()

  // Cost model + node rates, only fetched once the cluster is known to
  // have OpenCost data. Rates feed the $/mo pricing of the shared
  // right-sizing recommendations.
  const cost = useClusterCost(costAvailable)
  const rates = useNodeRates(costAvailable)
  const { recs, totals, isLoading: recsLoading, error: recsError, insufficientHistory, windowDays, minHistoryHours } = useRightSizing(installed, overview)
  const rsState = rightSizingState({ isLoading: recsLoading, error: recsError, insufficientHistory }, totals.count)
  const savingsMonthly = estimateMonthlySavings(
    totals.reclaimCpuMilli,
    totals.reclaimMemBytes,
    rates,
  )

  if (isLoading) return <LoadingSpinner />
  if (error || !overview) return <ErrorState message={error?.message} onRetry={() => refetch()} />

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <OverviewHeader
          overview={overview}
          tab="Cost"
          badge={
            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-kb-accent-light text-kb-accent text-[9px] font-mono uppercase tracking-[0.08em] shrink-0">
              <DollarSign className="w-2.5 h-2.5" />
              OpenCost · Beta
            </span>
          }
        />
        <div className="flex items-center gap-3 mt-1">
          <RangeSelector value={rangeMinutes} onChange={setRangeMinutes} />
          <DataFreshnessIndicator dataUpdatedAt={dataUpdatedAt} isFetching={isFetching} />
        </div>
      </div>

      <DashboardSubTabs />

      {!costAvailable && !costLoading ? (
        <CostUnavailablePlaceholder />
      ) : (
        <>
          {/* Scan layer — spend / waste / savings / unit cost /
              efficiency, all derived from the panels below. */}
          <CostKpis
            cost={cost}
            savingsMonthly={savingsMonthly}
            recCount={totals.count}
            ratesAvailable={rates.available}
            rightSizing={rsState}
            windowDays={windowDays}
            minHistoryHours={minHistoryHours}
          />

          {/* Cost trends — one enclosing card for the two run-rate charts, the
              same "big panel" treatment as Capacity's Cluster trends. The charts
              inside go `recessed` so they read as panels within the card rather
              than cards-in-a-card. */}
          <div className="rounded-xl border border-kb-border bg-kb-card p-4">
            <div className="flex items-center justify-between gap-3 flex-wrap mb-3">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-kb-text-secondary shrink-0">
                  <LineChart className="w-4 h-4" />
                </span>
                <h3 className="text-sm font-semibold text-kb-text-primary">Cost trends</h3>
              </div>
              <span className="text-[10px] text-kb-text-tertiary">run-rate over selected range</span>
            </div>
            {/* Two side-by-side lenses on the same $ figures. Left = where the
                money goes (spend by component). Right = how much of what you pay
                workloads actually claim. They answer different questions, so they
                sit apart rather than sharing one over-loaded chart. */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
              {/* Spend run-rate over the range, in $/day (hourly cost ×24),
                  split by OpenCost's cost components:
                    Compute = node_total_hourly_cost (CPU + RAM + GPU)
                    Disks = pv_hourly_cost × each volume's size
                    Load balancers = kubecost_load_balancer_cost
                    Cluster fee = kubecost_cluster_management_cost
                  (useClusterCost says why network egress is not here.) Each
                  falls back to $0 (`or vector(0)`) where OpenCost emits none —
                  kind's local-path storage has no disk pricing, AKS no fee —
                  and lights up on clusters that price them. A gauge-based
                  run-rate reads flat when nothing scales — honest: the line
                  moves when node count or pricing changes, which is exactly
                  when spend changes. */}
              <MetricChart
                title="Spend run-rate"
                icon={<DollarSign className="w-4 h-4" />}
                unit="usd"
                unitNote="$/day"
                transform={(v) => v * 24}
                queries={[
                  { query: 'sum(node_total_hourly_cost)', prefix: 'Compute', accent: '#22d68a' },
                  { query: `${STORAGE_COST_QUERY} or vector(0)`, prefix: 'Disks', accent: '#a855f7' },
                  { query: `${LOAD_BALANCER_COST_QUERY} or vector(0)`, prefix: 'Load balancers', accent: '#4c9aff' },
                  { query: `${MANAGEMENT_COST_QUERY} or vector(0)`, prefix: 'Cluster fee', accent: '#f59e0b' },
                ]}
                seriesLabel={(_labels, prefix) => prefix ?? ''}
                chartType="area"
                showStats={false}
                height={190}
                controlledRangeMinutes={rangeMinutes}
                recessed
              />

              {/* Allocated vs total cost — the total node cost you pay (the
                  ceiling) against the compute workloads actually claim, both in
                  $/day. Overlaid areas (NOT stacked): Allocated (slate) fills the
                  bottom; the band up to Total cost (blue) is idle you're paying
                  for. Palette mirrors Capacity's node-total-vs-pods charts — blue
                  ceiling (#3b82f6 = METRIC_ACCENTS.memory[0]), slate subset
                  (#94a3b8) — so the two "total vs share" charts read alike. Unlike
                  the KPI's idle/waste (a snapshot) this shows how utilization moved
                  over the range. Same sum(node_total_hourly_cost) + attribution
                  join the KPIs derive from, as query_range; no new metrics. Total
                  cost is listed first so Allocated renders on top and the idle band
                  shows through above it. */}
              <MetricChart
                title="Allocated vs total cost"
                icon={<DollarSign className="w-4 h-4" />}
                unit="usd"
                unitNote="$/day"
                transform={(v) => v * 24}
                queries={[
                  { query: 'sum(node_total_hourly_cost)', prefix: 'Total cost', accent: '#3b82f6' },
                  { query: ALLOCATED_TOTAL_QUERY, prefix: 'Allocated', accent: '#94a3b8' },
                ]}
                seriesLabel={(_labels, prefix) => prefix ?? ''}
                chartType="area"
                showStats={false}
                height={190}
                controlledRangeMinutes={rangeMinutes}
                recessed
              />
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <div id="cost-breakdown" className="min-w-0 scroll-mt-4 [&>*]:h-full">
              <CostBreakdown cost={cost} />
            </div>
            <CostRightsizing recs={recs} rates={rates} savingsMonthly={savingsMonthly} rightSizing={rsState} minHistoryHours={minHistoryHours} />
          </div>
        </>
      )}
    </div>
  )
}

// CostUnavailablePlaceholder — what the Cost tab shows while this cluster has
// no OpenCost data. The tab is never hidden (B1 = b): the page draws its own
// structure, without figures, so a cluster without OpenCost sees what it
// would get and how to get it.
function CostUnavailablePlaceholder() {
  const { hasRole } = useAuth()
  return (
    <MissingAddonView
      icon={<DollarSign className="w-4 h-4" />}
      title="See what this cluster costs"
      footnote="The agent's setup can install OpenCost · it needs a Prometheus in the cluster"
      actions={
        <>
          <a
            href={siteDoc('cost', 'three-ways-to-connect-opencost')}
            target="_blank"
            rel="noreferrer"
            className="px-3 py-2 text-xs font-medium text-white bg-kb-accent rounded-lg hover:bg-kb-accent/90 transition-colors text-center"
          >
            How to connect OpenCost
          </a>
          {hasRole('admin') && (
            <Link
              to="/admin/agents?tab=integrations"
              className="px-3 py-2 text-xs text-kb-text-primary border border-kb-border-active rounded-lg hover:bg-kb-card-hover transition-colors text-center"
            >
              Open Integrations
            </Link>
          )}
        </>
      }
      emptyMessage="No data until OpenCost reports"
      kpis={[
        { label: 'Spend run-rate', unit: '/mo', what: 'What the cluster costs at today\'s pace' },
        { label: 'Idle', unit: '/mo idle', what: 'Paid for and not requested by any pod' },
        { label: 'Right-sizing', unit: '/mo freed', what: 'Capacity lower requests would free, at list price' },
        { label: 'Efficiency', unit: '% of requests', what: 'How much of what is reserved gets used' },
      ]}
      panels={[
        { title: 'Spend run-rate', what: 'What the cluster costs at today\'s pace, over time: when it moved and what moved it.' },
        { title: 'Allocated vs total cost', what: 'What the nodes cost against what the pods on them are allocated: the gap is idle.' },
        { title: 'Cost breakdown', what: 'Cost by namespace and by workload, with CPU, memory and storage apart.', wide: true },
        { title: 'Rightsizing: capacity freed', what: 'The requests right-sizing would lower, at list price. The CPU and memory figures are already on Capacity.', wide: true },
      ]}
    >
      What each namespace and workload costs, how much of what you pay for sits idle, and what right-sizing would
      free, in money. KubeBolt reads OpenCost, which prices every pod at your cloud&apos;s list prices; the agent can
      also read an OpenCost you already run. Each panel below fills in once it reports.
    </MissingAddonView>
  )
}
