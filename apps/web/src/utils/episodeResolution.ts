// How an insight episode ended, as a person reads it. The API stores the
// resolution kind as a code (auto_recovered, rule_changed, …) and writes it as
// the reason of the transition that resolved the episode; every screen shows
// it written out, never the code itself. A kind added later without words
// here still reads without underscores.
const RESOLUTION_LABELS: Record<string, string> = {
  auto_recovered: 'auto-recovered',
  rule_changed: 'rule changed',
}

export function resolutionLabel(kind: string | null | undefined): string {
  if (!kind) return ''
  return RESOLUTION_LABELS[kind] ?? kind.replace(/_/g, ' ')
}
