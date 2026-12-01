import { Link } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { Scale } from 'lucide-react'
import { useMetricsOnly } from '@/hooks/useMetricsOnly'
import {
  useRightSizing,
  historyNeededLabel,
  historySpanLabel,
  managedByWords,
  recChange,
  valueChanges,
  changeLabel,
  transitionWords,
  formatQuantity,
  type Recommendation,
  type ResourceFinding,
  type ResourceState,
  type Severity,
} from '@/hooks/useRightSizing'
import { LoadingSpinner } from '@/components/shared/LoadingSpinner'
import { HoverTooltip, TooltipHeader, TooltipNote, TooltipRow } from '@/components/shared/Tooltip'
import { AskCopilotButton } from '@/components/copilot/AskCopilotButton'
import type { ClusterOverview } from '@/types/kubernetes'
import type { PanelInquiryTriggerPayload } from '@/services/copilot/triggers'

// RightSizingPanel surfaces deterministic CPU/memory recommendations
// — workloads that are over-provisioned vs what they use, workloads
// using more than they reserve, workloads creeping into their limit,
// and workloads with no resource specs at all (the silent wedge of
// "we don't know how big this is supposed to be"). Each container is
// measured on its busiest pod; every value is per pod (finding #115).
//
// The recommendation computation lives in the shared useRightSizing
// hook (also feeding the Capacity summary strip and the Overview
// efficiency band); this component is only the list rendering. The
// user can audit the rule output via the per-row tooltip which shows
// raw P95 + spec values.

interface Props {
  installed: boolean
  overview?: ClusterOverview
}

const KIND_TO_PATH: Record<string, string> = {
  Deployment: 'deployments',
  StatefulSet: 'statefulsets',
  DaemonSet: 'daemonsets',
}

