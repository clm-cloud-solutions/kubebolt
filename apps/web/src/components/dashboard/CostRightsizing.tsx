import { Link } from 'react-router-dom'
import { Scale, Info } from 'lucide-react'
import { HoverTooltip, TooltipHeader, TooltipRow, TooltipNote } from '@/components/shared/Tooltip'
import { AskCopilotButton } from '@/components/copilot/AskCopilotButton'
import { formatMoney, formatCPU, formatMemory } from '@/utils/formatters'
import { estimateMonthlySavings, type NodeRates } from '@/hooks/useClusterCost'
import { historyNeededLabel, managedByWords, recChange, type Recommendation, type RightSizingState } from '@/hooks/useRightSizing'

// CostRightsizing — the FinOps lens on the shared right-sizing engine
// (design/kubebolt-cost-redesign.html "Rightsizing recommendations").
// Same recommendations RightSizingPanel renders on Capacity, but
// framed by MONEY: each over-provisioned workload's reclaimable
// cores/GiB priced at the cluster's node list prices, sorted by $/mo.
// That money is the price of capacity freed, not a saving: freed requests
// become idle on the same nodes, and the bill falls only once nodes or
// disks are removed (26-nov).
//
// Only over-provisioned findings appear here — near-limit and
// no-specs recs are a sizing concern with no dollar saving, so they
// stay on Capacity's panel. One engine, two lenses (§ design decision).
//
// The mockup's "Apply via PR" button is deliberately NOT rendered:
// there is no PR-generation backend yet, and a dead button reads as a
// broken promise. Each row instead links to the workload, where the
// operator acts today; automated PRs are a documented fast-follow.

interface Props {
  recs: Recommendation[]
  rates: NodeRates
  savingsMonthly: number
  // What right-sizing could evaluate (useRightSizing's rightSizingState): only
  // `clean` may say "well sized" — while loading, after a failed read or while
  // collecting the list is empty for a reason that is not "nothing to hand back".
  rightSizing: RightSizingState
  // The history right-sizing required (Settings › General); 48 by default.
  minHistoryHours?: number
}

const KIND_TO_PATH: Record<string, string> = {
  Deployment: 'deployments',
  StatefulSet: 'statefulsets',
  DaemonSet: 'daemonsets',
}

interface Priced {
  rec: Recommendation
  savings: number
  cpuReclaimMilli: number
  memReclaimBytes: number
}

// The provider's workloads (P17) go last, named, and price nothing: only the
// provider can resize them, and the total leaves them out.
function priceRecs(recs: Recommendation[], rates: NodeRates): Priced[] {
  return recs
    .map((rec) => {
      const { freedCpu: cpuReclaimMilli, freedMem: memReclaimBytes } = recChange(rec)
      const savings = rec.managedBy ? 0 : estimateMonthlySavings(cpuReclaimMilli, memReclaimBytes, rates)
      return { rec, savings, cpuReclaimMilli, memReclaimBytes }
    })
    .filter((p) => p.savings > 0 || (p.rec.managedBy && (p.cpuReclaimMilli > 0 || p.memReclaimBytes > 0)))
    .sort((a, b) => Number(!!a.rec.managedBy) - Number(!!b.rec.managedBy) || b.savings - a.savings)
}

