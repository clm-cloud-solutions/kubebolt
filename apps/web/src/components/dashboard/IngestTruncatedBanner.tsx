import { Link } from 'react-router-dom'
import { AlertOctagon, AlertTriangle } from 'lucide-react'
import { useCapabilities } from '@/hooks/useCapabilities'
import type { CapabilityState } from '@/services/api'

// IngestTruncatedBanner — the point-of-use consequence of #50's worst case:
// under the HARD regime (Free), the active-series cap drops new series at
// ingest, which changes what every panel on this page can even see. The
// state lives in Billing; the consequence lives HERE, so this banner does too
// — permanent until resolved, with the numbers, the concrete consequence, and
// the remedy one click away.
//
// Nodes and pods past the plan's size get an amber notice instead, never the
// red one (finding #117): nothing cuts them, on any plan. The red banner used
// to say «ingestion truncated… not recorded» for them while every node and
// pod kept sending.
//
// Renders nothing when the org is within its plan, on paid plans (overage
// bills, nothing is dropped), or on installs without the capability registry.

export type IngestNotice =
  | { kind: 'series-cap'; state: CapabilityState }
  | { kind: 'past-plan-size'; state: CapabilityState }

// ingestNotice picks what the Overview says, if anything. The series cap wins:
// it is the one that loses data.
export function ingestNotice(byId: Record<string, CapabilityState | undefined>): IngestNotice | null {
  const series = byId['active_series']
  if (series?.status === 'degraded') return { kind: 'series-cap', state: series }
  const ingest = byId['ingest_caps']
  if (ingest?.status === 'near' && pastPlanSize(ingest)) return { kind: 'past-plan-size', state: ingest }
  return null
}

// pastPlanSize: a hard-caps plan (Free) with more nodes or pods than it is
// meant for. «Approaching» (also near) and soft-cap plans say nothing here.
function pastPlanSize(s: CapabilityState): boolean {
  const d = (s.detail ?? {}) as Record<string, unknown>
  if (d.hardCaps !== true) return false
  const over = (n: unknown, max: unknown) =>
    typeof n === 'number' && typeof max === 'number' && max > 0 && n > max
  return over(d.nodes, d.maxNodes) || over(d.pods, d.maxPods)
}

export function IngestTruncatedBanner() {
  const { byId } = useCapabilities()
  const notice = ingestNotice(byId)
  if (!notice) return null

  const { state } = notice
  const d = (state.detail ?? {}) as Record<string, unknown>
  const n = (v: unknown) => (typeof v === 'number' ? v.toLocaleString() : String(v ?? '—'))
  const since = state.since ? new Date(state.since) : null
  const sinceLabel = since && !isNaN(since.getTime()) ? since.toLocaleString() : null

  if (notice.kind === 'past-plan-size') {
    return (
      <div className="rounded-lg border border-status-warn/30 bg-status-warn-dim px-4 py-3 flex items-center gap-3">
        <AlertTriangle className="w-4 h-4 text-status-warn shrink-0" />
        <div className="min-w-0">
          <div className="text-[12px]">
            <span className="font-medium text-status-warn">Past your plan&apos;s size</span>
            <span className="text-kb-text-primary">
              {' '}
              — {n(d.nodes)} nodes / {n(d.maxNodes)} · {n(d.pods)} pods / {n(d.maxPods)}.
            </span>
          </div>
          <div className="text-[11px] text-kb-text-secondary mt-0.5">
            Every node and pod is still monitored. What stops new data is the plan&apos;s metric series cap; upgrade
            to keep growing.
            {sinceLabel && <span className="opacity-75"> · since {sinceLabel}</span>}
          </div>
        </div>
        <span className="flex-1" />
        <Link
          to="/admin/billing"
          className="shrink-0 px-2.5 py-1 rounded-md border border-status-warn/40 text-[11px] font-medium text-status-warn hover:bg-status-warn-dim transition-colors"
        >
          Review plan →
        </Link>
      </div>
    )
  }

  return (
    <div className="rounded-lg border border-status-error/30 bg-status-error-dim/25 px-4 py-3 flex items-center gap-3">
      <AlertOctagon className="w-4 h-4 text-status-error shrink-0" />
      <div className="min-w-0">
        <div className="text-[12px]">
          <span className="font-medium text-status-error">Metric series cap engaged</span>
          <span className="text-kb-text-primary">
            {' '}
            — {n(d.count)} active series against a {n(d.max)} cap.
          </span>
        </div>
        <div className="text-[11px] text-kb-text-secondary mt-0.5">
          New metric series are dropped at ingest — charts for new pods and workloads stay empty or incomplete until the
          cap is raised.
          {sinceLabel && <span className="opacity-75"> · since {sinceLabel}</span>}
        </div>
      </div>
      <span className="flex-1" />
      <Link
        to="/admin/billing"
        className="shrink-0 px-2.5 py-1 rounded-md border border-status-error/40 text-[11px] font-medium text-status-error hover:bg-status-error-dim/40 transition-colors"
      >
        Review plan →
      </Link>
    </div>
  )
}
