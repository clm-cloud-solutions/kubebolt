import { Link } from 'react-router-dom'
import { ShieldCheck } from 'lucide-react'
import { MissingAddonView } from '@/components/dashboard/MissingAddonView'
import { useAuth } from '@/contexts/AuthContext'
import { siteDoc } from '@/utils/docs'

// The scanners KubeBolt reads, and what each one fills.
const SCANNERS = [
  {
    name: 'Trivy Operator',
    adds: 'Vulnerabilities in your images, misconfigurations, risky RBAC, exposed secrets and the CIS benchmark.',
    doc: 'trivy',
  },
  { name: 'Kyverno', adds: 'The policies your workloads break, from its own policy reports.', doc: 'kyverno' },
  {
    name: 'Falco',
    adds: 'What happens inside running containers: shells, unexpected binaries, writes to sensitive paths.',
    doc: 'falco',
  },
]

// SecurityNoScanners — the Security page while no scanner has reported on any
// cluster (B1 = b). The page used to show its KPIs at zero, which reads as good
// news when nothing is looking, with a line under the table. It now draws its
// own structure without figures, and the card on top says what each scanner
// brings.
export function SecurityNoScanners() {
  const { hasRole } = useAuth()
  return (
    <MissingAddonView
      icon={<ShieldCheck className="w-4 h-4" />}
      title="No scanner has reported on any cluster yet"
      footnote="Install any of them, on one cluster or on all · each fills its own lenses"
      actions={
        <>
          <a
            href={siteDoc('security', 'wiring-the-sources')}
            target="_blank"
            rel="noreferrer"
            className="px-3 py-2 text-xs font-medium text-white bg-kb-accent rounded-lg hover:bg-kb-accent/90 transition-colors text-center"
          >
            How KubeBolt reads them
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
      extra={
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {SCANNERS.map((s) => (
            <div key={s.name} className="rounded-lg border border-kb-border bg-kb-bg p-3 flex flex-col gap-1.5">
              <div className="text-xs font-semibold text-kb-text-primary">{s.name}</div>
              <p className="text-xs text-kb-text-secondary leading-relaxed">{s.adds}</p>
              <a
                href={siteDoc(s.doc)}
                target="_blank"
                rel="noreferrer"
                className="mt-auto text-xs text-kb-accent hover:underline"
              >
                How to install →
              </a>
            </div>
          ))}
        </div>
      }
      emptyMessage="No data until a scanner reports"
      kpis={[
        { label: 'Critical', unit: 'critical', what: 'Open critical findings across the fleet' },
        { label: 'Affected', unit: 'workloads', what: 'Distinct workloads carrying a finding' },
        { label: 'Fixable', unit: '% fixable', what: 'Findings with a known remedy' },
        { label: 'Runtime', unit: 'threats', what: 'Threats seen in running containers, last 24 h' },
      ]}
      panels={[
        { title: 'Most exposed workloads', what: 'The workloads with the most critical and high findings, and which of them have a fix.' },
        { title: 'Top images', what: 'The images behind most vulnerabilities: fix one, and every workload using it improves.' },
        { title: 'Policy violations', what: 'Which policies fail, on which workloads, and how often.' },
        { title: 'CIS benchmark', what: 'How each cluster scores against the CIS Kubernetes benchmark, control by control.' },
      ]}
    >
      KubeBolt reads the reports of the scanners you run and turns them into one view of the fleet, each finding
      with its workload and its fix. Each scanner fills its own lenses.
    </MissingAddonView>
  )
}
