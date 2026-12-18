import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Activity, Clock } from 'lucide-react'
import { api } from '@/services/api'
import { useClusterOverview } from '@/hooks/useClusterOverview'
import { useDashboardRange } from '@/hooks/useDashboardRange'
import { isHubbleStale, useHubbleAvailable, useHubbleL7Available } from '@/hooks/useHubbleAvailable'
import { LoadingSpinner } from '@/components/shared/LoadingSpinner'
import { ErrorState } from '@/components/shared/ErrorState'
import { MetricChart } from '@/components/shared/MetricChart'
import { DataFreshnessIndicator } from '@/components/shared/DataFreshnessIndicator'
import { RangeSelector } from '@/components/shared/RangeSelector'
import { DashboardSubTabs } from './DashboardSubTabs'
import { OverviewHeader } from './OverviewHeader'
import { GoldenSignalsStrip } from './GoldenSignalsStrip'
import { TopWorkloadsTraffic } from './TopWorkloadsTraffic'
import { ErrorHotspots } from './ErrorHotspots'
import { TopLatencyWorkloads } from './TopLatencyWorkloads'
import { NetworkDrops } from './NetworkDrops'
import { siteDoc } from '@/utils/docs'
import { MissingAddonView } from './MissingAddonView'

// ReliabilityPage is the third dashboard sub-tab — the L7 lens on
// what the cluster is actually serving. Driven entirely by Hubble
// HTTP metrics (pod_flow_http_* with source="hubble"); the tab is
// gated on Hubble being present and shipping into VM, so reaching
// this page implies the data is there.
//
// Three panels, structured from "is the cluster healthy right now"
// (the chart at top) → "which workloads are involved" (top
// receivers) → "where exactly are errors concentrated" (hot-spots).
// Same range selector + freshness indicator as Overview / Capacity
// so the user keeps one mental model across sub-tabs.
//
// Direct-nav defense: if a user lands on /reliability with Hubble
// no longer detected (e.g. agent restarted, Hubble uninstalled),
// we show an explanatory empty state instead of empty panels.
export function ReliabilityPage() {
  const { data: overview, isLoading, error, refetch, dataUpdatedAt, isFetching } = useClusterOverview()
  // Shared session-scoped range — sticky across the Capacity/
  // Reliability tab switch (see useDashboardRange).
  const [rangeMinutes, setRangeMinutes] = useDashboardRange()
  const { available: hubbleAvailable, isLoading: hubbleLoading } = useHubbleAvailable(rangeMinutes)
  const { available: hubbleL7Available, lastSeen: l7LastSeen } = useHubbleL7Available(rangeMinutes)
  // HTTP data in the range, but none lately: the panels still show
  // the range, and a notice says since when nothing has arrived.
  const l7Stale = isHubbleStale(l7LastSeen)

  // Volume context for the chart's tooltip — req/s broken down by
  // status_class over the same time window. The chart shows error
  // PERCENTAGES; this gives the user "how many absolute requests
  // does that percentage represent at this point in time?". Run
  // even when the chart is also fetching — TanStack dedupes by
  // queryKey but these are distinct queries (page-level breakdown
  // vs chart-level percentages).
  const breakdownStepS = stepSecForRange(rangeMinutes)
  const breakdownQuery = useQuery({
    queryKey: ['reliability', 'volume-breakdown', rangeMinutes, breakdownStepS],
    queryFn: () => {
      const end = Math.floor(Date.now() / 1000)
      const start = end - rangeMinutes * 60
      return api.queryMetricsRange({
        query: `sum by (status_class) (rate(pod_flow_http_requests_total{source="hubble"}[1m]))`,
        start,
        end,
        step: `${breakdownStepS}s`,
      })
    },
    refetchInterval: 30_000,
    retry: false,
    enabled: hubbleAvailable && hubbleL7Available,
  })

  // Build a {timestamp → ClassRates} index. Same metric exposed
  // two ways: per-class for the chart's split lines, and total /
  // errors for the volume rows in the tooltip. We compute both
  // here so the renderer just looks up.
  const volumeIndex = useMemo(
    () => buildVolumeIndex(breakdownQuery.data?.data?.result),
    [breakdownQuery.data],
  )

  if (isLoading) return <LoadingSpinner />
  if (error || !overview) return <ErrorState message={error?.message} onRetry={() => refetch()} />

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <OverviewHeader
          overview={overview}
          tab="Reliability"
          badge={
            hubbleAvailable && hubbleL7Available && !l7Stale ? (
              // Provenance badge — this tab is the only surface fed
              // exclusively by Hubble L7; naming the source up top is
              // also the natural home for the placeholder state when
              // L7 is absent (the empty-state cards below handle that).
              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-kb-accent-light text-kb-accent text-[9px] font-mono uppercase tracking-[0.08em] shrink-0">
                <span className="w-1.5 h-1.5 rounded-full bg-kb-accent" />
                Hubble L7 · live
              </span>
            ) : undefined
          }
        />
        <div className="flex items-center gap-3 mt-1">
          <RangeSelector value={rangeMinutes} onChange={setRangeMinutes} />
          <DataFreshnessIndicator dataUpdatedAt={dataUpdatedAt} isFetching={isFetching} />
        </div>
      </div>

      <DashboardSubTabs />

      {!hubbleAvailable && !hubbleLoading ? (
        <HubbleMissingPlaceholder />
      ) : hubbleAvailable && !hubbleL7Available ? (
        <HubbleL7UnavailablePlaceholder />
      ) : (
        <>
          {l7Stale && l7LastSeen !== null && <HubbleL7StaleNotice lastSeen={l7LastSeen} />}
          {/* Scan layer — golden signals summarized from the same
              Hubble series the panels below detail. Deltas compare
              the previous window of the same length (see the strip
              for baseline semantics). */}
          <GoldenSignalsStrip rangeMinutes={rangeMinutes} />
          {/* Cluster-wide error rate over time, split by class —
              4xx (amber, client errors) and 5xx (red, server
              errors) as separate series. Splitting the curve
              answers the first question every operator asks of an
              error spike: "is this them or me?" Tooltip shows both
              classes at the hovered timestamp; absent class
              renders as 0%, no gap, so the user can compare across
              points without phantom missing data.
              NaN windows (no traffic in interval) render as gaps;
              that's honest about "we have no signal" rather than
              0% which would falsely suggest "perfectly healthy". */}
          {/* Anchors (id) are where the KPI cards above link to. */}
          <div id="error-rate" className="scroll-mt-4">
          <MetricChart
            title="Cluster error rate"
            icon={<Activity className="w-4 h-4" />}
            unit="percent"
            queries={[
              // Accents pinned per query — class identity colors (4xx
              // amber / 5xx red) must survive one class returning no
              // data in range (see QuerySpec.accent).
              { query: errorRateByClassQuery('client_err'), prefix: '4xx', accent: '#f59e0b' },
              { query: errorRateByClassQuery('server_err'), prefix: '5xx', accent: '#ef4056' },
            ]}
            seriesLabel={(_labels, prefix) => prefix ?? ''}
            chartType="area"
            showStats={false}
            height={200}
            controlledRangeMinutes={rangeMinutes}
            tooltipExtra={(t) => renderVolumeRows(volumeIndex, t, breakdownStepS)}
          />
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <TopWorkloadsTraffic rangeMinutes={rangeMinutes} />
            <div id="error-hotspots" className="min-w-0 scroll-mt-4 [&>*]:h-full">
              <ErrorHotspots rangeMinutes={rangeMinutes} />
            </div>
          </div>

          {/* Latency + L4 drops — different reliability dimensions
              than the error rate above. Latency catches slow-but-
              successful services that the error rate misses; L4
              drops catch silent NetworkPolicy violations and
              connection refusals that never reach the application
              layer at all. */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <div id="latency" className="min-w-0 scroll-mt-4 [&>*]:h-full">
              <TopLatencyWorkloads rangeMinutes={rangeMinutes} />
            </div>
            <div id="network-drops" className="min-w-0 scroll-mt-4 [&>*]:h-full">
              <NetworkDrops rangeMinutes={rangeMinutes} />
            </div>
          </div>
        </>
      )}
    </div>
  )
}

