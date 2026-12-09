/**
 * Settings page (thin renderer): the account's offline-alert threshold
 * (design decision 4 of add-offline-aware-scheduling). Shows the current
 * value from GET /api/v1/settings (the default when nothing was saved yet),
 * saves via PUT, and says exactly what happened inline — same notice style
 * as the other pages.
 */

import { useEffect, useState, type FormEvent } from 'react'
import { api, isAuthError, type AccountSettings } from '../lib/api'
import { useNavigate } from '../nav'
import { href } from '../lib/router'

const MIN_DAYS = 1
const MAX_DAYS = 14

export function SettingsPage() {
  const navigate = useNavigate()
  const [settings, setSettings] = useState<AccountSettings | null>(null)
  const [value, setValue] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    let cancelled = false
    setError(null)
    void (async () => {
      try {
        const loaded = await api.getSettings()
        if (cancelled) return
        setSettings(loaded)
        setValue(String(loaded.offlineAlertAfterDays))
      } catch (cause) {
        if (cancelled) return
        if (isAuthError(cause)) {
          navigate(href.signin, { replace: true })
          return
        }
        setError(cause instanceof Error ? cause.message : 'The settings could not be loaded.')
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [navigate])

  const save = (event: FormEvent): void => {
    event.preventDefault()
    if (saving) return
    setSaved(false)
    setError(null)
    const days = Number(value)
    if (!Number.isInteger(days) || days < MIN_DAYS || days > MAX_DAYS) {
      setError(`Enter a whole number of days between ${MIN_DAYS} and ${MAX_DAYS}.`)
      return
    }
    setSaving(true)
    void (async () => {
      try {
        const stored = await api.putSettings({ offlineAlertAfterDays: days })
        setSettings(stored)
        setValue(String(stored.offlineAlertAfterDays))
        setSaved(true)
      } catch (cause) {
        if (isAuthError(cause)) {
          navigate(href.signin, { replace: true })
          return
        }
        setError(cause instanceof Error ? cause.message : 'The setting could not be saved.')
      } finally {
        setSaving(false)
      }
    })()
  }

  return (
    <main className="page">
      <h1>Settings</h1>
      {loading && <p className="muted">Loading settings…</p>}
      {!loading && (
        <form onSubmit={save} className="stack">
          <label>
            Alert me when my computer has been offline for this many days
            <input
              type="number"
              required
              min={MIN_DAYS}
              max={MAX_DAYS}
              step={1}
              value={value}
              onChange={(e) => {
                setValue(e.target.value)
                setSaved(false)
              }}
            />
          </label>
          <p className="muted">
            {settings !== null && settings.offlineAlertAfterDays !== Number(value)
              ? `Currently saving replaces ${settings.offlineAlertAfterDays}. `
              : ''}
            Between {MIN_DAYS} and {MAX_DAYS} days. You get ONE email per offline period — after your computer
            contacts the backend again, a later offline stretch can email once more.
          </p>
          {saved && (
            <p className="notice notice--ok" role="status">
              Saved: you will be alerted after {settings?.offlineAlertAfterDays} day
              {settings?.offlineAlertAfterDays === 1 ? '' : 's'} of silence.
            </p>
          )}
          {error !== null && (
            <p className="notice notice--error" role="status">
              {error}
            </p>
          )}
          <button type="submit" className="button" disabled={saving}>
            {saving ? 'Saving…' : 'Save setting'}
          </button>
        </form>
      )}
    </main>
  )
}
