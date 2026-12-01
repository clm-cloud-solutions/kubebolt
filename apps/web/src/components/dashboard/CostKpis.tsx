import { TooltipHeader, TooltipRow, TooltipNote } from '@/components/shared/Tooltip'
import { KpiCard } from '@/components/shared/kpi/KpiCard'
import { BarList, KPI_COLOR, Legend, RingStat, SemiGauge, SplitBar } from '@/components/shared/kpi/MiniCharts'
import { columnsFor, useElementWidth } from '@/hooks/useElementWidth'
import { formatMoney, formatPercent } from '@/utils/formatters'
import type { ClusterCost } from '@/hooks/useClusterCost'
import { collectedLabel, historyNeededLabel, RIGHT_SIZING_ERROR_COPY, type RightSizingState } from '@/hooks/useRightSizing'
import { Link } from 'react-router-dom'
import { AnchorLink } from '@/components/shared/kpi/CardLinks'
import { shortenNodeName } from '@/components/resources/NodesSummaryStrip'

// CostKpis — the scan row at the top of the Cost sub-tab, in the site's
// card anatomy (KpiCard) like the Capacity and Reliability rows, so the
// sub-tabs read as one family. Every number derives from OpenCost series
// already in VM (see useClusterCost); the strip summarizes the panels below,
// it introduces no new data.
//
// Four cards, left→right by decreasing headline weight: what you spend
// (and where it goes) · what's idle · how much of that the recommendations
// recover · how well you use what you pay for. The unit cost (per pod)
// rides in the run-rate's sentence instead of a fifth card.

interface Props {
  cost: ClusterCost
  // $/mo from applying the rightsizing recommendations, priced at the
  // cluster's node rates. null-ish when rates are unknown → the card
  // falls back to a cores/GiB-free "see recs" sub-line.
  savingsMonthly: number
  recCount: number
  ratesAvailable: boolean
  // What right-sizing could evaluate (useRightSizing's rightSizingState): only
  // `clean` may say "well sized" — a failed read or a cluster still collecting
  // has evaluated nothing.
  rightSizing: RightSizingState
  windowDays?: number
  // The history right-sizing required (Settings › General); 48 by default.
  minHistoryHours?: number
}

// Efficiency thresholds — green when you use most of what you pay
// for, amber in the sloppy middle, red when the cluster is mostly
// idle spend. Matches the Overview efficiency band's framing.
//
// Above the reservation (over 105 %: pods burning more CPU than they asked
// for) it is amber, not "very efficient": the Overview band's over-commit
// branch. It used to read green and cap the ring at 100.
const OVER_COMMIT_PCT = 105

function effAccent(pct: number | null): 'ok' | 'warn' | 'crit' | 'default' {
  if (pct == null) return 'default'
  if (pct >= OVER_COMMIT_PCT) return 'warn'
  if (pct >= 60) return 'ok'
  if (pct >= 35) return 'warn'
  return 'crit'
}

// Hex for a Basis tooltip dot / chart that should TRACK a %-driven accent
// (Idle, Efficiency) instead of a fixed theme color — so the marker reads
// green when the metric is fine and amber/red only when it crosses the
// threshold.
function dotColor(accent: 'ok' | 'warn' | 'crit' | 'info' | 'default'): string {
  switch (accent) {
    case 'ok': return KPI_COLOR.ok
    case 'warn': return KPI_COLOR.warn
    case 'crit': return KPI_COLOR.err
    case 'info': return KPI_COLOR.info
    default: return '#8b93a7'
  }
}

const KPI_MIN_WIDTH = 280