// errorRateByClassQuery — percentage of HTTP traffic that landed
// in a single error class (4xx or 5xx) over the same denominator
// (total requests). 4xx + 5xx series stack to the same total
// error rate the user saw before, but split so the tooltip can
// answer "client mistakes or server breakage?" without leaving
// the chart.
//
// clamp_min on the denominator avoids the divide-by-zero NaN
// explosion when there's briefly no traffic — but we only clamp
// to 1e-9 (effectively "barely positive") so a real zero-traffic
// window still shows near-zero error rate, not a fake spike.
//
// Why `[1m]` rate window: the chart's outer step is set by the
// range selector; using a tight 1m rate gives the curve responsive
// shape, while the chart's own smoothing handles the overall span.
function errorRateByClassQuery(statusClass: 'client_err' | 'server_err'): string {
  return [
    `100 *`,
    `  sum(rate(pod_flow_http_requests_total{source="hubble", status_class="${statusClass}"}[1m]))`,
    `/`,
    `  clamp_min(sum(rate(pod_flow_http_requests_total{source="hubble"}[1m])), 1e-9)`,
  ].join(' ')
}

// ─── Volume tooltip helpers ─────────────────────────────────────

interface VolumeEntry {
  total: number     // req/s across all status classes
  errors: number    // req/s of client_err + server_err
  byClass: Record<string, number>
}

