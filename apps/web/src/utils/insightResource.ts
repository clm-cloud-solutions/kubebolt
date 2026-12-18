// insightResourcePath — the detail page of the object an insight is about.
//
// The engine writes `resource` as "Kind/namespace/name", or "Kind/name" for a
// cluster-scoped object (Node, Namespace). Routes are the same ones
// ResourceDetailPage resolves (its kindToRoute); only the kinds the insight
// rules emit are listed. Null when the kind has no detail page here, so the
// caller keeps its list link.
const INSIGHT_KIND_ROUTE: Record<string, string> = {
  Pod: 'pods',
  Deployment: 'deployments',
  StatefulSet: 'statefulsets',
  DaemonSet: 'daemonsets',
  Job: 'jobs',
  CronJob: 'cronjobs',
  Service: 'services',
  Node: 'nodes',
  Namespace: 'namespaces',
  PVC: 'pvcs',
  HPA: 'hpas',
  NetworkPolicy: 'networkpolicies',
  PodDisruptionBudget: 'pdbs',
  Certificate: 'certificates',
  Application: 'argocdapps',
}

export function insightResourcePath(resource: string | undefined): string | null {
  if (!resource) return null
  const parts = resource.split('/')
  const route = INSIGHT_KIND_ROUTE[parts[0]]
  if (!route) return null
  if (parts.length === 3 && parts[1] && parts[2]) return `/${route}/${parts[1]}/${parts[2]}`
  if (parts.length === 2 && parts[1]) return `/${route}/_/${parts[1]}`
  return null
}

// splitAtResource finds where an insight's message names its object, so the
// name itself can be the link («Container api in pod shop/api-7d9 is…»). The
// engine writes the object as "namespace/name" (or the bare name for a
// cluster-scoped one) inside its messages. Null when the message does not name
// it, or names it only as part of a longer word: then the caller keeps the
// resource line as the link.
export function splitAtResource(
  message: string,
  resource: string | undefined,
): { before: string; name: string; after: string } | null {
  if (!message || !resource) return null
  const parts = resource.split('/')
  const needle = parts.length === 3 ? `${parts[1]}/${parts[2]}` : parts.length === 2 ? parts[1] : ''
  if (!needle) return null
  const word = /[A-Za-z0-9._/-]/
  let from = 0
  for (;;) {
    const at = message.indexOf(needle, from)
    if (at < 0) return null
    const end = at + needle.length
    const prev = at > 0 ? message[at - 1] : ''
    const next = end < message.length ? message[end] : ''
    // A trailing dot ends a sentence; any other name character means the
    // needle is only part of a longer name.
    if (!word.test(prev) && (!word.test(next) || (next === '.' && !word.test(message[end + 1] ?? '')))) {
      return { before: message.slice(0, at), name: needle, after: message.slice(end) }
    }
    from = at + 1
  }
}
