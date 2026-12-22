/**
 * Approval screen (task 4.3): built ENTIRELY from the workflow document via
 * `renderWorkflow` (summary, one plain-language sentence per step, sites) and
 * `computeApprovalRequest` (the spelled-out permission ask).
 *
 * THE APPROVE CLICK (design.md decision 8 — store-review checklist):
 * `browser.permissions.request` only works inside a user gesture, so the
 * handler calls it FIRST, with ZERO awaits, message sends or state reads in
 * front. Only the resolved answer may start messaging (`approve-version`,
 * then `schedule-version`). A declined/cancelled request sends
 * `decline-version` instead and keeps the version unscheduled. All
 * transitions run through the pure reducer in approval-logic.ts; the
 * background stores the approval records — this component records nothing
 * itself.
 */

import { HowOften } from './HowOften'
import { browser } from '#imports'
import { useEffect, useRef, useState } from 'react'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { autoGrantOrRequest } from '../../../lib/e2eGrant'
import { loadRestrictedSites, restrictedSiteFor, type RestrictedSite, type RestrictedSitesList } from '../../../lib/restrictedSites'
import { resolveWebTermsUrl } from '../../../lib/config'
import { effectAnnotationFor, type EffectByStep } from '../../../recorder/review'
import { isSingleSessionNoteShown, markSingleSessionNoteShown } from '../../../onboarding/state'
import {
  buildApprovalView,
  initialApprovalFlowState,
  interpretPermissionResult,
  onApprovalReply,
  onDeclineReply,
  onPermissionResolved,
  onScheduleReply,
  ownerWarningLine,
  planPermissionRequest,
  startApproval,
  startDecline,
  type ApprovalFlowState,
  type PermissionOutcome,
} from '../approval-logic'
import { buildApprovalDiff } from '../view-model'
import { EMPTY_MEMORY, type MemorySnapshot } from '../memory-logic'
import { loadMemorySnapshot } from '../memory-store-access'
import { untestedPathsFor, type ApprovalGate } from '../readiness-logic'
import { loadSettings, loadWorkflowRecord } from '../../../lib/stores'
import { destinationsOf } from '../../../google/panel'
import { APPROVAL_GOOGLE_LINE, WHEN_ROWS_ARE_ADDED, choiceLine } from '../google-logic'
import { planPrompt, UPGRADE_LINK_LABEL, type PlanPanelState } from '../plan-logic'
import { approvalSchedulePlan } from '../settings-logic'
import { ApprovalDiff, hasApprovalDiffContent } from './ApprovalDiff'
import { ReadinessItemsList } from './ReadinessItems'
import { VersionGateSection } from './VersionGateSection'
import { EarlyCheckSwitch } from './EarlyCheckSwitch'
import * as api from '../api'

export interface ApprovalScreenProps {
  workflowId: string
  version: number
  doc: WorkflowDocument
  /**
   * ADD-RECORDER (task 3.2): per-step effect info from the recording a
   * draft was created from; the step list annotates each data-sent step
   * with the user's answer (or the money lock, or the unanswered question).
   * Absent (approvals opened from the workflow list or an import) → the
   * step list renders exactly as before.
   */
  effectByStep?: EffectByStep
  /**
   * add-version-history-and-diff (task 2.2, design decision 5): the LAST
   * version approved ON THIS DEVICE, against which the diff is computed.
   * Absent (no prior approval on this device — e.g. a restored backup) →
   * the screen shows the full view WITHOUT a diff section (spec: first
   * approval on a device).
   */
  baseline?: { version: number; doc: WorkflowDocument }
  /**
   * add-readiness-check (task 4.2, design decision 6): present ONLY when
   * the schedule click must be withheld — a recording/ai origin whose
   * readiness report is not ready. The screen then shows the report (spec
   * "Recorded workflow not ready": the readiness report and no schedule
   * option) instead of the Approve button; import/sample origins never
   * receive a gate (their report is informational).
   */
  gate?: ApprovalGate
  /** Opens the readiness view for this workflow (the gate's fix path). */
  onOpenReadiness?: () => void
  /**
   * add-billing (task 4.2): the cached plan + entitlements + Billing link
   * (null before the first read). Purely informational here — the prompts
   * for the ATTACH and `includeChanges` choices render as lines in the
   * Access section; the approval itself is NEVER gated (billing spec: local
   * workflows are never limited — approving a tenth workflow prompts
   * nothing).
   */
  planState?: PlanPanelState | null
  /** Back to the status view (after scheduled, or via Back). */
  onDone: () => void
}