export function RightSizingPanel({ installed, overview }: Props) {
  const isMetricsOnly = useMetricsOnly()
  const { recs, isLoading, error, insufficientHistory, minHistoryHours, lowConfidence, windowDays } = useRightSizing(installed, overview)
  const queryClient = useQueryClient()

  if (!installed) return null

  // Metrics-only FIRST, before the error branch: right-sizing reads per-workload
  // requests/limits from the connector, which a monitored-only cluster has none
  // of, so /right-sizing returns "cluster not connected". That is EXPECTED here,
  // not a failure — show the note regardless of the query error instead of the
  // generic "couldn't load" state. (Full right-sizing from KSM is a Phase-2
  // capability.)
  if (isMetricsOnly) {
    return (
      <div className="rounded-lg border border-kb-border bg-kb-card p-4">
        <div className="flex items-center gap-2 mb-2">
          <span className="text-kb-text-secondary shrink-0">
            <Scale className="w-4 h-4" />
          </span>
          <h4 className="text-sm font-semibold text-kb-text-primary">Right-sizing Recommendations</h4>
        </div>
        <p className="text-[11px] text-kb-text-tertiary leading-relaxed">
          Right-sizing needs per-workload resource specs (requests/limits), which aren't
          available on a monitored-only cluster. Enable the agent-proxy (
          <code className="text-kb-text-secondary">rbac.mode=reader</code> or{' '}
          <code className="text-kb-text-secondary">operator</code>) or connect the cluster's API
          directly to surface recommendations.
        </p>
      </div>
    )
  }

  // The full list renders inside a scroll container (below) so every
  // recommendation is reachable. The Kobi payload stays capped — sending
  // the LLM the whole list would bloat the prompt — with truncatedFromTotal
  // telling it there's more it can pull via tools.
  const KOBI_ROW_CAP = 10

  if (!isLoading && !error && recs.length === 0) {
    // Not enough history yet — the cluster has under minHistoryHours of usage samples
    // (or none at all), so right-sizing makes no recommendations rather than
    // ones built on a quiet snapshot of a barely-run cluster (finding #74). Say
    // so plainly instead of hiding, so an empty panel doesn't read as "broken".
    if (insufficientHistory) {
      return (
        <div className="rounded-lg border border-kb-border bg-kb-card p-4">
          <div className="flex items-center gap-2 mb-2">
            <span className="text-kb-text-secondary shrink-0">
              <Scale className="w-4 h-4" />
            </span>
            <h4 className="text-sm font-semibold text-kb-text-primary">Right-sizing Recommendations</h4>
          </div>
          <p className="text-[11px] text-kb-text-tertiary leading-relaxed">
            Collecting samples — right-sizing needs {historyNeededLabel(minHistoryHours)} of usage history before it
            can tell real over-provisioning from a cluster that has only just started running.
            It fills in on its own.
          </p>
        </div>
      )
    }
    // Healthy cluster, nothing to recommend. Hide entirely rather
    // than show a "no recommendations" empty state — the absence
    // of the panel IS the all-clear signal in a dashboard already
    // dense with cards.
    return null
  }

  // Kobi panel-level payload — capped recs serialized via the
  // shared row helper so per-row and panel-level prompts can't
  // drift in shape.
  const kobiRows = recs.slice(0, KOBI_ROW_CAP).map(buildRowBlob)

  return (
    <div className="rounded-lg border border-kb-border bg-kb-card p-4">
      <div className="flex items-center justify-between mb-3 gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-kb-text-secondary shrink-0">
            <Scale className="w-4 h-4" />
          </span>
          <h4 className="text-sm font-semibold text-kb-text-primary truncate">
            Right-sizing Recommendations
          </h4>
          {recs.length > 0 && (
            <AskCopilotButton
              payload={{
                type: 'panel_inquiry',
                panel: 'right_sizing',
                rangeLabel: '7 days, busiest pod',
                rows: kobiRows,
                truncatedFromTotal: recs.length,
              }}
              variant="icon"
              label="Ask Kobi about right-sizing"
            />
          )}
        </div>
        {lowConfidence ? (
          // The platform lowered the minimum history (a trial cluster): say what
          // the numbers rest on, without dressing them as a 7-day P95.
          <span
            className="text-[10px] font-mono text-kb-text-tertiary shrink-0"
            title="Fewer than two days of usage history: the P95 has not seen two daily peaks yet. Confirm before resizing a critical workload."
          >
            based on {historySpanLabel(windowDays)} of agent samples · busiest pod · early estimate
          </span>
        ) : (
          <span className="text-[10px] font-mono text-kb-text-tertiary shrink-0">
            7 days · busiest pod · per pod
          </span>
        )}
      </div>

      {isLoading && (
        <div className="py-6">
          <LoadingSpinner size="sm" />
        </div>
      )}

      {error && !isLoading && (
        <div className="py-3 space-y-2">
          <p className="text-[12px] text-kb-text-secondary leading-relaxed">
            Couldn't load right-sizing right now — the metrics store isn't responding.
          </p>
          <button
            type="button"
            onClick={() => queryClient.invalidateQueries({ queryKey: ['rightsizing'] })}
            className="text-[11px] font-medium text-kb-accent hover:underline"
          >
            Retry
          </button>
        </div>
      )}

      {!isLoading && !error && recs.length > 0 && (
        // Scroll the full list rather than capping at N with a "+more"
        // line — every recommendation is reachable. pr-1 keeps the
        // scrollbar off the row content.
        <ul className="space-y-1 max-h-[420px] overflow-y-auto pr-1">
          {recs.map((r) => (
            <li key={`${r.namespace}/${r.kind}/${r.name}`}>
              <Row rec={r} span={lowConfidence ? historySpanLabel(windowDays) : '7 days'} />
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

// ─── Row + tooltip ───────────────────────────────────────────────

function Row({ rec, span }: { rec: Recommendation; span: string }) {
  const path = KIND_TO_PATH[rec.kind]
  const sevDot = SEVERITY_DOT[rec.severity]
  // The row shows ONE pod: each value that moves, as its manifest takes it
  // («Memory request 64 → 250 Mi»), never a figure added up over the pods —
  // «+1.5 Gi» on an 8-pod DaemonSet read as 1.5 Gi for the workload. The
  // tooltip says why, and what the change comes to over every pod. A lower
  // value is green (it frees); a higher one is plain. Segments wrap rather
  // than truncate, so no suggested value is hidden.
  const changes = valueChanges(rec)
  // Inner Link content — keeps the navigable region tight so the
  // user can still click anywhere on the row to open the workload.
  // Hover bg lives on the outer wrapper now so the row highlight
  // covers both the Link area and the per-row Kobi button.
  const inner = (
    <div className="flex items-center gap-3 py-1.5 min-w-0 flex-1">
      <span
        className="w-1.5 h-1.5 rounded-full shrink-0"
        style={{ background: sevDot }}
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-1.5 truncate">
          <span className="text-xs text-kb-text-primary truncate">{rec.name}</span>
          <span className="text-[10px] font-mono text-kb-text-tertiary truncate">
            {rec.namespace}
          </span>
          <span className="text-[9px] font-mono uppercase tracking-[0.06em] text-kb-text-tertiary shrink-0">
            {rec.kind}
            {rec.pods > 1 && ` · ${rec.pods} pods`}
          </span>
        </div>
        {changes.length > 0 ? (
          <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[10px] font-mono mt-0.5">
            {changes.map((c, i) => (
              <span key={`${c.container ?? ''}/${c.resource}/${c.field}`} className="whitespace-nowrap">
                {i > 0 && <span className="text-kb-text-tertiary mr-1.5">·</span>}
                {c.container && <span className="text-kb-text-secondary">{c.container} </span>}
                <span className="text-kb-text-tertiary">{changeLabel(c)} </span>
                <span
                  className={`font-semibold tabular-nums ${
                    rec.managedBy ? 'text-kb-text-secondary' : c.to < c.from ? 'text-kb-accent' : 'text-kb-text-primary'
                  }`}
                >
                  {transitionWords(c.resource, c.from, c.to)}
                </span>
              </span>
            ))}
          </div>
        ) : (
          <div className="text-[10px] font-mono text-kb-text-tertiary truncate mt-0.5">
            {rec.reason}
          </div>
        )}
      </div>
      {rec.managedBy && (
        <span className="text-[10px] font-mono text-kb-text-tertiary shrink-0" title="Only the provider can resize it: not counted in the total">
          {managedByWords(rec.managedBy)}
        </span>
      )}
      <span className="text-[9px] font-mono uppercase tracking-[0.06em] shrink-0" style={{ color: sevDot }}>
        {rec.severity}
      </span>
    </div>
  )
  // Per-row Kobi payload — single-row variant of panel_inquiry, so
  // the prompt builder picks the singular phrasing and the LLM
  // focuses on this one workload instead of summarizing a list.
  const kobiPayload: PanelInquiryTriggerPayload = {
    type: 'panel_inquiry',
    panel: 'right_sizing',
    rangeLabel: '7 days, busiest pod',
    rows: [buildRowBlob(rec)],
  }
  return (
    <HoverTooltip body={<RecommendationTooltip rec={rec} span={span} />} maxWidth={360}>
      <div className="group flex items-center gap-1 px-2 rounded transition-colors hover:bg-kb-card-hover focus-within:bg-kb-card-hover">
        {path ? (
          <Link
            to={`/${path}/${encodeURIComponent(rec.namespace)}/${encodeURIComponent(rec.name)}`}
            className="flex-1 min-w-0"
          >
            {inner}
          </Link>
        ) : (
          inner
        )}
        <AskCopilotButton
          payload={kobiPayload}
          variant="icon"
          label="Ask Kobi about this recommendation"
          className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity shrink-0"
        />
      </div>
    </HoverTooltip>
  )
}

// Per-row Kobi blob — same shape the panel-level button sends,
// just for a single rec. Kept as a top-level helper so the
// panel-level mapping and the row-level mapping can't drift.
function buildRowBlob(r: Recommendation): Record<string, string | number> {
  // Every value is one pod's (its containers added up); pods says how
  // many there are, so Kobi never divides a total itself (finding #115).
  const blob: Record<string, string | number> = {
    workload: `${r.namespace}/${r.name}`,
    kind: r.kind,
    severity: r.severity,
    reason: r.reason,
    pods: r.pods,
  }
  if (r.managedBy) blob.managed_by = `${managedByWords(r.managedBy)}: only the provider can resize it`
  if (r.cpu.state !== 'ok') {
    blob.cpu_state = r.cpu.state
    if (r.cpu.request > 0) blob.cpu_request_milli_per_pod = r.cpu.request
    if (r.cpu.limit > 0) blob.cpu_limit_milli_per_pod = r.cpu.limit
    if (r.cpu.p95 > 0) blob.cpu_p95_milli_per_pod = r.cpu.p95
    if (r.cpu.suggestRequest) blob.cpu_suggest_request_milli_per_pod = r.cpu.suggestRequest
    if (r.cpu.suggestLimit) blob.cpu_suggest_limit_milli_per_pod = r.cpu.suggestLimit
  }
  if (r.mem.state !== 'ok') {
    blob.mem_state = r.mem.state
    if (r.mem.request > 0) blob.mem_request_bytes_per_pod = r.mem.request
    if (r.mem.limit > 0) blob.mem_limit_bytes_per_pod = r.mem.limit
    if (r.mem.peak) blob.mem_peak_bytes_per_pod = r.mem.peak
    if (r.mem.suggestRequest) blob.mem_suggest_request_bytes_per_pod = r.mem.suggestRequest
    if (r.mem.suggestLimit) blob.mem_suggest_limit_bytes_per_pod = r.mem.suggestLimit
  }
  if (r.cpu.capped || r.mem.capped) blob.capped = 'held to half the request in one step'
  if ((r.containers ?? []).length > 1) blob.containers = r.containers.map((c) => c.name).join(', ')
  return blob
}

function RecommendationTooltip({ rec, span }: { rec: Recommendation; span: string }) {
  // The room the row does not have: per container and resource, what it
  // has, what it used, what changes and why; then what the change comes to
  // over every pod, which the row never adds up.
  const containers = rec.containers?.length ? rec.containers : [{ name: '', cpu: rec.cpu, mem: rec.mem }]
  const many = containers.length > 1
  const shown = containers.filter((c) => c.cpu.state !== 'ok' || c.mem.state !== 'ok')
  const total = recChange(rec)
  return (
    <>
      <TooltipHeader right={rec.severity.toUpperCase()}>
        {rec.name} · {rec.namespace}
      </TooltipHeader>
      <TooltipNote>
        {rec.pods > 1
          ? `Values for one pod. Each container is measured on the busiest of its ${rec.pods} pods over ${span}; every pod takes the same values.`
          : `Values for its one pod, from ${span} of usage.`}
      </TooltipNote>
      {shown.map((c) => (
        <div key={c.name || 'pod'} className="mt-2 pt-1.5 border-t border-kb-border/60">
          {many && <div className="text-[11px] font-mono font-semibold text-kb-text-primary mb-1">{c.name}</div>}
          <div className="space-y-2">
            {c.cpu.state !== 'ok' && <ResourceBlock resource="cpu" finding={c.cpu} />}
            {c.mem.state !== 'ok' && <ResourceBlock resource="memory" finding={c.mem} />}
          </div>
        </div>
      ))}
      {rec.pods > 1 && !rec.managedBy && totalWords(rec.pods, total) && (
        <div className="mt-2 pt-1.5 border-t border-kb-border/60">
          <TooltipNote>{totalWords(rec.pods, total)}</TooltipNote>
        </div>
      )}
      {rec.managedBy && (
        <div className="mt-2 pt-1.5 border-t border-kb-border/60">
          <TooltipNote>
            {capitalize(managedByWords(rec.managedBy))}: only the provider can resize it, so it is left out of the totals.
          </TooltipNote>
        </div>
      )}
    </>
  )
}

function ResourceBlock({ resource, finding: f }: { resource: 'cpu' | 'memory'; finding: ResourceFinding }) {
  const q = (v: number) => formatQuantity(resource, v)
  const value = (from: number, to?: number) => {
    if (!to || to === from) return from > 0 ? q(from) : 'none'
    return (
      <span className={`font-semibold ${to < from ? 'text-kb-accent' : ''}`}>{transitionWords(resource, from, to)}</span>
    )
  }
  return (
    <div className="space-y-0.5">
      <TooltipRow color={STATE_DOT[f.state]} label={`${resource === 'cpu' ? 'CPU' : 'Memory'} · ${stateWords(f)}`} />
      <TooltipRow color={null} label="Request" value={value(f.request, f.suggestRequest)} />
      {(f.limit > 0 || !!f.suggestLimit) && (
        <TooltipRow color={null} label="Limit" value={value(f.limit, f.suggestLimit)} />
      )}
      <TooltipRow color={null} label="Used · P95" value={q(f.p95)} />
      {resource === 'memory' && !!f.peak && <TooltipRow color={null} label="Used · peak" value={q(f.peak)} />}
      <div className="text-[10px] text-kb-text-tertiary leading-snug pt-0.5">{whyWords(resource, f)}</div>
    </div>
  )
}

// stateWords names both states a resource can be in at once: near its limit
// and with a request under what it uses.
function stateWords(f: ResourceFinding): string {
  if (f.state === 'near-limit' && f.request > 0 && !!f.suggestRequest && f.suggestRequest > f.request) {
    return 'near limit · request below usage'
  }
  return stateLabel(f.state)
}

// whyWords: the rule behind each suggested value, in the engine's terms
// (finding #115, P30–P33).
function whyWords(resource: 'cpu' | 'memory', f: ResourceFinding): string {
  const used = resource === 'cpu' ? 'P95' : 'peak'
  const factor = resource === 'cpu' ? '1.2' : '1.15'
  const usedValue = resource === 'cpu' ? f.p95 : (f.peak ?? f.p95)
  const parts: string[] = []
  if (f.state === 'near-limit' && f.limit > 0) {
    parts.push(`The ${used} is ${Math.round((usedValue / f.limit) * 100)} % of the limit: new limit = ${used} × 1.5.`)
  }
  if (f.request > 0 && !!f.suggestRequest && f.suggestRequest > f.request) {
    parts.push(`It uses more than it reserves: new request = ${used} × ${factor}, rounded up.`)
  }
  if (f.state === 'over') {
    parts.push(
      f.capped
        ? 'It uses under half its request. Its usage allows less, but one step cuts half at most; a later plan can go further.'
        : `It uses under half its request: new request = ${used} × ${factor}, rounded up, never under ${resource === 'cpu' ? '25m' : '32 Mi'}.`,
    )
  }
  if (f.state === 'no-specs') {
    parts.push(`No request or limit set: a first request = ${used} × ${factor}, rounded up.`)
  }
  return parts.join(' ')
}

// totalWords: what the change comes to over every pod, the reservation the
// scheduler sees. A limit reserves nothing, so only requests count.
function totalWords(pods: number, t: ReturnType<typeof recChange>): string {
  const added = [
    t.addedCpu > 0 && `${formatQuantity('cpu', t.addedCpu)} CPU`,
    t.addedMem > 0 && `${formatQuantity('memory', t.addedMem)} memory`,
  ].filter(Boolean)
  const freed = [
    t.freedCpu > 0 && `${formatQuantity('cpu', t.freedCpu)} CPU`,
    t.freedMem > 0 && `${formatQuantity('memory', t.freedMem)} memory`,
  ].filter(Boolean)
  const parts: string[] = []
  if (added.length) parts.push(`reserves ${added.join(' and ')} more`)
  if (freed.length) parts.push(`frees ${freed.join(' and ')}`)
  return parts.length ? `Over its ${pods} pods it ${parts.join(' and ')}.` : ''
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

function stateLabel(s: ResourceState): string {
  switch (s) {
    case 'near-limit': return 'near limit'
    case 'under': return 'request below usage'
    case 'over': return 'over-provisioned'
    case 'no-specs': return 'no specs'
    case 'ok': return 'ok'
  }
}

const STATE_DOT: Record<ResourceState, string> = {
  'near-limit': '#ef4056',
  under: '#f5a623',
  over: '#f5a623',
  'no-specs': '#4c9aff',
  ok: '#94a3b8',
}

const SEVERITY_DOT: Record<Severity, string> = {
  critical: '#ef4056',
  warning: '#f5a623',
  info: '#4c9aff',
}
