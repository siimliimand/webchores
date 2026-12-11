/**
 * Record section (task 2.1 of add-recorder, panel part): the always-visible
 * recorder controls, ABOVE the workflow list. Two states:
 *
 * - idle: origin hostname + workflow name inputs and the Record button.
 *   THE RECORD CLICK (same user-gesture rule as the approval screen,
 *   design.md decision 8): the hostname is validated with PURE sync logic,
 *   then `browser.permissions.request` is the FIRST async-capable call —
 *   zero awaits before it — then, only once granted, `recorder-start` goes
 *   out. Origins are per-scheme pairs (`http://*.host/*` +
 *   `https://*.host/*`), the convention lib/approval.ts records.
 * - live (snapshot.recorderSession non-null): name, origin, step count and
 *   the status — "Recording…" or, when capture is suspended on a sign-in
 *   page (design decision 10), the dictated paused wording — with Stop and
 *   Cancel. A successful Stop leaves a notice with a link to the finished
 *   recording.
 *
 * Everything the user must read renders inline; no alert().
 */

import { useEffect, useState } from 'react'
import { browser } from '#imports'
import { autoGrantOrRequest } from '../../../lib/e2eGrant'
import { loadRestrictedSites, restrictedSiteFor, type RestrictedSite, type RestrictedSitesList } from '../../../lib/restrictedSites'
import { resolveWebTermsUrl } from '../../../lib/config'
import type { StatusSnapshot } from '../../../lib/protocol'
import { toRecorderSessionView } from '../view-model'

import * as api from '../api'
import { recordOriginPair, validateRecordForm } from '../../../recorder/review'

export interface RecordSectionProps {
  /** The polled status snapshot (null before the first answer — idle form then). */
  snapshot: StatusSnapshot | null
  /**
   * add-guided-builder (task 4.3, teaching-loop spec): the STAND-ALONE
   * record form (the record-first CTA) leaves the primary UI — the guided
   * session is the new-workflow default. The form (and with it the whole
   * idle section) renders only behind the recorderInspect dev flag (the
   * existing secondary/dev affordance; the code stays until group 7). A
   * LIVE session keeps its Stop/Cancel card whatever the flag says.
   */
  recordFormEnabled?: boolean
  /** Open the finished recording's review screen (App owns the screens). */
  onOpenRecording: (workflowId: string) => void
  /** Called after start/stop/cancel so the App refreshes its poll. */
  onChanged: () => void
}

interface InlineMessage {
  kind: 'info' | 'error'
  text: string
}

/** A pending restricted-site warning: what the user must confirm first. */
interface RestrictedWarning {
  site: RestrictedSite
  host: string
  name: string
}

const EMPTY_SITES: RestrictedSitesList = { updatedAt: null, sites: [] }

