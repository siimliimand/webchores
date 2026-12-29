/**
 * Side panel app (tasks 4.3, 4.4, 4.12). Owns the poll (`get-status` every
 * 2 s; waking the service worker is fine) and what is on screen:
 *
 * - PAGES (decision 035, page-logic.ts): three tabs — Workflows (what waits
 *   for the user, then a card per workflow), Activity (the runs) and
 *   Settings (account, files, recordings, guide) — and one page per
 *   workflow. The tabs stay visible on all of them.
 * - SCREENS: one task at a time, without the tabs — the approval screen,
 *   the builder, the readiness check and so on. Leaving a screen returns to
 *   the page it was opened from.
 *
 * ADD-RECORDER: the status view gains the recorder section (task 2.1) above
 * the recordings list (task 4.5), and three further screens opened from
 * recording rows: the recording review (tasks 2.6–3.3), the dev-flag-gated
 * inspect view (task 4.4) and the replay report (task 4.1). The dev-flag
 * also gates the delete-with-recording workflow action (task 4.5).
 *
 * ADD-VERSION-HISTORY-AND-DIFF: the approval screen gains the diff baseline
 * (task 2.2 — the last version approved on this device) and a History
 * action on each workflow row opens the version history view (task 2.3),
 * whose restore routing lands here: approved versions restore through
 * `restore-version`, unapproved ones open their approval screen.
 *
 * ADD-READINESS-CHECK (tasks 4.1–4.3): the workflow rows gain a Readiness
 * action opening the readiness view (the seven-item checklist with its fix
 * actions), and every path that opens the approval screen computes the
 * readiness gate first (design decision 6) — a recording/ai origin that is
 * not ready gets the approval screen WITHOUT its schedule click, plus the
 * report and the way into the readiness view.
 *
 * ADD-ONBOARDING (tasks 2.1/2.4): the guide is a screen of its own —
 * auto-shown while `onboardingSeenAt` is absent (spec "Fresh install"),
 * reopened from the header's Help control (always from the first card,
 * spec "Skipped and reopened"), and focused on the "what version 1 can
 * do" card when a write-refusal link opened it (task 2.4: ImportControl,
 * RecordingReview, RecordingsSection and DraftingView receive the
 * callback). The onboarding state rides the same storage-driver seam as
 * the stores (onboarding/state.ts); the guide itself makes no network
 * call (OnboardingView's structural guarantee).
 *
 * I/O lives in api.ts, pure view mapping in view-model.ts and the approval
 * state machine in approval-logic.ts; this file only holds state and wires
 * callbacks. Everything the user must read renders inline; no alert().
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import {
  deleteWorkflowRecord,
  loadRunHistory,
  loadSucceededKeys,
  loadWorkflowRecord,
  type DevFlags,
  type WorkflowRecord,
} from '../../lib/stores'
import type { DeliveryStatus, OperationResult, StatusSnapshot } from '../../lib/protocol'
import type { EffectByStep } from '../../recorder/review'
import * as api from './api'
import { approvalBaselineFor, isRecorderInspectEnabled, pickRatingRequestRow, toDeviceNoticeRows, toExportWorkflowRows, toPendingQuestions, toWorkflowRows, type AutonomyHistoryData } from './view-model'
import { accountNeedsLook, homeQuestions, needsYouCount, tabOf, toRecentResults, type Page } from './page-logic'
import { settingsMessageFor } from './settings-logic'
import type { PlanPanelState } from './plan-logic'
import { approvalGateFor, type ApprovalGate } from './readiness-logic'
import { storedInputValues } from '../../host/memoryStore'
import { prefillValues, rerunPromptFor } from './onDemand'
import { loadOnboardingSeen } from '../../onboarding/state'
import { ApprovalScreen } from './components/ApprovalScreen'
import { AccountSection } from './components/AccountSection'
import { AwaySummarySection } from './components/AwaySummarySection'
import { BadgeStrip } from './components/BadgeStrip'
import { BuilderView } from './components/BuilderView'
import { DeviceNoticesSection } from './components/DeviceNoticesSection'
import { DraftingView } from './components/DraftingView'
import { EditView } from './components/EditView'
import { ExportControl } from './components/ExportControl'
import { HelpMenu } from './components/HelpMenu'
import { Icon } from './components/Icon'
import { ImportControl } from './components/ImportControl'
import { InspectView } from './components/InspectView'
import { KillSwitchBanner } from './components/KillSwitchBanner'
import { OnDemandRunForm } from './components/OnDemandRunForm'
import { OnboardingGuide } from './components/OnboardingGuide'
import { PageHead } from './components/PageHead'
import { PanelNav } from './components/PanelNav'
import { RatingSheet, type RatingVerdict } from './components/RatingSheet'
import { ReadinessView } from './components/ReadinessView'
import { RecordSection } from './components/RecordSection'
import { RecordingsSection } from './components/RecordingsSection'
import { RecordingReview } from './components/RecordingReview'
import { RepairView } from './components/RepairView'
import { ReplayReport } from './components/ReplayReport'
import { SettingsPage } from './components/SettingsPage'
import { SignInRequestsSection } from './components/SignInRequestsSection'
import { QuestionList, StatusSections } from './components/StatusSections'
import { VersionHistory } from './components/VersionHistory'
import { WorkflowDetails } from './components/WorkflowDetails'
import { WorkflowList } from './components/WorkflowList'
import type { RunControls } from './components/WorkflowRunArea'
import { effectByStepFromRecording } from '../../recorder/review'
import { loadRecording } from '../../recorder/store'

/**
 * Store-thin build flag (add-store-thin-build task 1.5; see wxt.config.ts).
 * The DEFAULT build compiles it to `false` — every `STORE_THIN ? null : <…/>`
 * gate below folds to the component and the recorder UI renders exactly as
 * before. The STORE_THIN=1 build compiles it to `true`: the four recorder
 * components fold to `null`, their imports (and the recorder-only modules
 * they pull in — recorder/plainLanguage and friends) are tree-shaken out of
 * the side-panel bundle, and the panel simply shows no recorder UI. The
 * recorder screens can never be entered in that build: their only entry
 * points are the gated components' callbacks.
 */
declare const STORE_THIN: boolean