// Mirrors MetricChart's DEFAULT_RANGE_OPTIONS step lookup. Kept in
// sync by hand because exporting the table from MetricChart would
// invite drift in the other direction (tests, other charts that
// may pick their own step). When that table changes, update here
// too.
function stepSecForRange(rangeMinutes: number): number {
  if (rangeMinutes <= 15) return 15
  if (rangeMinutes <= 60) return 30
  if (rangeMinutes <= 360) return 120
  if (rangeMinutes <= 1440) return 600
  return 3600
}

// Build a {timestampSec → {total, errors, byClass}} map from a
// range query result that's `sum by (status_class) (rate(...))`.
// One entry per unique timestamp; classes with NaN values are
// skipped, so a class that briefly has no samples doesn't poison
// the total.
function buildVolumeIndex(
  result: Array<{ metric: Record<string, string>; values?: Array<[number, string]> }> | undefined,
): Map<number, VolumeEntry> {
  const map = new Map<number, VolumeEntry>()
  if (!result) return map
  for (const series of result) {
    const cls = series.metric.status_class ?? 'unknown'
    const isError = cls === 'client_err' || cls === 'server_err'
    for (const point of series.values ?? []) {
      const ts = point[0]
      const v = parseFloat(point[1])
      if (!Number.isFinite(v)) continue
      let entry = map.get(ts)
      if (!entry) {
        entry = { total: 0, errors: 0, byClass: {} }
        map.set(ts, entry)
      }
      entry.total += v
      if (isError) entry.errors += v
      entry.byClass[cls] = v
    }
  }
  return map
}