export function RecordSection({ snapshot, recordFormEnabled = true, onOpenRecording, onChanged }: RecordSectionProps) {
  const session = toRecorderSessionView(snapshot)
  const [host, setHost] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<InlineMessage | null>(null)
  // workflowId of the recording a successful stop produced (for the link).
  const [stoppedWorkflowId, setStoppedWorkflowId] = useState<string | null>(null)
  // The bundled restricted-site list (harden-for-public-launch task 2.2):
  // fetched ONCE at mount so the record click stays synchronous over cached
  // state — the permission request must remain the click's first
  // async-capable call (the user-gesture rule in the header comment).
  const [restrictedSites, setRestrictedSites] = useState<RestrictedSitesList>(EMPTY_SITES)
  // The warning awaiting Proceed/Cancel — set INSTEAD of requesting
  // permission; Proceed's click is a fresh gesture that requests.
  const [restrictedWarning, setRestrictedWarning] = useState<RestrictedWarning | null>(null)

  useEffect(() => {
    let cancelled = false
    void loadRestrictedSites(
      async (url) => {
        const reply = await fetch(url)
        if (!reply.ok) throw new Error(`HTTP ${reply.status}`)
        return reply.text()
      },
      api.restrictedSitesUrl(),
    ).then((list) => {
      if (!cancelled) setRestrictedSites(list)
    })
    return () => {
      cancelled = true
    }
  }, [])

  /* ---------------------------------------------------------------- */
  /* The record click (user gesture — see the header comment)          */
  /* ---------------------------------------------------------------- */

  const onRecord = (): void => {
    setMessage(null)
    // PURE, synchronous validation — runs BEFORE anything async so the
    // permission request below stays inside the user gesture.
    const form = validateRecordForm(host, name)
    if (!form.ok) {
      setMessage({ kind: 'error', text: form.error })
      return
    }
    // Restricted-site warning (task 2.2): also PURE and synchronous, from
    // the list cached at mount. When the site is listed, THIS click asks
    // Proceed/Cancel instead of permission — a warning the user never sees
    // because the request raced it would be worthless. Proceed's click is
    // the fresh gesture that runs the request below.
    const site = restrictedSiteFor(form.host, restrictedSites)
    if (site !== null) {
      setRestrictedWarning({ site, host: form.host, name: form.name })
      return
    }
    requestAndStart(form.host, form.name)
  }

  const requestAndStart = (origin: string, workflowName: string): void => {
    const requestPromise =
      typeof browser.permissions?.request === 'function'
        ? // E2E auto-grant seam (lib/e2eGrant.ts), same as the approve click.
          autoGrantOrRequest(
            { origins: recordOriginPair(origin), permissions: [] },
            (request) => browser.permissions.request(request as Parameters<typeof browser.permissions.request>[0]),
          )
        : Promise.resolve(true)
    void requestPromise.then(
      (granted) => {
        if (granted !== true) {
          setMessage({ kind: 'error', text: `Chrome did not grant access to ${origin} — recording was not started.` })
          return
        }
        void startAfterGrant(origin, workflowName)
      },
      (error: unknown) => {
        console.warn('[bwa/panel] recorder permission request failed', error)
        setMessage({ kind: 'error', text: 'The permission prompt failed — recording was not started.' })
      },
    )
  }

  /** Only reached AFTER the grant resolved — messaging from here is safe. */
  const startAfterGrant = async (origin: string, workflowName: string): Promise<void> => {
    setBusy(true)
    try {
      const reply = await api.startRecording({ name: workflowName, origin })
      if (reply === null) {
        setMessage({ kind: 'error', text: 'The background did not answer — recording was not started.' })
        return
      }
      if (!reply.ok) {
        setMessage({
          kind: 'error',
          text: reply.error ?? `Recording could not start on ${origin}.`,
        })
        return
      }
      setHost('')
      setName('')
      setStoppedWorkflowId(null)
      setMessage({ kind: 'info', text: `Recording “${workflowName}” — do the actions in the tab; stop when done.` })
      onChanged()
    } finally {
      setBusy(false)
    }
  }

  const onStop = async (): Promise<void> => {
    setBusy(true)
    try {
      const reply = await api.stopRecording()
      if (reply === null) {
        setMessage({ kind: 'error', text: 'The background did not answer the stop — check the status in a moment.' })
        return
      }
      if (!reply.ok) {
        setMessage({ kind: 'error', text: reply.error ?? 'The recording could not be stopped.' })
        return
      }
      const workflowId = reply.workflowId ?? session?.workflowId ?? null
      setStoppedWorkflowId(workflowId)
      setMessage({ kind: 'info', text: 'Recording saved.' })
      onChanged()
    } finally {
      setBusy(false)
    }
  }

  const onCancel = async (): Promise<void> => {
    setBusy(true)
    try {
      const reply = await api.cancelRecording()
      if (reply === null || !reply.ok) {
        setMessage({ kind: 'error', text: reply?.error ?? 'The recording could not be cancelled.' })
        return
      }
      setMessage({ kind: 'info', text: 'Recording cancelled — nothing was kept.' })
      onChanged()
    } finally {
      setBusy(false)
    }
  }

  // add-guided-builder (task 4.3): the stand-alone form is dev-flag-only —
  // an idle session with the flag off renders NOTHING (no record-first CTA
  // in the primary UI). A LIVE session always renders (Stop/Cancel).
  if (session === null && !recordFormEnabled) return null

  return (
    <section className="section" aria-label="Recorder">
      <h2 className="section-title">Record a workflow</h2>

      {/* Restricted-site warning (harden-for-public-launch task 2.2): shown
          INSTEAD of the permission request; Proceed is a fresh gesture.
          Names the restriction, its public source, and links our terms. The
          user may proceed — the terms of service make the customer
          responsible for each site's rules. */}
      {restrictedWarning !== null && session === null && (
        <div className="card" data-restricted-warning={restrictedWarning.site.domain} role="alert">
          <p className="notice notice--warn">
            <strong>{restrictedWarning.site.domain}</strong> is on this extension's list of sites whose terms
            restrict automated access — recording or running a workflow here may break that site's rules.
            {restrictedWarning.site.note !== undefined && <> {restrictedWarning.site.note}</>}
          </p>
          <p className="muted">
            Source:{' '}
            <a href={restrictedWarning.site.source} target="_blank" rel="noreferrer">
              {restrictedWarning.site.source}
            </a>
            {' · '}
            <a href={resolveWebTermsUrl(undefined) ?? undefined} target="_blank" rel="noreferrer">
              Read our terms of service
            </a>
          </p>
          <div className="row-actions">
            <button
              type="button"
              className="btn btn--primary btn--small"
              onClick={() => {
                const warning = restrictedWarning
                setRestrictedWarning(null)
                if (warning === null) return
                requestAndStart(warning.host, warning.name)
              }}
            >
              Record anyway
            </button>
            <button type="button" className="btn btn--small btn--hold" onClick={() => setRestrictedWarning(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {session !== null ? (
        <div className="card recorder-live" data-recorder-status={session.suspended ? 'suspended-sign-in' : 'recording'}>
          <strong>{session.name}</strong>
          <span className="muted"> · {session.origin} · {session.stepCount} {session.stepCount === 1 ? 'step' : 'steps'}</span>
          <p className={session.suspended ? 'recorder-status recorder-status--paused' : 'recorder-status'}>
            {session.statusLabel}
          </p>
          {session.suspended && <p className="muted">Sign in on the tab — capture resumes when you are back on the site. Nothing from the sign-in pages is stored.</p>}
          <div className="row-actions">
            <button type="button" className="btn btn--primary btn--small" onClick={() => void onStop()} disabled={busy}>
              Stop
            </button>
            <button type="button" className="btn btn--small btn--hold" onClick={() => void onCancel()} disabled={busy}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="record-form">
          <input
            type="text"
            className="field-input"
            placeholder="Site, e.g. portal.supplier.example"
            aria-label="Site to record on"
            value={host}
            onChange={(event) => setHost(event.target.value)}
          />
          <input
            type="text"
            className="field-input"
            placeholder="Workflow name, e.g. Monthly statement"
            aria-label="Workflow name"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <button type="button" className="btn btn--primary btn--small" onClick={onRecord} disabled={busy}>
            Record
          </button>
          <p className="muted">Chrome will ask for access to the site; recording starts after you allow it.</p>
        </div>
      )}

      {stoppedWorkflowId !== null && session === null && (
        <p className="notice notice--ok" role="status">
          Recording saved — it is listed under Recordings.{' '}
          <button type="button" className="btn btn--link" onClick={() => onOpenRecording(stoppedWorkflowId)}>
            Open it now
          </button>
        </p>
      )}

      {message !== null && (
        <p className={`notice notice--${message.kind === 'error' ? 'error' : 'ok'}`} role="status">
          {message.text}
        </p>
      )}
    </section>
  )
}