export function CostKpis({ cost, savingsMonthly, recCount, ratesAvailable, rightSizing, windowDays, minHistoryHours }: Props) {
  const [gridRef, gridWidth] = useElementWidth<HTMLDivElement>()
  // Two thresholds, not one. At 31% idle a cluster is carrying normal burst
  // and HA headroom — amber, worth a look. At 90% it is paying for a cluster
  // it isn't running, and the card was reporting that in the same amber as
  // the merely-sloppy case.
  const idleAccent: 'crit' | 'warn' | 'default' =
    cost.idlePct == null ? 'default' : cost.idlePct >= 60 ? 'crit' : cost.idlePct >= 30 ? 'warn' : 'default'
  const idleLit = idleAccent === 'crit'
  // Where the idle spend sits, most first: the lit card names the node.
  const idleNodes = cost.byNode.filter((n) => n.idleMonthly > 0).sort((a, b) => b.idleMonthly - a.idleMonthly)
  const money = (v: number) => formatMoney(v, { exact: v < 100_000 })
  const topNs = [...cost.byNamespace].filter((n) => n.monthly > 0).sort((a, b) => b.monthly - a.monthly)
  // What rightsizing frees joins the idle spend: the requests go, the nodes
  // stay. The gauge is the share of the node spend idle after it, which only
  // consolidating onto fewer nodes turns into a lower bill.
  const idleAfterPct =
    ratesAvailable && savingsMonthly > 0 && cost.monthly > 0
      ? Math.min(100, ((cost.idleMonthly + savingsMonthly) / cost.monthly) * 100)
      : null
  let cpuUsed = 0
  let cpuAlloc = 0
  for (const n of cost.byNamespace) {
    cpuUsed += n.cpuUsed ?? 0
    cpuAlloc += n.cpuAllocated ?? 0
  }
  const eff = cost.efficiencyPct
  const effColor = dotColor(effAccent(eff))
  // What the cluster pays for outside its nodes, named in the run-rate card's
  // caption when OpenCost reports it.
  const beyondNodes = [
    { label: 'disks', monthly: cost.storageMonthly },
    { label: 'load balancers', monthly: cost.loadBalancerMonthly },
    { label: 'cluster fee', monthly: cost.managementMonthly },
  ].filter((p) => p.monthly > 0)

  return (
    <div
      ref={gridRef}
      className={`grid gap-4 ${gridWidth ? '' : 'grid-cols-1 sm:grid-cols-2 xl:grid-cols-4'}`}
      style={gridWidth ? { gridTemplateColumns: `repeat(${columnsFor(gridWidth, KPI_MIN_WIDTH, 16, [4, 2, 1])}, minmax(0, 1fr))` } : undefined}
    >
      <KpiCard
        primary
        value={formatMoney(cost.monthly, { exact: cost.monthly < 100_000 })}
        unit="/mo"
        description={`${formatMoney(cost.hourly)}/h${cost.costPerPod != null ? ` · ${money(cost.costPerPod)} per pod` : ''}`}
        viz={
          topNs.length > 0 ? (
            <BarList
              rows={topNs.slice(0, 3).map((n) => ({ label: n.namespace, value: n.monthly, display: money(n.monthly) }))}
            />
          ) : undefined
        }
        caption={`nodes, run-rate${beyondNodes.map((p) => ` · + ${p.label} ${money(p.monthly)}`).join('')}`}
        info={
          <>
            <TooltipHeader right="OpenCost">Monthly run-rate</TooltipHeader>
            <TooltipRow color="#22d68a" label="Nodes" value="node_total_hourly_cost × 730" />
            {beyondNodes.map((p) => (
              <TooltipRow key={p.label} label={`+ ${p.label}`} value={money(p.monthly)} />
            ))}
            <TooltipNote>
              The nodes' current hourly cost projected to a month: a run-rate, not
              month-to-date actuals. OpenCost prices at the provider's list prices (or
              the configured custom pricing): Savings Plans, reservations and committed
              use discounts are not in it, so the bill can be lower. Network egress is
              not priced. The bars are the namespaces it is
              attributed to; per pod is the run-rate spread over {cost.podCount ?? 'the'} running
              pods — a density signal, not any workload's bill.
            </TooltipNote>
          </>
        }
      />
      <KpiCard
        alert={idleLit ? 'warn' : undefined}
        value={money(cost.idleMonthly)}
        unit="/mo idle"
        description={
          cost.idlePct != null ? (
            <>
              {formatPercent(cost.idlePct)} of spend nothing requested
              {idleLit && idleNodes[0] && (
                <>
                  {' · most on '}
                  <Link
                    to={`/nodes/_/${idleNodes[0].node}`}
                    title={idleNodes[0].node}
                    className="underline decoration-dotted underline-offset-2 hover:text-kb-text-primary transition-colors"
                  >
                    {shortenNodeName(idleNodes[0].node)}
                  </Link>
                  {` (${money(idleNodes[0].idleMonthly)})`}
                </>
              )}
            </>
          ) : (
            'per month'
          )
        }
        viz={
          cost.monthly > 0 ? (
            <SplitBar
              parts={[
                { value: Math.max(0, cost.allocatedMonthly), color: KPI_COLOR.ok },
                { value: Math.max(0, cost.idleMonthly), hatched: true },
              ]}
              left={`allocated ${money(cost.allocatedMonthly)}`}
              // The label takes the card's alert colour, so a card lit amber does
              // not carry a red figure inside it.
              right={<span style={{ color: idleAccent === 'default' ? undefined : KPI_COLOR.warn }}>idle {money(cost.idleMonthly)}</span>}
            />
          ) : undefined
        }
        caption={
          idleLit ? (
            <>
              includes system overhead · <AnchorLink id="cost-breakdown">Cost breakdown</AnchorLink>
            </>
          ) : (
            'includes system overhead and HA headroom'
          )
        }
        info={
          <>
            <TooltipHeader right="unallocated">{idleLit && idleNodes.length > 0 ? 'Idle by node' : 'Idle'}</TooltipHeader>
            {idleLit && idleNodes.length > 0 ? (
              <div className="space-y-1">
                {idleNodes.slice(0, 4).map((n) => (
                  <TooltipRow
                    key={n.node}
                    color={KPI_COLOR.warn}
                    label={shortenNodeName(n.node)}
                    value={
                      <span className="whitespace-nowrap">
                        {money(n.idleMonthly)}/mo · {n.monthly > 0 ? Math.round((n.allocatedMonthly / n.monthly) * 100) : 0}% requested
                      </span>
                    }
                  />
                ))}
              </div>
            ) : (
              <TooltipRow color={dotColor(idleAccent)} label="Basis" value="node total − Σ allocated" />
            )}
            <TooltipNote>
              Capacity you pay for that no workload requested — the gap between the node
              bill and what's attributed to running pods. It also absorbs node-level
              system overhead (kubelet, container runtime, kernel) and kube/system-reserved,
              which no namespace requests — so not all of it is reclaimable waste. And some
              is intentional: the burst headroom + HA margin a demand spike or a lost node
              needs. Only consolidating onto fewer or smaller nodes turns it into a lower
              bill; right-sizing requests down adds to it until then. A resilience-for-cost
              trade, not free money.
            </TooltipNote>
          </>
        }
      />
      <KpiCard
        value={ratesAvailable && savingsMonthly > 0 ? formatMoney(savingsMonthly, { exact: true }) : '—'}
        unit="/mo freed"
        description={
          rightSizing === 'recs'
            ? `rightsizing ${recCount} ${recCount === 1 ? 'workload' : 'workloads'} · list prices`
            : rightSizing === 'loading'
              ? 'computing from 7d P95…'
              : rightSizing === 'error'
                ? RIGHT_SIZING_ERROR_COPY
                : rightSizing === 'collecting'
                  ? `collecting samples — needs ${historyNeededLabel(minHistoryHours)}`
                  : 'well sized — nothing to hand back'
        }
        viz={
          idleAfterPct != null ? (
            <SemiGauge
              percent={idleAfterPct}
              color={KPI_COLOR.ok}
              legend={
                <Legend
                  rows={[
                    // Capacity rightsizing would free, not money saved: it joins the idle spend.
                    { color: KPI_COLOR.ok, label: `${money(savingsMonthly)} freed` },
                    { color: KPI_COLOR.muted, label: `${money(cost.idleMonthly)} idle today` },
                  ]}
                />
              }
            />
          ) : undefined
        }
        caption={
          <>
            {rightSizing === 'collecting'
              ? collectedLabel(windowDays, minHistoryHours)
              : rightSizing === 'error'
                ? 'P95 not computed'
                : rightSizing === 'recs'
                  ? 'a saving only once nodes go'
                  : '7 days, busiest pod'}
          </>
        }
        info={
          <>
            <TooltipHeader right="7 days · busiest pod">Rightsizing: capacity freed</TooltipHeader>
            <TooltipRow color="#22d68a" label="Basis" value="reclaimable × node list prices" />
            <TooltipNote>
              What the recommendations below would free: the reclaimable cores / GiB (what
              each container&apos;s busiest pod used over 7 days plus headroom, by half a request
              at most in one step) priced at this cluster&apos;s CPU and RAM list prices. It is not a saving yet: freed requests become idle on the same
              nodes, and the bill falls only when nodes or disks are removed. The gauge is
              the share of the node spend idle after rightsizing, what consolidating onto
              fewer nodes could turn into a lower bill. These are suggestions: measure each
              change before and after.
            </TooltipNote>
          </>
        }
      />
      <KpiCard
        value={eff != null ? formatPercent(eff).replace('%', '') : '—'}
        unit="% of requests"
        description={
          eff != null && eff >= OVER_COMMIT_PCT ? 'CPU in use runs past what was requested' : 'of the requested CPU is in use'
        }
        viz={
          eff != null ? (
            <RingStat
              parts={[
                { value: Math.max(0, Math.min(100, eff)), color: effColor },
                { value: Math.max(0, 100 - Math.min(100, eff)), color: KPI_COLOR.track },
              ]}
              legend={
                cpuAlloc > 0 ? (
                  <Legend
                    rows={[
                      { color: effColor, label: `used ${cpuUsed.toFixed(1)} cores` },
                      { color: KPI_COLOR.muted, label: `requested ${cpuAlloc.toFixed(1)} cores` },
                    ]}
                  />
                ) : undefined
              }
            />
          ) : undefined
        }
        caption="CPU used ÷ allocated, all namespaces"
        info={
          <>
            <TooltipHeader right="CPU">Efficiency</TooltipHeader>
            <TooltipRow color={dotColor(effAccent(cost.efficiencyPct))} label="Basis" value="Σ used / Σ allocated cores" />
            <TooltipNote>
              How much of the CPU you've requested the cluster is actually using, blended
              across all namespaces. The same commitment signal as the Overview
              efficiency band — low means you're paying for headroom you don't touch.
            </TooltipNote>
          </>
        }
      />
    </div>
  )
}