// Render the volume rows for a hovered timestamp. Fuzzy lookup
// with ±step/2 tolerance — chart's series and our breakdown query
// run with the same step, so timestamps usually align exactly,
// but float rounding around `now` can produce 1s-off keys. Returns
// null when no entry is in range; MetricChart's tooltipExtra
// container then doesn't render the divider.
function renderVolumeRows(
  volumeIndex: Map<number, VolumeEntry>,
  hoveredTimestampSec: number,
  stepSec: number,
): React.ReactNode {
  if (volumeIndex.size === 0) return null
  const tolerance = stepSec / 2
  let bestEntry: VolumeEntry | null = null
  let bestDist = Infinity
  for (const [ts, entry] of volumeIndex) {
    const d = Math.abs(ts - hoveredTimestampSec)
    if (d < bestDist && d <= tolerance) {
      bestEntry = entry
      bestDist = d
    }
  }
  if (!bestEntry) return null
  return (
    <>
      <div className="flex items-center gap-2">
        <span className="text-kb-text-tertiary text-[10px] uppercase tracking-[0.06em]">
          Volume
        </span>
        <span className="ml-auto tabular-nums font-mono text-kb-text-primary">
          {formatRate(bestEntry.total)}
        </span>
      </div>
      <div className="flex items-center gap-2">
        <span
          className="w-2 h-2 rounded-full flex-shrink-0"
          style={{ background: '#ef4056' }}
        />
        <span className="text-kb-text-secondary">Errors</span>
        <span className="ml-auto tabular-nums font-mono text-kb-text-primary">
          {formatRate(bestEntry.errors)}
        </span>
      </div>
    </>
  )
}

function formatRate(reqPerSec: number): string {
  if (!Number.isFinite(reqPerSec)) return '—'
  if (reqPerSec === 0) return '0 req/s'
  if (reqPerSec < 1) return `${reqPerSec.toFixed(2)} req/s`
  if (reqPerSec < 10) return `${reqPerSec.toFixed(1)} req/s`
  return `${Math.round(reqPerSec)} req/s`
}

// HubbleL7StaleNotice — the range holds HTTP data, but nothing newer
// than `lastSeen`. It says when, not why: the traffic may have
// stopped, or the feed (the agent, its buffer, the backend) may have.
// Both read the same from here, and the panels below still show the
// range up to that point.
function HubbleL7StaleNotice({ lastSeen }: { lastSeen: number }) {
  const when = new Date(lastSeen * 1000).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
  return (
    <div className="rounded-lg border border-status-warn/30 bg-status-warn-dim/25 px-4 py-3 flex items-center gap-3">
      <Clock className="w-4 h-4 text-status-warn shrink-0" />
      <div className="min-w-0">
        <div className="text-[12px] font-medium text-status-warn">No HTTP data since {when}</div>
        <div className="text-[11px] text-kb-text-secondary mt-0.5">
          The panels show the selected range up to then, and pick up again when HTTP flows reach
          KubeBolt.
        </div>
      </div>
    </div>
  )
}

// HubbleMissingPlaceholder — what the Reliability tab shows while no Hubble
// flow reaches KubeBolt in the range on screen. The tab is never hidden
// (B1 = b): the page draws its own structure, without figures, so a cluster
// without Hubble sees what it would get and how to get it.
function HubbleMissingPlaceholder() {
  return (
    <MissingAddonView
      icon={<Activity className="w-4 h-4" />}
      title="See what this cluster is serving"
      footnote="Needs Cilium with Hubble enabled · the agent ships the flows"
      actions={
        <>
          <a
            href={siteDoc('agent', 'the-chart')}
            target="_blank"
            rel="noreferrer"
            className="px-3 py-2 text-xs font-medium text-white bg-kb-accent rounded-lg hover:bg-kb-accent/90 transition-colors text-center"
          >
            How to enable Hubble
          </a>
          <a
            href={siteDoc('dashboard', 'reliability--golden-signals-honest-colors')}
            target="_blank"
            rel="noreferrer"
            className="px-3 py-2 text-xs text-kb-text-primary border border-kb-border-active rounded-lg hover:bg-kb-card-hover transition-colors text-center"
          >
            What each panel shows
          </a>
        </>
      }
      emptyMessage="No data until Hubble flows arrive"
      kpis={[
        { label: 'Error rate', unit: '% 5xx', what: 'Share of requests that fail on the server side' },
        { label: 'Latency', unit: 'ms avg', what: 'How long the cluster takes to answer' },
        { label: 'Traffic', unit: 'req/s', what: 'How much traffic the cluster serves' },
        { label: 'Network drops', unit: 'L4 drops', what: 'Connections denied or refused' },
      ]}
      panels={[
        { title: 'Cluster error rate', what: '4xx and 5xx over time, with the request volume behind every point.', wide: true },
        { title: 'Top Workloads · Traffic', what: 'The services that carry the load, and how their responses split.' },
        { title: 'Error Hot-spots', what: 'Caller → service pairs that fail most: a 4xx points at the caller, a 5xx at the receiver.' },
        { title: 'Top Workloads · Latency', what: 'The slowest workloads, and how their latency moved over the range.' },
        { title: 'Network Drops', what: 'What a NetworkPolicy denies and which connections are refused, before any HTTP error shows.' },
      ]}
    >
      Request rate, errors and latency for each workload, who calls whom and fails, and the connections a
      NetworkPolicy drops. KubeBolt reads them from Hubble, Cilium&apos;s flow observer, with no change to your code.
      Each panel below fills in as soon as flows arrive.
    </MissingAddonView>
  )
}