function phaseMessage(flow: ApprovalFlowState): { text: string; kind: 'info' | 'error' } | null {
  if (flow.notice !== null) return { text: flow.notice, kind: flow.phase === 'declined-unscheduled' ? 'info' : 'error' }
  switch (flow.phase) {
    case 'busy':
      return { text: 'Asking for access…', kind: 'info' }
    case 'recording':
      return { text: 'Recording the approval and scheduling…', kind: 'info' }
    default:
      return null
  }
}

export function ApprovalScreen({ workflowId, version, doc, effectByStep, baseline, gate, onOpenReadiness, planState = null, onDone }: ApprovalScreenProps) {
  const [flow, setFlow] = useState<ApprovalFlowState>(initialApprovalFlowState)
  const [ownerWarning, setOwnerWarning] = useState<string | null>(null)
  // add-ratings-and-autonomy (task 4.1): the version gate's answer —
  // Approve stays DISABLED while any saved test case fails or is still
  // running (`canApprove` false), and until the first answer lands.
  const [gateCanApprove, setGateCanApprove] = useState(false)
  // The bundled restricted-site list (harden-for-public-launch task 2.2):
  // fetched once at mount (a package file — never the network), matched
  // against the document's sites; the warning renders as a notice and
  // NEVER blocks — Approve (continue) and Decline (cancel) stay the
  // decision.
  const [restrictedSites, setRestrictedSites] = useState<RestrictedSitesList>({ updatedAt: null, sites: [] })
  // add-onboarding (task 2.3, design decision 4): the single-session note
  // shows on the FIRST approval open of this workflow and never again —
  // the stored marker is read once on mount (below) and feeds the note
  // line in the Schedule section.
  const [noteShown, setNoteShown] = useState(false)
  // The once-guard for the marker write: the module locks too, but this
  // ref is the honest "once per open" against a re-render double-write.
  const noteMarkedRef = useRef(false)
  // add-workflow-memory (task 5.1): what this device already holds for the workflow.
  const [memory, setMemory] = useState<MemorySnapshot>(EMPTY_MEMORY)
  // add-condition-paths-tabs-and-google-files (task 3.8): paths no test run has shown to work are named here.
  const [untestedPaths, setUntestedPaths] = useState<string[]>([])
  // add-condition-paths-tabs-and-google-files (task 7.6): the Google file each saving step adds to, on this device.
  const [googleLines, setGoogleLines] = useState<string[]>([])
  useEffect(() => {
    let cancelled = false
    void destinationsOf(workflowId, doc).then(
      (steps) => {
        if (!cancelled) setGoogleLines(steps.map((step) => choiceLine(step, step.choice, step.waiting)))
      },
      () => undefined,
    )
    return () => {
      cancelled = true
    }
  }, [workflowId, doc])
  useEffect(() => {
    let cancelled = false
    void loadWorkflowRecord(workflowId).then(
      (record) => {
        if (!cancelled && record !== undefined) setUntestedPaths(untestedPathsFor(record, version))
      },
      () => undefined,
    )
    return () => {
      cancelled = true
    }
  }, [workflowId, version])
  useEffect(() => {
    let alive = true
    void loadMemorySnapshot(workflowId).then((snapshot) => {
      if (alive) setMemory(snapshot)
    })
    return () => {
      alive = false
    }
  }, [workflowId])
  const view = buildApprovalView(doc, { singleSessionNoteShown: noteShown, memory })
  const plan = planPermissionRequest(doc)
  // Task 2.2: the diff against the last version approved on this device.
  // The note is the NEWER document's changeNote and shows even when the
  // diff is empty (a note-only update still renders the section).
  const note = doc.changeNote ?? null
  const diff = baseline === undefined ? null : buildApprovalDiff(doc, baseline)
  const showDiff = diff !== null && hasApprovalDiffContent(diff.changes, note)

  // Task 5.2 (design decision 8): name the CURRENT owning device BEFORE the
  // approve button — approving on this device moves the schedule here, and
  // the other device's schedule is disabled at its next contact. Silent for
  // unpaired devices, unreachable backends and (the common case) no owner.
  useEffect(() => {
    let cancelled = false
    void api.getScheduleOwner(workflowId).then((reply) => {
      if (cancelled) return
      const warning = ownerWarningLine(reply)
      if (warning !== null) setOwnerWarning(warning)
    })
    return () => {
      cancelled = true
    }
  }, [workflowId])

  // add-onboarding (task 2.3, design decision 4): read the note marker
  // once; when the note is actually about to be shown (a scheduled doc
  // with the early check on) record it ONCE — fire-and-forget, guarded by
  // noteMarkedRef so a re-render cannot double-write. The note then never
  // appears again for this workflow id.
  useEffect(() => {
    let cancelled = false
    void isSingleSessionNoteShown(workflowId).then((shown) => {
      if (cancelled) return
      setNoteShown(shown)
      if (!shown && doc.trigger !== undefined && doc.trigger.earlyCheck !== false && !noteMarkedRef.current) {
        noteMarkedRef.current = true
        void markSingleSessionNoteShown(workflowId)
      }
    })
    return () => {
      cancelled = true
    }
  }, [workflowId, doc.trigger])

  // The bundled restricted-site list (harden-for-public-launch task 2.2):
  // fetched once at mount — a package file read, never a network fetch;
  // warnings must not cost an await inside the approve click (the
  // user-gesture rule in the header comment).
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

  // The document's sites that sit on the bundled list (pure, over cached
  // state — never an await in a click path).
  const restrictedMatches: Array<{ host: string; site: RestrictedSite }> = view.sites.flatMap((site) => {
    const entry = restrictedSiteFor(site, restrictedSites)
    return entry !== null ? [{ host: site, site: entry }] : []
  })

  // Happy end: approved + scheduled → back to the list (it now shows the
  // approved/scheduled chips from the next status poll).
  // A new workflow without a time of its own: asked once, after the approval (add-ai-led-building 7.1).
  const [howOften, setHowOften] = useState(false)
  useEffect(() => {
    if (flow.phase !== 'scheduled') return
    if (doc.trigger !== undefined) {
      onDone()
      return
    }
    void loadSettings().then((settings) => (settings.ledBuilding === true ? setHowOften(true) : onDone()))
  }, [flow.phase, onDone, doc])

  // add-guided-builder (task 4.3): the approve click's sends follow the
  // pure plan from settings-logic (`approvalSchedulePlan`) — the seam the
  // no-AI test pins: approve/decline + schedule go straight to the
  // workflow stores; no drafting/builder route is reachable here.
  const recordApproval = async (): Promise<void> => {
    for (const step of approvalSchedulePlan(workflowId, version, 'approved')) {
      if (step.type === 'approve-version') {
        const reply = await api.approveVersion(step.workflowId, step.version)
        setFlow((state) => onApprovalReply(state, reply))
        if (reply === null || !reply.ok || reply.outcome !== 'approved') return
      } else if (step.type === 'schedule-version') {
        const scheduleReply = await api.scheduleVersion(step.workflowId, step.version)
        setFlow((state) => onScheduleReply(state, scheduleReply))
      }
    }
  }

  const recordDecline = async (): Promise<void> => {
    for (const step of approvalSchedulePlan(workflowId, version, 'declined')) {
      if (step.type === 'decline-version') {
        const reply = await api.declineVersion(step.workflowId, step.version)
        setFlow((state) => onDeclineReply(state, reply))
      }
    }
  }

  const onApprove = (): void => {
    if (flow.phase !== 'pending') return
    /* ------------------------------------------------------------------
     * STORE-REVIEW CHECKLIST (design.md decision 8).
     * Between the click and `browser.permissions.request` below there is
     * ZERO asynchronous work: no await, no sendMessage, no storage read,
     * no dynamic import — only the `flow.phase` guard and the PURE
     * `planPermissionRequest(doc)` computation. The request call itself is
     * the first async-capable statement of the handler, so it still runs
     * inside the user gesture. (If the request THROWS, the `permissions
     * .contains` probe below settles the outcome — it runs after the
     * gesture has died, never in front of the request.)
     * ------------------------------------------------------------------ */
    const requestPromise =
      plan.needsRequest && typeof browser.permissions?.request === 'function'
        ? // E2E auto-grant seam (lib/e2eGrant.ts): under the E2E_AUTO_GRANT
          // build the request resolves `true` immediately; otherwise this
          // calls browser.permissions.request synchronously in the gesture.
          autoGrantOrRequest(
            { origins: plan.origins, permissions: plan.permissions },
            (granted) =>
              browser.permissions.request(
                granted as Parameters<typeof browser.permissions.request>[0],
              ),
          )
        : // Nothing to request (no sites / no downloads step), or the API is
          // unavailable (non-extension test env) — skip gracefully: nothing
          // can be declined, so the flow proceeds to record the approval.
          Promise.resolve(true)
    /* ------------------------------------------------------------------
     * END CHECKLIST — everything after the call above is allowed to await.
     * ------------------------------------------------------------------ */
    const settle = (outcome: PermissionOutcome): void => {
      setFlow((state) => onPermissionResolved(state, outcome))
      if (outcome === 'declined') void recordDecline()
      else void recordApproval()
    }
    setFlow((state) => startApproval(state))
    void requestPromise.then(
      (granted) => settle(interpretPermissionResult(granted, false)),
      (error: unknown) => {
        // The user cancelled the prompt — or the request THREW without ever
        // showing one (soak finding: a Chrome version may reject a request
        // pattern no declared optional pattern contains; see lib/approval
        // .ts). The `permissions.contains` probe runs long after the
        // gesture, so it cannot burn it: access Chrome already granted
        // still counts as approved (contains true), anything else declines.
        console.warn('[bwa/panel] permissions.request failed', error)
        const contains =
          typeof browser.permissions?.contains === 'function'
            ? browser.permissions.contains(
                { origins: plan.origins, permissions: plan.permissions } as Parameters<typeof browser.permissions.contains>[0],
              )
            : Promise.resolve(false)
        void contains.then(
          (granted) => settle(interpretPermissionResult(granted, false)),
          (containsError: unknown) => {
            console.warn('[bwa/panel] permissions.contains failed', containsError)
            settle(interpretPermissionResult(undefined, true))
          },
        )
      },
    )
  }

  const onDecline = (): void => {
    if (flow.phase !== 'pending') return
    setFlow((state) => startDecline(state))
    void recordDecline()
  }

  const message = phaseMessage(flow)
  const terminal = flow.phase === 'scheduled' || flow.phase === 'approved-unscheduled' || flow.phase === 'declined-unscheduled' || flow.phase === 'failed'

  return (
    <section className="approval" aria-label={`Approve ${view.name} version ${version}`}>
      <button type="button" className="btn btn--link" onClick={onDone} disabled={flow.phase === 'busy' || flow.phase === 'recording'}>
        ← Back
      </button>

      <h1 className="approval-title">
        Approve “{view.name}” <span className="muted">version {version}</span>
      </h1>
      <p className="approval-summary">{view.summary}</p>
      {view.standingLines.length > 0 && (
        <p className="muted" data-standing-lines>
          {view.standingLines.join(' ')}
        </p>
      )}

      {/* Task 2.2 (spec: approval leads with what changed): the diff BEFORE
          the full view. Warnings first comes from the diff ordering; the
          note rides the section even without changes. */}
      {showDiff && diff !== null && <ApprovalDiff baselineVersion={diff.baselineVersion} changes={diff.changes} note={note} />}

      <h2 className="section-title">What it will do</h2>
      <ol className="steps">
        {view.steps.map((step, index) => {
          // ADD-RECORDER (task 3.2): the annotation is looked up by the
          // DOCUMENT's step id at this position; with no effectByStep map
          // (workflow-list / import paths) it renders nothing.
          const stepId = doc.steps[index]?.id
          const moneyLocked = stepId !== undefined && effectByStep?.[stepId]?.moneyLocked === true
          const annotation = stepId === undefined ? null : effectAnnotationFor(stepId, effectByStep)
          return (
            <li key={index}>
              {step}
              {annotation !== null && (
                <p className={moneyLocked ? 'approval-effect approval-effect--lock' : 'approval-effect'}>{annotation}</p>
              )}
            </li>
          )
        })}
      </ol>

      <h2 className="section-title">Sites</h2>
      <ul className="sites">
        {view.sites.map((site) => (
          <li key={site}>{site}</li>
        ))}
      </ul>

      {/* Restricted-site warning (harden-for-public-launch task 2.2): the
          document may act on a site on the bundled list. ADVISORY — the
          approve/decline buttons below remain the continue/cancel; the
          warning names the restriction, its public source and our terms. */}
      {restrictedMatches.length > 0 && (
        <div data-restricted-warning role="alert">
          <p className="notice notice--warn">
            {restrictedMatches.length === 1
              ? <>The site <strong>{restrictedMatches[0]!.host}</strong> is on this extension's list of sites whose terms restrict automated access — running this workflow there may break that site's rules.</>
              : <>These sites are on this extension's list of sites whose terms restrict automated access — running this workflow there may break their rules: {restrictedMatches.map((match) => match.host).join(', ')}.</>}
            {restrictedMatches[0]!.site.note !== undefined && <> {restrictedMatches[0]!.site.note}</>}
          </p>
          <p className="muted">
            Source:{' '}
            <a href={restrictedMatches[0]!.site.source} target="_blank" rel="noreferrer">
              {restrictedMatches[0]!.site.source}
            </a>
            {' · '}
            <a href={resolveWebTermsUrl(undefined) ?? undefined} target="_blank" rel="noreferrer">
              Read our terms of service
            </a>
          </p>
          <p className="muted">You can still approve — you are responsible for complying with each site's terms. Declining cancels.</p>
        </div>
      )}

      {/* Schedule (task 2.4 — design decisions 6/7): the effective catch-up
          policy and the late-run window in plain words, BEFORE the access
          ask — the user decides about the schedule, then about access. */}
      {view.scheduleLines.length > 0 && (
        <div>
          <h2 className="section-title">Schedule</h2>
          <div className="approval-permissions">
            {view.scheduleLines.map((line) => (
              <p key={line}>{line}</p>
            ))}
            {doc.trigger !== undefined && doc.trigger.earlyCheck !== false && <EarlyCheckSwitch workflowId={workflowId} />}
          </div>
        </div>
      )}

      {googleLines.length > 0 && (
        <div className="notice notice--warn" data-google-approval>
          <p>{APPROVAL_GOOGLE_LINE}</p>
          {googleLines.map((line) => (
            <p key={line}>{line}</p>
          ))}
          <p>{WHEN_ROWS_ARE_ADDED}</p>
        </div>
      )}
      {untestedPaths.length > 0 && (
        <p className="notice notice--warn" data-untested-paths>
          Not tested: {untestedPaths.map((name) => `“${name}”`).join(', ')}. No test run has taken {untestedPaths.length === 1 ? 'this path' : 'these paths'}, so {untestedPaths.length === 1 ? 'it' : 'they'} may still fail. You can approve anyway.
        </p>
      )}

      {/* add-readiness-check (task 4.2): the readiness gate BEFORE the
          access ask — for a gated origin (recording/ai) that is not ready,
          the report shows here and the Approve (schedule) button does not
          render at all; "Go through the checks" is the fix path. */}
      {gate !== undefined && (
        <div className="readiness-gate" role="note">
          <p className="notice notice--warn">
            You can approve this workflow once it has passed these checks.
          </p>
          {gate.report !== undefined && <ReadinessItemsList items={gate.report.items} />}
          {onOpenReadiness !== undefined && (
            <div className="actions">
              <button type="button" className="btn btn--primary" onClick={onOpenReadiness}>
                Go through the checks
              </button>
            </div>
          )}
        </div>
      )}

      {view.memoryLines.length > 0 && (
        <>
          <h2 className="section-title">What it remembers</h2>
          <ul className="approval-memory">
            {view.memoryLines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </>
      )}

      <h2 className="section-title">Access</h2>
      <div className="approval-permissions">
        <p>{view.accessLine}</p>
        {view.downloadsLine !== null && <p>{view.downloadsLine}</p>}
        {/* add-email-file-attachments (task 3.4) + add-billing (task 4.2):
            the attach disclosure — the file passes through the server to the
            user's email — and, while the cached entitlements say the plan
            lacks attachments, the prompt that says emailing the file needs
            Solo. The step itself still runs locally; only the email/upload
            needs the plan. */}
        {view.attachmentLine !== null && <p>{view.attachmentLine}</p>}
        {view.attachmentLine !== null && planPrompt(planState, 'attachments') !== null && (
          <p className="notice notice--warn" role="note" data-plan-prompt="attachments">
            {planPrompt(planState, 'attachments')?.text}
            {planPrompt(planState, 'attachments')?.url !== null && (
              <>
                {' '}
                <a href={planPrompt(planState, 'attachments')?.url ?? undefined} target="_blank" rel="noreferrer">
                  {UPGRADE_LINK_LABEL}
                </a>
              </>
            )}
          </p>
        )}
        {/* add-watch-workflows (task 3.3): the includeChanges disclosure —
            the changed lines leave the device only by choice. add-billing
            (task 4.2): while the cached entitlements say the plan lacks
            Watch change lines, the prompt renders under the choice; the
            notice still sends with the count only. */}
        {view.changeLinesLine !== null && <p>{view.changeLinesLine}</p>}
        {view.changeLinesLine !== null && planPrompt(planState, 'watchEmails') !== null && (
          <p className="notice notice--warn" role="note" data-plan-prompt="watchEmails">
            {planPrompt(planState, 'watchEmails')?.text}
            {planPrompt(planState, 'watchEmails')?.url !== null && (
              <>
                {' '}
                <a href={planPrompt(planState, 'watchEmails')?.url ?? undefined} target="_blank" rel="noreferrer">
                  {UPGRADE_LINK_LABEL}
                </a>
              </>
            )}
          </p>
        )}
        {plan.needsRequest && (
          <p className="muted">Chrome will ask you to confirm this access when you approve.</p>
        )}
      </div>

      {message !== null && (
        <p className={`notice notice--${message.kind}`} role="status">
          {message.text}
        </p>
      )}

      {/* Task 5.2: the current owning device is named BEFORE the approve
          button — the move happens on approval and the other device is
          told at its next contact. */}
      {ownerWarning !== null && (
        <p className="notice notice--warn" role="alert">
          {ownerWarning}
        </p>
      )}

      {/* add-ratings-and-autonomy (task 4.1): the saved-test-case gate —
          the version replays read-only against every active case before
          this screen allows approval; it applies to fresh approvals AND
          restore-driven ones (task 4.2's approval-screen half). */}
      <VersionGateSection workflowId={workflowId} version={version} onCanApprove={setGateCanApprove} />

      {howOften && <HowOften workflowId={workflowId} name={doc.name} onDone={onDone} />}

      <div className="actions">
        {/* Task 4.2: the approve click IS the schedule request — withheld
            entirely while the readiness gate blocks this version. Task 4.1
            (add-ratings-and-autonomy): DISABLED while the version gate has
            not passed — the section names the reason under the button. */}
        {gate === undefined && (
          <button
            type="button"
            className="btn btn--primary"
            onClick={onApprove}
            disabled={flow.phase !== 'pending' || !gateCanApprove}
          >
            Approve{plan.needsRequest ? ' and grant access' : ''}
          </button>
        )}
        <button type="button" className="btn" onClick={onDecline} disabled={flow.phase !== 'pending'}>
          Decline
        </button>
        {terminal && (
          <button type="button" className="btn" onClick={onDone}>
            Done
          </button>
        )}
      </div>
      {terminal && <p className="muted">The version stays unscheduled until it is approved.</p>}
    </section>
  )
}