export function CostRightsizing({ recs, rates, savingsMonthly, rightSizing, minHistoryHours }: Props) {
  const priced = priceRecs(recs, rates)

  // Kobi payload — the priced recommendations the user sees, so the
  // LLM prioritizes by what each frees and risk. Reuses the shared right_sizing
  // panel prompt. Carries the ACTUAL request / P95 / suggested values
  // per resource (not just the reclaim delta) so the LLM never has to
  // infer a spec it wasn't given — the same gap that made it guess an
  // allocation on the cost breakdown.
  const kobiRows = priced.filter((p) => !p.rec.managedBy).slice(0, 10).map(({ rec, savings }) => {
    const blob: Record<string, string | number> = {
      workload: `${rec.namespace}/${rec.name}`,
      kind: rec.kind,
      // Keep cents — rounding to whole dollars reported a real
      // ~$0.39/mo as "$0" and the LLM read it as nothing freed. Named for
      // what it is: the list price of the capacity freed, not a saving.
      freed_usd_per_mo_at_list_price: Math.round(savings * 100) / 100,
      // Every value below is per pod; what is freed is that × pods.
      pods: rec.pods,
    }
    if (rec.cpu.state === 'over') {
      if (rec.cpu.request > 0) blob.cpu_request_milli_per_pod = Math.round(rec.cpu.request)
      if (rec.cpu.p95 > 0) blob.cpu_p95_milli_per_pod = Math.round(rec.cpu.p95)
      if (rec.cpu.suggestRequest) blob.cpu_suggest_milli_per_pod = Math.round(rec.cpu.suggestRequest)
    }
    if (rec.mem.state === 'over') {
      if (rec.mem.request > 0) blob.mem_request_mib_per_pod = Math.round(rec.mem.request / (1024 * 1024))
      if (rec.mem.peak) blob.mem_peak_mib_per_pod = Math.round(rec.mem.peak / (1024 * 1024))
      if (rec.mem.suggestRequest) blob.mem_suggest_mib_per_pod = Math.round(rec.mem.suggestRequest / (1024 * 1024))
    }
    return blob
  })

  return (
    <div className="rounded-[10px] border border-kb-border bg-kb-card p-4">
      <div className="flex items-center justify-between mb-3 gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-kb-text-secondary shrink-0">
            <Scale className="w-4 h-4" />
          </span>
          <h4 className="text-sm font-semibold text-kb-text-primary truncate">
            Rightsizing: capacity freed
          </h4>
          <HoverTooltip
            body={
              <>
                <TooltipHeader right="7 days · busiest pod">Rightsizing: capacity freed</TooltipHeader>
                <TooltipRow color="#22d68a" label="Basis" value="reclaimable × node list prices" />
                <TooltipNote>
                  What shrinking over-provisioned workloads to what they use over 7 days (CPU at
                  its P95, memory at its peak, on the busiest pod) plus headroom would free, by
                  half a request at most in one step, priced at this cluster's CPU and RAM list
                  prices.
                  It is not a saving yet: the freed capacity sits idle on the same nodes, and
                  the bill falls only when nodes or disks are removed. These are suggestions to
                  measure before and after. Near-limit and no-specs recommendations, a sizing
                  concern, live on the Capacity tab.
                </TooltipNote>
              </>
            }
          >
            <button
              type="button"
              aria-label="About the capacity rightsizing frees"
              className="shrink-0 text-kb-text-tertiary hover:text-kb-text-secondary transition-colors"
            >
              <Info className="w-3 h-3" />
            </button>
          </HoverTooltip>
          {priced.length > 0 && (
            <AskCopilotButton
              payload={{
                type: 'panel_inquiry',
                panel: 'right_sizing',
                rangeLabel: '7 days, busiest pod',
                rows: kobiRows,
                truncatedFromTotal: priced.filter((p) => !p.rec.managedBy).length,
              }}
              variant="icon"
              label="Ask Kobi about these rightsizing suggestions"
            />
          )}
        </div>
        <span className="text-[10px] font-mono text-kb-text-tertiary shrink-0">
          7 days · busiest pod
        </span>
      </div>

      {priced.length === 0 ? (
        <div className="py-8 text-center text-xs text-kb-text-tertiary">
          {rightSizing === 'loading'
            ? 'Computing from 7d P95…'
            : rightSizing === 'error'
              ? 'Couldn’t read usage history — right-sizing tries again in 5 min'
              : rightSizing === 'collecting'
                ? `Collecting samples — right-sizing needs ${historyNeededLabel(minHistoryHours)} of usage history`
                : rates.available
                  ? 'No over-provisioned workloads — well sized'
                  : 'Cost rates unavailable — the capacity can’t be priced'}
        </div>
      ) : (
        <>
          <ul className="space-y-1 max-h-[380px] overflow-y-auto pr-1">
            {priced.map(({ rec, savings, cpuReclaimMilli, memReclaimBytes }) => {
              const path = KIND_TO_PATH[rec.kind]
              const detail: string[] = []
              if (cpuReclaimMilli > 0) detail.push(`−${formatCPU(cpuReclaimMilli)}`)
              if (memReclaimBytes > 0) detail.push(`−${formatMemory(memReclaimBytes)}`)
              const inner = (
                <div className="flex items-center gap-3 py-1.5 min-w-0 flex-1">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline gap-1.5 truncate">
                      <span className="text-xs text-kb-text-primary truncate">{rec.name}</span>
                      <span className="text-[10px] font-mono text-kb-text-tertiary truncate">
                        {rec.namespace}
                      </span>
                    </div>
                    <div className="text-[10px] font-mono text-kb-text-tertiary truncate mt-0.5">
                      {rec.managedBy ? `${managedByWords(rec.managedBy)} · only the provider can resize it` : `${detail.join(' · ')} reclaimable`}
                    </div>
                  </div>
                  {rec.managedBy ? (
                    <span className="text-[10px] font-mono text-kb-text-tertiary shrink-0">not counted</span>
                  ) : (
                    <span className="text-xs font-mono font-semibold text-kb-accent shrink-0 tabular-nums">
                      {formatMoney(savings, { exact: true })}/mo
                    </span>
                  )}
                </div>
              )
              return (
                <li key={`${rec.namespace}/${rec.kind}/${rec.name}`}>
                  <HoverTooltip
                    body={
                      <RowTooltip
                        rec={rec}
                        rates={rates}
                        savings={savings}
                        cpuReclaimMilli={cpuReclaimMilli}
                        memReclaimBytes={memReclaimBytes}
                      />
                    }
                  >
                    {path ? (
                      <Link
                        to={`/${path}/${encodeURIComponent(rec.namespace)}/${encodeURIComponent(rec.name)}`}
                        className="block px-2 rounded transition-colors hover:bg-kb-card-hover"
                      >
                        {inner}
                      </Link>
                    ) : (
                      <div className="px-2">{inner}</div>
                    )}
                  </HoverTooltip>
                </li>
              )
            })}
          </ul>
          {savingsMonthly > 0 && (
            <div className="mt-3 pt-3 border-t border-kb-border flex items-center justify-between">
              <span className="text-[11px] font-mono text-kb-text-tertiary">
                Freed in all, at list prices · a saving once nodes go
              </span>
              <span className="text-sm font-mono font-semibold text-kb-accent tabular-nums">
                {formatMoney(savingsMonthly, { exact: true })}/mo
              </span>
            </div>
          )}
        </>
      )}
    </div>
  )
}