type Screen =
  // The current page (the `page` state), with the tabs.
  | { kind: 'page' }
  | {
      kind: 'approval'
      workflowId: string
      version: number
      doc: WorkflowDocument
      /** ADD-RECORDER (task 3.2): effect annotations when opened from the draft-created flow; absent otherwise. */
      effectByStep?: EffectByStep
      /**
       * add-version-history-and-diff (task 2.2): the approval diff's
       * baseline — the last version approved ON THIS DEVICE (design
       * decision 5). Absent when there is nothing to compare against (no
       * prior approval here, or the baseline IS this version): the screen
       * then shows the full view without a diff section.
       */
      baseline?: { version: number; doc: WorkflowDocument }
      /**
       * add-readiness-check (task 4.2): present ONLY when the schedule
       * click must be withheld (a recording/ai origin whose readiness is
       * not ready — design decision 6). Absent = the screen behaves exactly
       * as before (import/sample origins, or a gated origin that IS ready).
       */
      gate?: ApprovalGate
    }
  // add-version-history-and-diff (task 2.3): opened from a workflow row's
  // History action; the record travels with the screen (it was read from
  // storage when the screen opened — the snapshot carries no docs).
  // add-ratings-and-autonomy (task 6.1): the autonomy/ratings record rides
  // along (loaded when the screen opened); `null` = the background did not
  // answer, absent = not loaded.
  | { kind: 'history'; workflowId: string; record: WorkflowRecord; autonomyHistory?: AutonomyHistoryData | null }
  // add-readiness-check (task 4.1): opened from a workflow row's Readiness
  // action (and from the approval screen's gate); the view loads the record
  // itself and re-reads it on a short poll so stored evidence appears.
  | { kind: 'readiness'; workflowId: string }
  // add-recorder screens (opened from a recording row):
  | { kind: 'recording-review'; workflowId: string }
  // add-own-ai-drafting (panel half): opened from the recording review's
  // "Draft with AI" action; the view hands a valid draft back through
  // onDraftValid → the approval screen, like the recorder draft flow.
  | { kind: 'drafting'; workflowId: string }
  // add-repair-flow (task 3.5): opened from a page-changed wait's Repair
  // action in StatusSections; the view targets one waiting run (the repair
  // session is keyed by its runId) and hands a proposal back through
  // onDraftValid → the approval screen (the version is already stored).
  | { kind: 'repair'; workflowId: string; runId: string }
  | { kind: 'inspect'; workflowId: string }
  | { kind: 'replay-report'; workflowId: string; runId: string }
  // add-guided-builder (tasks 4.1/4.2): the guided session screen (the
  // DEFAULT new-workflow path) and the edit view on an approved workflow.
  | { kind: 'builder' }
  | { kind: 'edit'; workflowId: string }
  // add-onboarding (tasks 2.1/2.4): the first-run guide as a screen —
  // auto-shown while `onboardingSeenAt` is absent (spec "Fresh install"),
  // reopened from Help (focusCard absent → first card, spec "Skipped and
  // reopened"), and focused on the "what version 1 can do" card when a
  // write-refusal link opened it (focusCard set, task 2.4).
  | { kind: 'onboarding'; focusCard?: 'whatVersion1CanDo'; firstRun?: true }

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
  const [screen, setScreen] = useState<Screen>({ kind: 'page' })
  const [page, setPage] = useState<Page>({ kind: 'home' })
  const [notice, setNotice] = useState<Notice | null>(null)
  // Bumped on every refresh so the recordings list refetches after recorder
  // mutations (a fresh stop, a created draft, a delete).
  const [recordingsReloadKey, setRecordingsReloadKey] = useState(0)
  // One shared clock for every relative label of a render pass.
  const [now, setNow] = useState(() => new Date())
  // Task 3.4: the open on-demand input form (null = closed).
  // The start under way (the background answers only after the first step)
  // and the refusal, both shown on the workflow's row.
  const [runStarting, setRunStarting] = useState<string | null>(null)
  const [runNotice, setRunNotice] = useState<{ workflowId: string; text: string } | null>(null)
  const [runForm, setRunForm] = useState<{ workflowId: string; doc: WorkflowDocument; prefill: Record<string, string>; succeededKeys: ReadonlySet<string>; history: Awaited<ReturnType<typeof loadRunHistory>> } | null>(null)
  // add-ratings-and-autonomy (task 3.1): run ids the user dismissed ("Not
  // now") this panel session — the snapshot would otherwise re-ask every
  // poll. Rated runs clear from the snapshot itself; dismissed ones only
  // clear when the panel reopens.
  const [dismissedRatingRuns, setDismissedRatingRuns] = useState<ReadonlySet<string>>(() => new Set())
  // add-billing (task 4.1): the cached plan + entitlements + Billing link,
  // re-read on every poll (the heartbeat refreshes the cache in the
  // service worker). Null until the first read — every plan surface then
  // renders nothing (never a wrong plan).
  const [planState, setPlanState] = useState<PlanPanelState | null>(null)

  const refresh = useCallback(async (): Promise<void> => {
    const [next, flags, delivery, plan] = await Promise.all([api.getStatus(), api.readDevFlags(), api.getDeliveryStatus(), api.readPlan()])
    setSnapshot(next)
    setDevFlags(flags)
    setDeliveryStatus(delivery)
    setPlanState(plan)
    setRecordingsReloadKey((key) => key + 1)
    setNow(new Date())
  }, [])

  // Status poll: every 2 s while the panel is open. Messages wake the
  // service worker; that is fine (task 4.12). The ping rides along so the
  // header can tell "worker asleep" from "status handler not implemented yet".
  useEffect(() => {
    let cancelled = false
    const tick = async (): Promise<void> => {
      const [alive, next, flags, delivery, plan] = await Promise.all([api.ping(), api.getStatus(), api.readDevFlags(), api.getDeliveryStatus(), api.readPlan()])
      if (cancelled) return
      setConnected(alive)
      setSnapshot(next)
      setDevFlags(flags)
      setDeliveryStatus(delivery)
      setPlanState(plan)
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

  // add-onboarding (task 2.1, spec "Fresh install"): the guide shows while
  // `onboardingSeenAt` is absent — neither finish nor skip has stored the
  // marker yet. A dedicated effect so the status poll above is never
  // blocked by the storage read, and a functional setState so a screen the
  // user (or an import) already opened is never clobbered.
  useEffect(() => {
    let cancelled = false
    void loadOnboardingSeen().then((seen) => {
      if (!cancelled && seen === undefined) setScreen((current) => (current.kind === 'page' ? { kind: 'onboarding', firstRun: true } : current))
    })
    return () => {
      cancelled = true
    }
  }, [])

  /* ---------------------------------------------------------------- */
  /* Actions                                                          */
  /* ---------------------------------------------------------------- */

  // Task 3.4 (design decision 5): "Run now" opens the on-demand input form
  // (prefilled with the next occurrence's values) when there is something to
  // fill in or confirm. The form opens where the button is.
  // A refused start is said on the workflow's own row; an accepted one shows
  // there through the status snapshot (queued → running → last run).
  const startRun = useCallback(
    async (workflowId: string, inputs: Record<string, string>, rerun: boolean): Promise<void> => {
      setRunStarting(workflowId)
      const reply = await api.runOnDemand(workflowId, { inputs, ...(rerun ? { rerun: true } : {}) })
      if (reply === null) setRunNotice({ workflowId, text: 'The background did not answer — the run was not started. Try again.' })
      else if (!reply.ok) setRunNotice({ workflowId, text: reply.error ?? 'The run could not be started.' })
      await refresh()
      setRunStarting(null)
    },
    [refresh],
  )

  const handleRunNow = useCallback(async (workflowId: string): Promise<void> => {
    try {
      const record = await loadWorkflowRecord(workflowId)
      const doc = record?.activeVersion !== undefined ? record.versions[record.activeVersion]?.doc : undefined
      if (doc === undefined) {
        setNotice({ kind: 'error', text: 'Approve a version first — there is nothing to run yet.' })
        return
      }
      const [keys, history] = await Promise.all([loadSucceededKeys(), loadRunHistory()])
      const prefill = prefillValues(doc, new Date(), await storedInputValues(workflowId, doc.inputs))
      const succeededKeys = new Set(keys)
      setNotice(null)
      setRunNotice(null)
      // Nothing to fill in and nothing to confirm: the click runs it.
      if (Object.keys(doc.inputs).length === 0 && rerunPromptFor(doc, prefill, succeededKeys, history) === null) {
        await startRun(workflowId, {}, false)
        return
      }
      setRunForm({ workflowId, doc, prefill, succeededKeys, history })
    } catch {
      setNotice({ kind: 'error', text: 'Could not read the workflow from storage.' })
    }
  }, [startRun])

  const handleRunFormSubmit = useCallback(
    async (values: Record<string, string>, rerun: boolean): Promise<void> => {
      if (runForm === null) return
      const workflowId = runForm.workflowId
      setRunForm(null)
      await startRun(workflowId, values, rerun)
    },
    [runForm, startRun],
  )

  // Task 3.3: the paused schedule's Resume action — clears the pause and
  // sets `enabledAt` (occurrences start at enablement again).
  // add-guided-builder (task 4.3): the settings save path goes through
  // settings-logic's mapping (`settingsMessageFor`) — the pure seam whose
  // test pins that NO AI request can be produced here.
  const handleResumeSchedule = useCallback(
    async (workflowId: string): Promise<void> => {
      const reply = await api.dispatchSettingsMessage(settingsMessageFor({ kind: 'resume-schedule', workflowId }))
      if (reply === null || !reply.ok) setNotice({ kind: 'error', text: reply?.error ?? 'Could not resume the schedule.' })
      else setNotice({ kind: 'info', text: 'Schedule resumed — runs start at the next due time.' })
      void refresh()
    },
    [refresh],
  )

  // Task 6.1: the per-workflow success-notice toggle. add-billing (task
  // 4.2, the ALLOW decision): the toggle is NEVER refused on a free plan —
  // the preference persists exactly as before, and the plan prompt renders
  // in the row (WorkflowList) the moment the toggle is on. That is the less
  // surprising behaviour: the workflow keeps running, the run results keep
  // flowing to the account, and after an upgrade the notices start sending
  // with no further action. (Blocking the toggle would hide the whole
  // feature behind a paywall click and would also have to refuse
  // attach-output workflows, whose notices the user never toggled.) The
  // server enforces the same truth at send time — with the entitlement
  // missing, no notice is sent.
  const handleToggleSuccessNotices = useCallback(
    async (workflowId: string, enabled: boolean): Promise<void> => {
      // add-guided-builder (task 4.3): dispatched through the pure settings
      // mapping — a settings change never reaches an AI route.
      const reply = await api.dispatchSettingsMessage(settingsMessageFor({ kind: 'success-notices', workflowId, enabled }))
      if (reply === null || !reply.ok) setNotice({ kind: 'error', text: 'Could not change the success-notice setting.' })
      void refresh()
    },
    [refresh],
  )

  const handleSetSchedule = useCallback(
    async (workflowId: string, cron: string | null): Promise<string | null> => {
      const reply = await api.dispatchSettingsMessage(settingsMessageFor({ kind: 'run-time', workflowId, cron }))
      await refresh()
      if (reply === null) return 'The background did not answer — the schedule was not saved. Try again.'
      return reply.ok ? null : (reply.error ?? 'The schedule could not be saved.')
    },
    [refresh],
  )

  const handleDismissNotices = useCallback(async (): Promise<void> => {
    await api.dismissDeviceNotices()
    void refresh()
  }, [refresh])

  const handleEngageHold = useCallback(async (): Promise<void> => {
    const reply = await api.engageKillSwitch()
    if (reply === null || !reply.ok) setNotice({ kind: 'error', text: reply?.error ?? 'The runs could not be stopped.' })
    else setNotice(null)
    void refresh()
  }, [refresh])

  const handleRelease = useCallback(async (): Promise<void> => {
    const reply = await api.releaseKillSwitch()
    if (reply === null || !reply.ok) setNotice({ kind: 'error', text: reply?.error ?? 'The runs could not be resumed.' })
    else setNotice({ kind: 'info', text: 'Workflows can run again.' })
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

  // add-waiting-run-stop (task 2.1): the per-run Stop on waiting, queued,
  // held rows and each run inside a sign-in request. `ok: false` = the run
  // already ended or resumed — the honest inline text, not an error popup;
  // the refresh that follows removes the row (and the whole request when it
  // was the last run on the site).
  const handleStopRun = useCallback(
    async (runId: string): Promise<OperationResult | null> => {
      const reply = await api.stopRun(runId)
      void refresh()
      return reply
    },
    [refresh],
  )

  // add-ratings-and-autonomy (task 3.1): the rating sheet's send — the
  // verdict is stored (needs-fix/wrong also capture a test case and demote
  // one rung, background side), then the snapshot refresh clears the row's
  // ratingRequest. Resolves the inline error text for the sheet, or null
  // when stored.
  const handleRateRun = useCallback(
    async (workflowId: string, runId: string, verdict: RatingVerdict, note?: string): Promise<string | null> => {
      const reply = await api.rateRun(runId, workflowId, verdict, note)
      void refresh()
      if (reply === null) return 'The background did not answer — the rating was not saved.'
      if (!reply.ok) return reply.error ?? 'The rating could not be saved.'
      return null
    },
    [refresh],
  )

  // add-ratings-and-autonomy (task 3.1): the Flag action's send (last-run
  // line, current-run card and rating sheet). A flag demotes one rung and
  // (for the latest run) opens the rating request — the refresh shows it.
  const handleFlagRun = useCallback(
    async (workflowId: string, runId: string, reason?: string): Promise<string | null> => {
      const reply = await api.flagRun(runId, workflowId, reason)
      void refresh()
      if (reply === null) return 'The background did not answer — the flag was not saved.'
      if (!reply.ok) return reply.error ?? 'The flag could not be saved.'
      return null
    },
    [refresh],
  )

  // From a version's Approve button: load the stored document (the status
  // snapshot does not carry docs) and open the approval screen. Task 2.2
  // (design decision 5): the diff baseline is the last version approved on
  // this device — computed only when it exists and differs from the version
  // being approved; absent = the full view without a diff section.
  // add-readiness-check (task 4.2): the readiness gate travels with the
  // screen — present only for a gated origin whose report is not ready.
  const handleApproveFromList = useCallback(async (workflowId: string, version: number): Promise<void> => {
    try {
      const record = await loadWorkflowRecord(workflowId)
      const doc = record?.versions[version]?.doc
      if (record === undefined || doc === undefined) {
        setNotice({ kind: 'error', text: `Could not load workflow ${workflowId} version ${version} from storage.` })
        return
      }
      const baseline = approvalBaselineFor(record, version)
      const gate = approvalGateFor(record, version)
      setNotice(null)
      setScreen({
        kind: 'approval',
        workflowId,
        version,
        doc,
        ...(baseline !== undefined ? { baseline } : {}),
        ...(gate !== undefined ? { gate } : {}),
      })
    } catch {
      setNotice({ kind: 'error', text: 'Could not read the workflow from storage.' })
    }
  }, [])

  // Straight from a successful import: the parsed doc is already in hand,
  // and the import STORED the doc before the reply — so the record is read
  // here to compute the approval baseline (a re-import of an already-
  // approved lineage then still leads with what changed).
  const handleImported = useCallback(async (workflowId: string, version: number, doc: WorkflowDocument): Promise<void> => {
    let baseline: { version: number; doc: WorkflowDocument } | undefined
    let gate: ApprovalGate | undefined
    try {
      const record = await loadWorkflowRecord(workflowId)
      if (record !== undefined) {
        baseline = approvalBaselineFor(record, version)
        gate = approvalGateFor(record, version) // import origin → never blocks
      }
    } catch {
      baseline = undefined // no baseline beats blocking the approval screen
    }
    setNotice(null)
    setScreen({ kind: 'approval', workflowId, version, doc, ...(baseline !== undefined ? { baseline } : {}), ...(gate !== undefined ? { gate } : {}) })
  }, [])

  // ADD-RECORDER (task 3.2) — straight from the review screen's successful
  // Create draft: load the stored draft document (the background imported
  // it) and open the approval screen WITH the recording's effect map, so
  // the step list annotates the data-sent steps. The diff baseline follows
  // the same rule as the workflow-list path (task 2.2).
  const handleDraftCreated = useCallback(
    async (workflowId: string, version: number, effectByStep: EffectByStep): Promise<void> => {
      try {
        const record = await loadWorkflowRecord(workflowId)
        const doc = record?.versions[version]?.doc
        if (record === undefined || doc === undefined) {
          setNotice({ kind: 'error', text: `Could not load workflow ${workflowId} version ${version} from storage.` })
          return
        }
        const baseline = approvalBaselineFor(record, version)
        const gate = approvalGateFor(record, version)
        setNotice(null)
        setScreen({
          kind: 'approval',
          workflowId,
          version,
          doc,
          effectByStep,
          ...(baseline !== undefined ? { baseline } : {}),
          ...(gate !== undefined ? { gate } : {}),
        })
      } catch {
        setNotice({ kind: 'error', text: 'Could not read the workflow from storage.' })
      }
    },
    [],
  )

  // add-own-ai-drafting (panel half): the drafting view's draft_valid /
  // kept-draft hand-off — the same approval-screen routing as
  // handleDraftCreated above, minus the effect map (an AI draft is approved
  // from its document alone, like an import).
  const handleDraftingDraftValid = useCallback(async (workflowId: string, version: number): Promise<void> => {
    try {
      const record = await loadWorkflowRecord(workflowId)
      const doc = record?.versions[version]?.doc
      if (record === undefined || doc === undefined) {
        setNotice({ kind: 'error', text: `Could not load workflow ${workflowId} version ${version} from storage.` })
        return
      }
      const baseline = approvalBaselineFor(record, version)
      // add-readiness-check (task 4.2): an AI-drafted workflow has origin
      // 'ai' — the gate applies to it exactly like a recording draft.
      const gate = approvalGateFor(record, version)
      // A built workflow has a recording: the screen marks the steps that sent data while it was made.
      const recording = await loadRecording(workflowId).catch(() => undefined)
      setNotice(null)
      setScreen({ kind: 'approval', workflowId, version, doc, ...(recording !== undefined ? { effectByStep: effectByStepFromRecording(recording) } : {}), ...(baseline !== undefined ? { baseline } : {}), ...(gate !== undefined ? { gate } : {}) })
    } catch {
      setNotice({ kind: 'error', text: 'Could not read the workflow from storage.' })
    }
  }, [])

  // Task 2.3: a row's History action — read the whole record (versions,
  // approvals, change log, docs) from storage and open the history screen.
  // add-ratings-and-autonomy (task 6.1): the autonomy/ratings record
  // loads alongside — one device-local message; `null` when the background
  // did not answer (the section says so honestly, the rest of the view
  // works without it).
  const handleHistory = useCallback(async (workflowId: string): Promise<void> => {
    try {
      const [record, historyReply] = await Promise.all([loadWorkflowRecord(workflowId), api.getAutonomyHistory(workflowId)])
      if (record === undefined) {
        setNotice({ kind: 'error', text: `Could not load workflow ${workflowId} from storage.` })
        return
      }
      const autonomyHistory: AutonomyHistoryData | null =
        historyReply === null
          ? null
          : { events: historyReply.events, ratings: historyReply.ratings, cases: historyReply.cases, caseResults: historyReply.caseResults }
      setNotice(null)
      setScreen({ kind: 'history', workflowId, record, autonomyHistory })
    } catch {
      setNotice({ kind: 'error', text: 'Could not read the workflow from storage.' })
    }
  }, [])

  // Task 2.3: the history screen's per-version action. 'restore' → the
  // store makes the version current and logs it, and the background
  // re-schedules the workflow against the restored version when it is
  // scheduled (see restoreWorkflowVersion); 'needs-approval' → the version
  // was never approved on this device, so its approval screen opens instead
  // (spec: nothing is scheduled until it is approved) — with the same diff
  // baseline the list path computes.
  const handleRestore = useCallback(
    async (workflowId: string, version: number, plan: 'restore' | 'needs-approval'): Promise<void> => {
      if (plan === 'restore') {
        const reply = await api.restoreVersion(workflowId, version)
        if (reply === null) setNotice({ kind: 'error', text: 'The background did not answer the restore — try again in a moment.' })
        else if (!reply.ok) setNotice({ kind: 'error', text: reply.error ?? `Version ${version} could not be restored.` })
        else setNotice({ kind: 'info', text: `Version ${version} is current again.` })
        setScreen({ kind: 'page' })
        void refresh()
        return
      }
      try {
        const record = await loadWorkflowRecord(workflowId)
        const doc = record?.versions[version]?.doc
        if (record === undefined || doc === undefined) {
          setNotice({ kind: 'error', text: `Could not load workflow ${workflowId} version ${version} from storage.` })
          return
        }
        const baseline = approvalBaselineFor(record, version)
        const gate = approvalGateFor(record, version)
        setNotice(null)
        setScreen({
          kind: 'approval',
          workflowId,
          version,
          doc,
          ...(baseline !== undefined ? { baseline } : {}),
          ...(gate !== undefined ? { gate } : {}),
        })
      } catch {
        setNotice({ kind: 'error', text: 'Could not read the workflow from storage.' })
      }
    },
    [refresh],
  )

  // The rename control (the `workflow-rename` direct settings message):
  // dispatched through the pure settings mapping's seam — the same no-AI
  // rule as every other settings change; the row's refresh shows the new
  // name on the next poll.
  const handleRename = useCallback(
    async (workflowId: string, name: string): Promise<void> => {
      const reply = await api.dispatchSettingsMessage(settingsMessageFor({ kind: 'rename', workflowId, name }))
      if (reply === null || !reply.ok) setNotice({ kind: 'error', text: reply?.error ?? 'Could not rename the workflow.' })
      else setNotice({ kind: 'info', text: `Renamed to “${name}”.` })
      void refresh()
    },
    [refresh],
  )

  /** Leaves a screen: back to the page it was opened from. */
  const backToPage = useCallback((): void => {
    setScreen({ kind: 'page' })
    void refresh()
  }, [refresh])

  const openPage = useCallback((next: Page): void => {
    setNotice(null)
    setPage(next)
    setScreen({ kind: 'page' })
  }, [])

  // The review is over: show the workflow among the others, wherever the
  // draft came from — except when the review began on the workflow's page.
  const leaveApproval = useCallback((): void => {
    setPage((current) => (current.kind === 'workflow' ? current : { kind: 'home' }))
    backToPage()
  }, [backToPage])

  // Every page and screen starts at its top.
  useEffect(() => {
    window.scrollTo(0, 0)
  }, [screen, page])

  /* ---------------------------------------------------------------- */
  /* Recorder actions (add-recorder tasks 2.1 / 4.x)                   */
  /* ---------------------------------------------------------------- */

  // Delete action (recorder task 4.5, now always shown): the workflow AND its recording
  // (with its stored values) are deleted on the device. Runs in the panel
  // directly — the one deliberate panel-side store mutation, documented in
  // deleteWorkflowRecord.
  const handleDeleteWorkflow = useCallback(
    async (workflowId: string): Promise<void> => {
      try {
        // Stop any schedule first: deleting the record does not touch the
        // scheduling host's alarms.
        await api.setSchedule(workflowId, null).catch(() => null)
        await deleteWorkflowRecord(workflowId)
        // add-chat-connector (contract 4): the workflow had a shared
        // recording — the background forgets the ref and DELETEs it
        // server-side. Fire-and-forget: the device-side deletion above is
        // the user-visible fact; the server call is best-effort there.
        void api.connectorDeleteRecording(workflowId)
        setPage({ kind: 'home' })
        setNotice({ kind: 'info', text: 'The workflow is deleted, with its recording and stored values.' })
      } catch {
        setNotice({ kind: 'error', text: 'The workflow could not be deleted. Try again.' })
      }
      void refresh()
    },
    [refresh],
  )

  /* ---------------------------------------------------------------- */
  /* Render                                                           */
  /* ---------------------------------------------------------------- */

  // add-onboarding (tasks 2.1/2.4): the guide screen — first run, Help
  // reopen, or a write-refusal link (the focused card travels in
  // focusCard). Finishing or skipping returns through backToPage, which
  // also refreshes the poll.
  // add-guided-builder (task 4.2): the edit view on an approved workflow.
  // The draft hand-off is the drafting routing verbatim — App loads the
  // stored version and opens the EXISTING approval screen (the diff leads).
  if (screen.kind === 'edit') {
    return (
      <main className="panel">
        <EditView workflowId={screen.workflowId} onDone={backToPage} onDraftValid={(workflowId, version) => void handleDraftingDraftValid(workflowId, version)} />
      </main>
    )
  }

  // add-guided-builder (tasks 4.1/4.4): the guided session — the DEFAULT
  // new-workflow path. draft-ready hands the stored draft to the same
  // approval-screen routing as every draft flow. STORE_THIN: the builder
  // folds with the drafting routes (the background answers the honest
  // unavailable error), so the screen folds to `null` the same way and the
  // import drops from that bundle.
  if (screen.kind === 'builder') {
    return (
      <main className="panel">
        {STORE_THIN ? null : (
          <BuilderView
            onDone={backToPage}
            onDraftReady={(workflowId, version) => void handleDraftingDraftValid(workflowId, version)}
            plan={planState}
          />
        )}
      </main>
    )
  }

  if (screen.kind === 'onboarding') {
    return (
      <main className="panel">
        <OnboardingGuide
          startCard={screen.focusCard}
          firstRun={screen.firstRun}
          storeBuild={STORE_THIN}
          // The first-run button leads to the start screen; the store-thin build has none.
          onDone={screen.firstRun === true && !STORE_THIN ? () => setScreen({ kind: 'builder' }) : backToPage}
        />
      </main>
    )
  }

  if (screen.kind === 'approval') {
    return (
      <main className="panel">
        <ApprovalScreen
          workflowId={screen.workflowId}
          version={screen.version}
          doc={screen.doc}
          effectByStep={screen.effectByStep}
          baseline={screen.baseline}
          gate={screen.gate}
          planState={planState}
          onOpenReadiness={() => setScreen({ kind: 'readiness', workflowId: screen.workflowId })}
          onDone={leaveApproval}
        />
      </main>
    )
  }

  // add-readiness-check (task 4.1): the readiness view — the checklist, its
  // fix actions, the standing questions and the trial confirmation card.
  if (screen.kind === 'readiness') {
    return (
      <main className="panel">
        <ReadinessView
          workflowId={screen.workflowId}
          now={now}
          onDone={backToPage}
          onApprove={(workflowId, version) => void handleApproveFromList(workflowId, version)}
          onChanged={() => void refresh()}
        />
      </main>
    )
  }

  // Task 2.3: the version history view — restore routing goes back through
  // handleRestore (approved → restoreVersion; unapproved → approval screen).
  if (screen.kind === 'history') {
    return (
      <main className="panel">
        <VersionHistory
          record={screen.record}
          now={now}
          autonomyHistory={screen.autonomyHistory}
          onRestore={(version, plan) => void handleRestore(screen.workflowId, version, plan)}
          onDone={backToPage}
        />
      </main>
    )
  }

  // add-recorder screens (opened from a recordings row). STORE_THIN: their
  // only setters live in the gated recorder components, so these render
  // `null` — the fold also drops each component's import from the bundle.
  if (screen.kind === 'recording-review') {
    return (
      <main className="panel">
        {STORE_THIN ? null : (
          <RecordingReview
            workflowId={screen.workflowId}
            onDone={backToPage}
            onChanged={() => void refresh()}
            onDraftCreated={(workflowId, version, effectByStep) => void handleDraftCreated(workflowId, version, effectByStep)}
            onDraftWithAi={(workflowId) => setScreen({ kind: 'drafting', workflowId })}
            onOpenWhatVersion1CanDo={() => setScreen({ kind: 'onboarding', focusCard: 'whatVersion1CanDo' })}
          />
        )}
      </main>
    )
  }
  // add-own-ai-drafting: opened from the review screen's "Draft with AI"
  // action. STORE_THIN: its only entry point is the gated review screen, so
  // the same fold applies (the import drops from the bundle too).
  if (screen.kind === 'drafting') {
    return (
      <main className="panel">
        {STORE_THIN ? null : (
          <DraftingView
            workflowId={screen.workflowId}
            onDone={backToPage}
            onDraftValid={(workflowId, version) => void handleDraftingDraftValid(workflowId, version)}
            onOpenWhatVersion1CanDo={() => setScreen({ kind: 'onboarding', focusCard: 'whatVersion1CanDo' })}
            plan={planState}
            // add-guided-builder (task 4.3): route D (copy and paste) leaves
            // the primary UI with the stand-alone recording path — it stays
            // reachable only behind the recorderInspect dev flag until
            // group 7 removes it. The code is untouched.
            manualRouteEnabled={isRecorderInspectEnabled(devFlags)}
          />
        )}
      </main>
    )
  }
  if (screen.kind === 'inspect') {
    return (
      <main className="panel">
        {STORE_THIN ? null : <InspectView workflowId={screen.workflowId} onDone={backToPage} />}
      </main>
    )
  }
  // add-repair-flow (task 3.5): opened from a page-changed wait's Repair
  // action. STORE_THIN: repair folds with the drafting routes (the
  // background answers the honest unavailable error), and the entry point —
  // the Repair action — is not wired in that build (see StatusSections
  // below), so the same fold drops this view's import from the bundle. The
  // approval hand-off is the drafting routing verbatim: the proposal version
  // is ALREADY imported (repair provenance), so approving is just the screen
  // switch, and the background's approve-version hook restarts the run.
  if (screen.kind === 'repair') {
    return (
      <main className="panel">
        {STORE_THIN ? null : (
          <RepairView
            workflowId={screen.workflowId}
            runId={screen.runId}
            onDone={backToPage}
            onDraftValid={(workflowId, version) => void handleDraftingDraftValid(workflowId, version)}
            plan={planState}
          />
        )}
      </main>
    )
  }
  if (screen.kind === 'replay-report') {
    return (
      <main className="panel">
        {STORE_THIN ? null : <ReplayReport workflowId={screen.workflowId} runId={screen.runId} onDone={backToPage} />}
      </main>
    )
  }

  /* ---------------------------------------------------------------- */
  /* The pages                                                         */
  /* ---------------------------------------------------------------- */

  const rows = snapshot === null ? [] : toWorkflowRows(snapshot, now)
  const openWorkflow = (workflowId: string): void => openPage({ kind: 'workflow', workflowId })
  const openWhatVersion1CanDo = (): void => setScreen({ kind: 'onboarding', focusCard: 'whatVersion1CanDo' })
  const toSettings = (): void => openPage({ kind: 'settings' })
  // add-repair-flow (task 3.5): the page-changed wait's Repair action.
  // STORE_THIN: unwired — the repair routes fold with drafting, so the
  // button hides and the row keeps only its Stop action.
  const openRepair = STORE_THIN ? undefined : (workflowId: string, runId: string): void => setScreen({ kind: 'repair', workflowId, runId })

  const runControls: RunControls = {
    onRunNow: (workflowId) => void handleRunNow(workflowId),
    runNotice,
    runStarting,
    runForm:
      runForm === null
        ? null
        : {
            workflowId: runForm.workflowId,
            form: (
              <OnDemandRunForm
                key={runForm.workflowId}
                doc={runForm.doc}
                prefill={runForm.prefill}
                succeededKeys={runForm.succeededKeys}
                history={runForm.history}
                busy={runStarting !== null}
                onRun={(values, rerun) => void handleRunFormSubmit(values, rerun)}
                onCancel={() => setRunForm(null)}
              />
            ),
          },
  }

  /** Home: what waits for the user first, then the workflows. */
  const renderHome = (status: StatusSnapshot): ReactNode => {
    const questions = homeQuestions(toPendingQuestions(status))
    // add-ratings-and-autonomy (task 3.1): the ONE most recent run asking
    // for a verdict. "Not now" hides it for this panel session.
    const ratingRow = pickRatingRequestRow(
      rows.filter((row) => row.ratingRequest !== undefined && !dismissedRatingRuns.has(row.ratingRequest.runId)),
      status.lastRunPerWorkflow,
    )
    const rating = ratingRow?.ratingRequest
    return (
      <>
        <SignInRequestsSection snapshot={status} now={now} onBringForward={handleBringForward} onStopRun={handleStopRun} />

        {questions.length > 0 && (
          <section className="section" aria-label="Waiting for you">
            <h2 className="section-title">Waiting for you</h2>
            <QuestionList questions={questions} onStopRun={(runId) => void handleStopRun(runId)} onRepair={openRepair} />
          </section>
        )}

        {/* Device notices (tasks 3.3/5.2): schedule pauses and ownership
            withdrawals. */}
        <DeviceNoticesSection rows={toDeviceNoticeRows(status.deviceNotices, now)} onDismiss={() => void handleDismissNotices()} />

        {/* The away summary (task 2.3): what the catch-up did while the
            computer was off. */}
        <AwaySummarySection snapshot={status} now={now} onSeen={() => void refresh()} />

        {ratingRow !== undefined && rating !== undefined && (
          <section className="section" aria-label="Rate this run">
            <RatingSheet
              workflowId={ratingRow.workflowId}
              workflowName={ratingRow.name}
              runId={rating.runId}
              reason={rating.reason}
              now={now}
              onRate={(verdict: RatingVerdict, note?: string) => handleRateRun(ratingRow.workflowId, rating.runId, verdict, note)}
              onFlag={(reason?: string) => handleFlagRun(ratingRow.workflowId, rating.runId, reason)}
              onDismiss={() => setDismissedRatingRuns((prev) => new Set(prev).add(rating.runId))}
            />
          </section>
        )}

        {/* A recording under way keeps its Stop/Cancel here. The stand-alone
            record form is on the Recordings page, behind its dev flag. */}
        {STORE_THIN ? null : (
          <RecordSection
            snapshot={status}
            recordFormEnabled={false}
            onOpenRecording={(workflowId) => setScreen({ kind: 'recording-review', workflowId })}
            onChanged={() => void refresh()}
          />
        )}

        <section className="section" aria-label="Workflows">
          {rows.length === 0 ? (
            <div className="welcome">
              <h2>Hand over your first chore</h2>
              {STORE_THIN ? (
                <>
                  <p>Add a workflow from a file. You review it before it runs.</p>
                  <button type="button" className="btn btn--primary btn--wide" onClick={() => openPage({ kind: 'files' })}>
                    Add from a file
                  </button>
                </>
              ) : (
                <>
                  <p>Open the page where the job starts, then say what you want done. You approve each step.</p>
                  <button type="button" className="btn btn--primary btn--wide" onClick={() => setScreen({ kind: 'builder' })}>
                    <Icon name="plus" />
                    New workflow
                  </button>
                  <button type="button" className="btn btn--link" onClick={() => openPage({ kind: 'files' })}>
                    Add one from a file
                  </button>
                </>
              )}
            </div>
          ) : (
            <>
              <div className="section-head">
                <h2 className="section-title">Your workflows</h2>
                {/* add-guided-builder: the guided session IS the
                    new-workflow path. STORE_THIN has no builder; a file is
                    the way in there. */}
                <button type="button" className="btn btn--small btn--new" onClick={() => (STORE_THIN ? openPage({ kind: 'files' }) : setScreen({ kind: 'builder' }))}>
                  <Icon name="plus" />
                  {STORE_THIN ? 'Add from a file' : 'New workflow'}
                </button>
              </div>
              <WorkflowList
                rows={rows}
                {...runControls}
                onOpen={openWorkflow}
                onApprove={(workflowId, version) => void handleApproveFromList(workflowId, version)}
              />
            </>
          )}
        </section>
      </>
    )
  }

  const renderWorkflow = (workflowId: string): ReactNode => {
    const row = rows.find((candidate) => candidate.workflowId === workflowId)
    if (row === undefined) {
      return (
        <>
          <PageHead title="Workflow" backLabel="Workflows" onBack={() => openPage({ kind: 'home' })} />
          <p className="muted">This workflow is no longer on this computer.</p>
        </>
      )
    }
    return (
      <WorkflowDetails
        key={workflowId}
        row={row}
        {...runControls}
        onBack={() => openPage({ kind: 'home' })}
        onApprove={(id, version) => void handleApproveFromList(id, version)}
        onSetSchedule={handleSetSchedule}
        onResumeSchedule={(id) => void handleResumeSchedule(id)}
        onToggleSuccessNotices={(id, enabled) => void handleToggleSuccessNotices(id, enabled)}
        onHistory={(id) => void handleHistory(id)}
        onReadiness={(id) => setScreen({ kind: 'readiness', workflowId: id })}
        onEdit={(id) => setScreen({ kind: 'edit', workflowId: id })}
        onRename={(id, name) => void handleRename(id, name)}
        onDelete={(id) => void handleDeleteWorkflow(id)}
        onFlagLastRun={handleFlagRun}
        planState={planState}
      />
    )
  }

  const renderActivity = (status: StatusSnapshot): ReactNode => {
    const results = toRecentResults(status, now)
    return (
      <>
        <StatusSections
          snapshot={status}
          now={now}
          onEngageHold={() => void handleEngageHold()}
          onStopRun={(runId) => void handleStopRun(runId)}
          onGoOnNow={() => void api.goOnNow().then(() => refresh())}
          onFlagRun={handleFlagRun}
          onRepair={openRepair}
        />
        {results.length > 0 && (
          <section className="section" aria-label="Latest results">
            <h2 className="section-title">Latest results</h2>
            <ul className="menu">
              {results.map((result) => (
                <li key={result.workflowId}>
                  <button type="button" className="menu-row" onClick={() => openWorkflow(result.workflowId)}>
                    <span className="menu-row-text">
                      <span className="menu-row-label">{result.workflowName}</span>
                      <span className="menu-row-hint">
                        {result.lastRun.statusLabel} · {result.lastRun.whenLabel}
                      </span>
                    </span>
                    <span className="menu-row-next">
                      <Icon name="next" />
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </>
    )
  }

  const renderPage = (): ReactNode => {
    switch (page.kind) {
      case 'home':
        return snapshot === null ? null : renderHome(snapshot)
      case 'workflow':
        return snapshot === null ? null : renderWorkflow(page.workflowId)
      case 'activity':
        return snapshot === null ? null : renderActivity(snapshot)
      case 'settings':
        return (
          <SettingsPage
            deliveryStatus={deliveryStatus}
            onOpenAccount={() => openPage({ kind: 'account' })}
            onOpenFiles={() => openPage({ kind: 'files' })}
            onOpenRecordings={STORE_THIN ? undefined : () => openPage({ kind: 'recordings' })}
            onOpenGuide={() => setScreen({ kind: 'onboarding' })}
          />
        )
      // Account / pairing (task 8.3): reads its own polled delivery status,
      // independent of the workflow snapshot.
      case 'account':
        return (
          <>
            <PageHead title="Account" backLabel="Settings" onBack={toSettings} />
            <AccountSection
              storeBuild={STORE_THIN}
              status={deliveryStatus}
              now={now}
              planState={planState}
              onPair={(code) => api.pairDevice(code)}
              onSync={() => api.syncNow()}
              onRestore={() => api.restoreFromBackup()}
            />
          </>
        )
      // Import (task 4.4) and export (task 1.3), always offered: import is
      // the user-authoring path in a build without the recorder.
      case 'files':
        return (
          <>
            <PageHead title="Workflow files" backLabel="Settings" onBack={toSettings} />
            <ImportControl onImported={handleImported} onOpenWhatVersion1CanDo={openWhatVersion1CanDo} />
            {snapshot !== null && <ExportControl workflows={toExportWorkflowRows(rows)} onExport={api.exportWorkflow} />}
          </>
        )
      // The recorder and its list (tasks 2.1/4.5). Inspect and the
      // stand-alone record form are behind the recorderInspect dev flag.
      case 'recordings':
        return (
          <>
            <PageHead title="Recordings" backLabel="Settings" onBack={toSettings} />
            {STORE_THIN || snapshot === null ? null : (
              <>
                <RecordSection
                  snapshot={snapshot}
                  recordFormEnabled={isRecorderInspectEnabled(devFlags)}
                  onOpenRecording={(workflowId) => setScreen({ kind: 'recording-review', workflowId })}
                  onChanged={() => void refresh()}
                />
                <RecordingsSection
                  snapshot={snapshot}
                  now={now}
                  reloadKey={recordingsReloadKey}
                  inspectEnabled={isRecorderInspectEnabled(devFlags)}
                  onOpenReview={(workflowId) => setScreen({ kind: 'recording-review', workflowId })}
                  onOpenInspect={(workflowId) => setScreen({ kind: 'inspect', workflowId })}
                  onOpenReplayReport={(workflowId, runId) => setScreen({ kind: 'replay-report', workflowId, runId })}
                  onChanged={() => void refresh()}
                  onOpenWhatVersion1CanDo={openWhatVersion1CanDo}
                />
              </>
            )}
          </>
        )
    }
  }

  const atTab = page.kind === 'home' || page.kind === 'activity' || page.kind === 'settings'

  return (
    <>
      <main className="panel panel--page" data-page={page.kind}>
        {atTab && (
          <header className="app-header">
            <h1>{page.kind === 'home' ? 'WebChores' : page.kind === 'activity' ? 'Activity' : 'Settings'}</h1>
            <span className="app-header-side">
              {snapshot !== null && <BadgeStrip snapshot={snapshot} />}
              {/* add-onboarding (task 2.1): Help reopens the guide from its
                  first card. */}
              <HelpMenu onOpenHelp={() => setScreen({ kind: 'onboarding' })} />
            </span>
          </header>
        )}

        {/* Said only while something is wrong: a working connection is not news. */}
        {(!connected || snapshot === null) && (
          <p className="connection" role="status">
            Starting…
          </p>
        )}

        {notice !== null && (
          <p className={`notice notice--${notice.kind === 'error' ? 'error' : 'ok'}`} role="status">
            {notice.text}
          </p>
        )}

        {snapshot?.held === true && <KillSwitchBanner onRelease={() => void handleRelease()} />}

        {renderPage()}
      </main>

      <PanelNav
        current={tabOf(page)}
        onOpen={(tab) => openPage({ kind: tab })}
        needsYou={needsYouCount(snapshot)}
        running={snapshot !== null && snapshot.activeRun !== null}
        settingsMark={accountNeedsLook(deliveryStatus)}
      />
    </>
  )
}
