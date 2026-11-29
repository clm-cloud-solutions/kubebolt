import { useState, type FormEvent } from 'react'
import { AlertTriangle, CheckCircle2, KeyRound, Loader2, Save, X } from 'lucide-react'
import { api } from '@/services/api'
import { SectionCard } from './SectionCard'
import { Field } from '@/pages/admin/settings/SettingsField'

// Account settings › Security: change your password. The server keeps this
// browser signed in and signs out every other device.

const input =
  'w-full px-2 py-1.5 rounded-md bg-kb-bg border border-kb-border text-xs text-kb-text-primary focus:outline-none focus:border-kb-accent'

export function SecurityTab() {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState(false)

  const dirty = current !== '' || next !== '' || confirm !== ''
  const mismatch = confirm.length > 0 && confirm !== next
  const tooShort = next.length > 0 && next.length < 8
  const canSave = !saving && current.length > 0 && next.length >= 8 && confirm === next

  const clear = () => {
    setCurrent('')
    setNext('')
    setConfirm('')
    setError(null)
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!canSave) return
    setError(null)
    setDone(false)
    setSaving(true)
    try {
      await api.changePassword(current, next)
      setDone(true)
      setCurrent('')
      setNext('')
      setConfirm('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The password could not be changed')
    } finally {
      setSaving(false)
    }
  }

  return (
    <form onSubmit={submit} className="space-y-5" aria-label="Change password">
      <SectionCard
        icon={<KeyRound className="w-4 h-4 text-kb-accent" />}
        title="Password"
        subtitle="This browser stays signed in; every other device has to sign in again."
      >
        <Field label="Current password">
          <input
            aria-label="Current password"
            type="password"
            autoComplete="current-password"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
            className={input}
          />
        </Field>
        <Field
          label="New password"
          helper={<span className={tooShort ? 'text-status-error' : undefined}>At least 8 characters.</span>}
        >
          <input
            aria-label="New password"
            type="password"
            autoComplete="new-password"
            value={next}
            onChange={(e) => setNext(e.target.value)}
            className={input}
          />
        </Field>
        <Field
          label="Confirm new password"
          helper={mismatch ? <span className="text-status-error">The two passwords do not match.</span> : undefined}
        >
          <input
            aria-label="Confirm new password"
            type="password"
            autoComplete="new-password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            className={input}
          />
        </Field>
      </SectionCard>

      <div className="bg-kb-card border border-kb-border rounded-xl">
        <div className="p-3 flex items-center justify-end gap-2">
          {dirty && !saving && (
            <button
              type="button"
              onClick={clear}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-kb-text-secondary border border-kb-border rounded-lg hover:bg-kb-card-hover transition-colors"
            >
              <X className="w-3.5 h-3.5" />
              Cancel
            </button>
          )}
          <button
            type="submit"
            disabled={!canSave}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-kb-accent rounded-lg hover:bg-kb-accent/90 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            {saving ? 'Saving…' : 'Change password'}
          </button>
        </div>
        {error && (
          <div role="alert" className="mx-3 mb-3 flex items-start gap-2 px-3 py-2 rounded-lg bg-status-error-dim text-status-error text-xs">
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
            <div>{error}</div>
          </div>
        )}
        {done && !dirty && (
          <div role="status" className="mx-3 mb-3 flex items-start gap-2 px-3 py-2 rounded-lg bg-status-ok-dim text-status-ok text-xs">
            <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
            <div>Password changed. Other devices were signed out.</div>
          </div>
        )}
      </div>
    </form>
  )
}