// RowTooltip — the audit trail behind a row's $X/mo, mirroring
// Capacity's per-recommendation tooltip but through the cost lens:
// each over-provisioned resource's request → suggested size, its P95,
// and the dollars that resource specifically contributes to what the
// row frees. Makes the headline figure inspectable instead of a black box.
function RowTooltip({
  rec,
  rates,
  savings,
  cpuReclaimMilli,
  memReclaimBytes,
}: {
  rec: Recommendation
  rates: NodeRates
  savings: number
  cpuReclaimMilli: number
  memReclaimBytes: number
}) {
  const cpuWorth = estimateMonthlySavings(cpuReclaimMilli, 0, rates)
  const memWorth = estimateMonthlySavings(0, memReclaimBytes, rates)
  return (
    <>
      <TooltipHeader right={`${formatMoney(savings, { exact: true })}/mo`}>
        {rec.name} · {rec.namespace}
      </TooltipHeader>
      {cpuReclaimMilli > 0 && (
        <>
          <TooltipRow
            color="#22d68a"
            label={perPodLabel('CPU request', rec.pods)}
            value={`${formatCPU(rec.cpu.request)} → ${formatCPU(rec.cpu.suggestRequest ?? rec.cpu.request)}`}
          />
          <TooltipRow
            color={null}
            label="CPU P95 · frees"
            value={`${formatCPU(rec.cpu.p95)} · ${formatMoney(cpuWorth, { exact: true })}/mo`}
          />
        </>
      )}
      {memReclaimBytes > 0 && (
        <>
          <TooltipRow
            color="#4c9aff"
            label={perPodLabel('Mem request', rec.pods)}
            value={`${formatMemory(rec.mem.request)} → ${formatMemory(rec.mem.suggestRequest ?? rec.mem.request)}`}
          />
          <TooltipRow
            color={null}
            label="Mem peak · frees"
            value={`${formatMemory(rec.mem.peak || rec.mem.p95)} · ${formatMoney(memWorth, { exact: true })}/mo`}
          />
        </>
      )}
      <TooltipNote>
        Suggested size = what the busiest pod used over 7 days (CPU at its P95, memory at its
        peak) plus headroom, by half a request at most in one step. Applying it frees the
        reclaimable capacity over every pod, worth the $/mo at this cluster's list prices: a
        saving only once nodes go.
      </TooltipNote>
    </>
  )
}

// perPodLabel names a per-pod value when the workload runs more than one pod.
function perPodLabel(label: string, pods: number): string {
  return pods > 1 ? `${label} · per pod (${pods})` : label
}