// HubbleL7UnavailablePlaceholder — the range holds Hubble L3/L4
// flows but not one HTTP / L7 sample (HTTP data that only stopped
// gets HubbleL7StaleNotice instead). The cause is
// always the same: Cilium runs without the L7 proxy enabled. The
// distribution of WHY differs by platform — managed Kubernetes
// (GKE managed Dataplane V2 most prominently, but also AKS / EKS
// configurations where the operator can't toggle L7) is one bucket;
// any cluster where the Cilium config simply doesn't have
// `enable-l7-proxy` on is the other.
//
// Distinct from HubbleMissingPlaceholder because the operator's
// next action differs sharply: there it's "install Hubble"; here
// it's "your Cilium runs but L7 isn't on — fixable in self-managed
// installs, structural limit in some managed ones". The empty
// state communicates that without naming a single vendor — the
// operator's cluster might be on any platform and the diagnosis
// holds.
//
// Layout mirrors the missing-placeholder for visual consistency
// (same rounded card, same spacing) so the operator's mental
// model stays: "Reliability tab gave me a message instead of
// panels." Copy + the Activity icon do the differentiation.
function HubbleL7UnavailablePlaceholder() {
  return (
    <div className="rounded-lg border border-kb-border bg-kb-card p-8 text-center space-y-3">
      <div className="inline-flex items-center justify-center w-10 h-10 rounded-full bg-status-info-dim mb-1">
        <Activity className="w-5 h-5 text-status-info" />
      </div>
      <h3 className="text-sm font-semibold text-kb-text-primary">
        Hubble L7 metrics not available on this cluster
      </h3>
      <div className="text-xs text-kb-text-secondary max-w-lg mx-auto space-y-2">
        <p>
          Hubble is connected and shipping L3/L4 flows, but no HTTP / L7
          telemetry is reaching KubeBolt. The cluster's Cilium install
          is running without the L7 proxy enabled — KubeBolt has the
          flow data, but not the HTTP layer detail this tab is
          designed to surface.
        </p>
        <p>
          On{' '}
          <span className="text-kb-text-primary font-medium">self-managed
          Cilium</span> (any platform — EKS, AKS, GKE Standard,
          on-prem), enable it via{' '}
          <code className="font-mono mx-1">enable-l7-proxy</code>
          in your Cilium config and the panels populate automatically
          once HTTP traffic starts flowing.
        </p>
        <p>
          On{' '}
          <span className="text-kb-text-primary font-medium">managed
          Kubernetes where the L7 toggle isn't exposed</span> (GKE
          managed Dataplane V2 being the canonical case), this is a
          platform limitation outside KubeBolt's reach. The L3/L4
          flows you have are still available in the Cluster Map
          Traffic layout.
        </p>
        <p className="pt-1">
          <a
            href={siteDoc('dashboard', 'reliability--golden-signals-honest-colors')}
            target="_blank"
            rel="noreferrer"
            className="text-kb-accent hover:underline"
          >
            Agent docs — Hubble L7 caveats →
          </a>
        </p>
      </div>
    </div>
  )
}
