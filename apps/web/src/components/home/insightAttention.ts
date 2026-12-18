// One «Needs your attention» row this module produces. Each edition's Home
// list takes it as one of its own rows.
export type InsightAttentionItem = {
  sev: 'crit'
  source: 'insights'
  text: string
  hint: string
  where: string
  to: string
  /** The cluster the row opens: the row switches to it first. */
  cluster?: string
}

// insightAttentionItems: one «Needs your attention» row per cluster with a
// critical insight still open. The verdict used to count clusters, agents,
// security findings (and, in the Enterprise edition, Autopilot) only, and
// read «All clear» beside a crash-looping workload (beta feedback, OBS-004).
// The counts come from /insights/summary, the same summary Fleet and the
// Overview read, so an insight the Insights page has silenced stays out here
// too.
export function insightAttentionItems(
  clusters: { clusterId?: string; name: string; displayName?: string }[],
  bySeverityCluster: Record<string, Record<string, number>> | undefined,
): InsightAttentionItem[] {
  const out: InsightAttentionItem[] = []
  for (const c of clusters) {
    const counts = c.clusterId ? bySeverityCluster?.[c.clusterId] : undefined
    const n = counts?.critical ?? 0
    if (n <= 0) continue
    const w = counts?.warning ?? 0
    out.push({
      sev: 'crit',
      source: 'insights',
      text: `${n} critical ${n === 1 ? 'insight' : 'insights'} open`,
      hint: w > 0 ? `and ${w} ${w === 1 ? 'warning' : 'warnings'}` : 'in this cluster',
      where: c.displayName || c.name,
      to: '/insights',
      cluster: c.clusterId,
    })
  }
  return out
}
