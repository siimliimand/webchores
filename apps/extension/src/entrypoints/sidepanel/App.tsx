/**
 * Side panel app (tasks 4.3, 4.4, 4.12). Owns the two screens — the status
 * view (poll `get-status` every 2 s; waking the service worker is fine) and
 * the approval screen (opened from a version's Approve button or straight
 * after a successful file import) — plus the dev-flag-gated import control.
 *
 * I/O lives in api.ts, pure view mapping in view-model.ts and the approval
 * state machine in approval-logic.ts; this file only holds state and wires
 * callbacks. Everything the user must read renders inline; no alert().
 */

import { useCallback, useEffect, useState } from 'react'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { loadWorkflowRecord, type DevFlags } from '../../lib/stores'
import type { DeliveryStatus, OperationResult, StatusSnapshot } from '../../lib/protocol'
import * as api from './api'
import { isImportEnabled, toWorkflowRows } from './view-model'
import { ApprovalScreen } from './components/ApprovalScreen'
import { AccountSection } from './components/AccountSection'
import { AwaySummarySection } from './components/AwaySummarySection'
import { BadgeStrip } from './components/BadgeStrip'
import { ImportControl } from './components/ImportControl'
import { KillSwitchBanner } from './components/KillSwitchBanner'
import { SignInRequestsSection } from './components/SignInRequestsSection'
import { StatusSections } from './components/StatusSections'
import { WorkflowList } from './components/WorkflowList'

type Screen = { kind: 'status' } | { kind: 'approval'; workflowId: string; version: number; doc: WorkflowDocument }

interface Notice {
  kind: 'info' | 'error'
  text: string
}

const POLL_INTERVAL_MS = 2_000

