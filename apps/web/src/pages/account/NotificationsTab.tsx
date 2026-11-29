import { useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, Bell, CheckCircle2, Loader2, Save, X } from 'lucide-react'
import { api, type NoticeCategory, type NoticePreference } from '@/services/api'
import { LoadingSpinner } from '@/components/shared/LoadingSpinner'
import { CATEGORY_COPY } from '@/utils/notifications'
import { SectionCard } from './SectionCard'
import { Field } from '@/pages/admin/settings/SettingsField'

// Account settings › Notifications: what reaches the person's bell, by
// category. Every one starts on. The bell never sends email; the install's
// Slack, Discord and email channels are an admin's, in Administration.

const prefsKey = ['notifications', 'preferences'] as const

type BellState = Partial<Record<NoticeCategory, boolean>>

function bellState(kinds: NoticePreference[] | undefined): BellState {
  const out: BellState = {}
  for (const k of kinds ?? []) out[k.kind] = k.inApp
  return out
}

export function NotificationsTab() {
  const prefs = useQuery({ queryKey: prefsKey, queryFn: api.getNotificationPreferences, retry: false })
  if (prefs.isLoading) return <LoadingSpinner />
  return <NotificationsForm kinds={prefs.isError ? null : prefs.data?.kinds ?? []} />
}

function NotificationsForm({ kinds }: { kinds: NoticePreference[] | null }) {
  const qc = useQueryClient()
  const [initialBell, setInitialBell] = useState<BellState>(() => bellState(kinds ?? undefined))
  const [bell, setBell] = useState<BellState>(() => bellState(kinds ?? undefined))
  const [savedAt, setSavedAt] = useState<number | null>(null)

  const changedBell = (Object.keys(bell) as NoticeCategory[]).filter((k) => bell[k] !== initialBell[k])
  const isDirty = changedBell.length > 0

  const save = useMutation({
    mutationFn: async () => {
      const res = await api.setNotificationPreferences(changedBell.map((k) => ({ kind: k, inApp: !!bell[k] })))
      qc.setQueryData(prefsKey, res)
    },
    onSuccess: () => {
      setInitialBell(bell)
      setSavedAt(Date.now())
    },
  })

  const submit = (e: FormEvent) => {
    e.preventDefault()
    save.mutate()
  }

  return (
    <form onSubmit={submit} className="space-y-5">
      <SectionCard
        icon={<Bell className="w-4 h-4 text-kb-accent" />}
        title="In your bell"
        subtitle="What shows up in the bell at the top of every page. It keeps the last 30 days."
      >
        {kinds === null ? (
          <p className="text-xs text-kb-text-tertiary">The notifications bell is not available on this installation.</p>
        ) : (
          kinds.map((p) => {
            const copy = CATEGORY_COPY[p.kind]
            if (!copy) return null
            const on = p.locked ? true : !!bell[p.kind]
            return (
              <Field
                key={p.kind}
                label={copy.label}
                dirty={!p.locked && bell[p.kind] !== initialBell[p.kind]}
                helper={
                  <>
                    {copy.description}
                    {copy.adminOnly && ' Only admins of the organization receive these.'}
                    {p.locked && ' Always on: an approval nobody sees expires.'}
                  </>
                }
              >
                <label className={`inline-flex items-center gap-2 text-xs text-kb-text-primary ${p.locked ? 'cursor-not-allowed' : 'cursor-pointer'}`}>
                  <input
                    type="checkbox"
                    checked={on}
                    disabled={p.locked}
                    onChange={(e) => setBell({ ...bell, [p.kind]: e.target.checked })}
                    className="accent-kb-accent disabled:opacity-60"
                    aria-label={`${copy.title} in your bell`}
                  />
                  {p.locked ? 'Always in your bell' : 'Show in your bell'}
                </label>
              </Field>
            )
          })
        )}
      </SectionCard>

      <div className="bg-kb-card border border-kb-border rounded-xl">
        <div className="p-3 flex items-center justify-end gap-2">
          {isDirty && !save.isPending && (
            <button
              type="button"
              onClick={() => setBell(initialBell)}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-kb-text-secondary border border-kb-border rounded-lg hover:bg-kb-card-hover transition-colors"
            >
              <X className="w-3.5 h-3.5" />
              Cancel
            </button>
          )}
          <button
            type="submit"
            disabled={!isDirty || save.isPending}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-kb-accent rounded-lg hover:bg-kb-accent/90 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            {save.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            {save.isPending ? 'Saving…' : 'Save changes'}
          </button>
        </div>
        {save.isError && (
          <div role="alert" className="mx-3 mb-3 flex items-start gap-2 px-3 py-2 rounded-lg bg-status-error-dim text-status-error text-xs">
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
            <div>{(save.error as Error)?.message || 'Failed to save.'}</div>
          </div>
        )}
        {savedAt && !isDirty && !save.isPending && (
          <div role="status" className="mx-3 mb-3 flex items-start gap-2 px-3 py-2 rounded-lg bg-status-ok-dim text-status-ok text-xs">
            <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
            <div>Notification settings saved. Your bell follows them from its next notice.</div>
          </div>
        )}
      </div>
    </form>
  )
}