export function App() {
  const [snapshot, setSnapshot] = useState<StatusSnapshot | null>(null)
  const [connected, setConnected] = useState(false)
  const [devFlags, setDevFlags] = useState<DevFlags | null>(null)
  const [deliveryStatus, setDeliveryStatus] = useState<DeliveryStatus | null>(null)
  const [screen, setScreen] = useState<Screen>({ kind: 'status' })
  const [notice, setNotice] = useState<Notice | null>(null)
  // One shared clock for every relative label of a render pass.
  const [now, setNow] = useState(() => new Date())

  const refresh = useCallback(async (): Promise<void> => {
    const [next, flags, delivery] = await Promise.all([api.getStatus(), api.readDevFlags(), api.getDeliveryStatus()])
    setSnapshot(next)
    setDevFlags(flags)
    setDeliveryStatus(delivery)
    setNow(new Date())
  }, [])

  // Status poll: every 2 s while the panel is open. Messages wake the
  // service worker; that is fine (task 4.12). The ping rides along so the
  // header can tell "worker asleep" from "status handler not implemented yet".
  useEffect(() => {
    let cancelled = false
    const tick = async (): Promise<void> => {
      const [alive, next, flags, delivery] = await Promise.all([api.ping(), api.getStatus(), api.readDevFlags(), api.getDeliveryStatus()])
      if (cancelled) return
      setConnected(alive)
      setSnapshot(next)
      setDevFlags(flags)
      setDeliveryStatus(delivery)
      setNow(new Date())
    }
    void tick()
    const timer = setInterval(() => {
      void tick()
    }, POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [])

  /* ---------------------------------------------------------------- */
  /* Actions                                                          */
  /* ---------------------------------------------------------------- */

  const handleRunNow = useCallback(
    async (workflowId: string): Promise<void> => {
      const reply = await api.runOnDemand(workflowId)
      if (reply === null) setNotice({ kind: 'error', text: 'The background did not answer — the run was not queued.' })
      else if (reply.ok) setNotice({ kind: 'info', text: 'Run queued.' })
      else setNotice({ kind: 'error', text: reply.error ?? 'The run could not be queued.' })
      void refresh()
    },
    [refresh],
  )

  const handleEngageHold = useCallback(async (): Promise<void> => {
    const reply = await api.engageKillSwitch()
    if (reply === null || !reply.ok) setNotice({ kind: 'error', text: reply?.error ?? 'Could not engage the hold.' })
    else setNotice({ kind: 'info', text: 'Runs are on hold.' })
    void refresh()
  }, [refresh])

  const handleRelease = useCallback(async (): Promise<void> => {
    const reply = await api.releaseKillSwitch()
    if (reply === null || !reply.ok) setNotice({ kind: 'error', text: reply?.error ?? 'Could not release the hold.' })
    else setNotice({ kind: 'info', text: 'Hold released — runs may start again.' })
    void refresh()
  }, [refresh])

  // Bring-forward (task 6.3, design.md decision 10): the sign-in requests
  // section shows per-row feedback itself; App only owns the send + refresh.
  const handleBringForward = useCallback(
    async (site?: string): Promise<OperationResult | null> => {
      const reply = await api.bringWindowForward(site)
      void refresh()
      return reply
    },
    [refresh],
  )

  // From a version's Approve button: load the stored document (the status
  // snapshot does not carry docs) and open the approval screen.
  const handleApproveFromList = useCallback(async (workflowId: string, version: number): Promise<void> => {
    try {
      const record = await loadWorkflowRecord(workflowId)
      const doc = record?.versions[version]?.doc
      if (doc === undefined) {
        setNotice({ kind: 'error', text: `Could not load workflow ${workflowId} version ${version} from storage.` })
        return
      }
      setNotice(null)
      setScreen({ kind: 'approval', workflowId, version, doc })
    } catch {
      setNotice({ kind: 'error', text: 'Could not read the workflow from storage.' })
    }
  }, [])

  // Straight from a successful import: the parsed doc is already in hand.
  const handleImported = useCallback((workflowId: string, version: number, doc: WorkflowDocument): void => {
    setNotice({ kind: 'info', text: `Imported “${doc.name}” version ${version} — review and approve it below.` })
    setScreen({ kind: 'approval', workflowId, version, doc })
  }, [])

  const backToStatus = useCallback((): void => {
    setScreen({ kind: 'status' })
    void refresh()
  }, [refresh])

  /* ---------------------------------------------------------------- */
  /* Render                                                           */
  /* ---------------------------------------------------------------- */

  if (screen.kind === 'approval') {
    return (
      <main className="panel">
        <ApprovalScreen
          workflowId={screen.workflowId}
          version={screen.version}
          doc={screen.doc}
          onDone={backToStatus}
        />
      </main>
    )
  }

  return (
    <main className="panel">
      <header className="app-header">
        <h1>Browser Workflow Automation</h1>
        {snapshot !== null && <BadgeStrip snapshot={snapshot} />}
      </header>

      <p className={`connection ${connected ? 'connection--ok' : 'connection--down'}`}>
        {connected
          ? snapshot === null
            ? 'Connected — status arrives once the background implements it.'
            : 'Connected to background.'
          : 'Background connecting…'}
      </p>

      {notice !== null && (
        <p className={`notice notice--${notice.kind === 'error' ? 'error' : 'ok'}`} role="status">
          {notice.text}
        </p>
      )}

      {snapshot !== null && (
        <>
          {snapshot.held && <KillSwitchBanner onRelease={() => void handleRelease()} />}

          {/* Open sign-in requests first — they are the one thing the user
              must act on (spec: sign-in requests are unmistakable). */}
          <SignInRequestsSection
            snapshot={snapshot}
            now={now}
            onBringForward={(site) => handleBringForward(site)}
          />

          {/* The away summary (task 2.3): what the catch-up did while the
              computer was off — above the workflows, below the must-act
              section, present unpaired too. */}
          <AwaySummarySection snapshot={snapshot} now={now} onSeen={() => void refresh()} />

          <section className="section" aria-label="Workflows">
            <h2 className="section-title">Workflows</h2>
            <WorkflowList
              rows={toWorkflowRows(snapshot, now)}
              onRunNow={(workflowId) => void handleRunNow(workflowId)}
              onApprove={(workflowId, version) => void handleApproveFromList(workflowId, version)}
            />
          </section>

          <StatusSections snapshot={snapshot} now={now} onEngageHold={() => void handleEngageHold()} />
        </>
      )}

      {/* Account / pairing (task 8.3): reads its own polled delivery status,
          independent of the workflow snapshot. */}
      <AccountSection
        status={deliveryStatus}
        now={now}
        onPair={(code) => api.pairDevice(code)}
        onSync={() => api.syncNow()}
        onRestore={() => api.restoreFromBackup()}
      />

      {/* Import control gates itself on the dev flag (read straight from
          storage), independent of get-status — the flag read works even while
          the status handler is not implemented yet. */}
      <ImportControl enabled={isImportEnabled(devFlags)} onImported={handleImported} />
    </main>
  )
}
