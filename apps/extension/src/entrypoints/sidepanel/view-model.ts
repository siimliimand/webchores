/**
 * Pure view models for the side panel (task 4.12): `StatusSnapshot` → the
 * rows and sections the components render.
 *
 * No react, no `chrome.*`, no messaging — every mapping is a function of its
 * inputs (relative times take `now` as an argument) so vitest can pin
 * formatting and ordering in plain Node. Component correctness lands in e2e
 * later; these modules must stay import-safe without a browser runtime.
 */

import { nextOccurrence, type ScheduleTrigger } from '@bwa/workflow-schema'
import { scheduleWords } from '../../lib/scheduleChoice'
import { DOWNLOAD_SUBFOLDER } from '../../adapter/downloadsHooks'
import type { RunState, StepLogEntry } from '@bwa/interpreter'
import { describeChange, diffWorkflows, isWarningChange, type WorkflowChange, type WorkflowDocument } from '@bwa/workflow-schema'
import { deriveBadge, type BadgeKind } from '../../lib/badge'
import type { DeviceNotice, RecorderListRow, SignInRequestStatus, StatusSnapshot, WorkflowStatusEntry } from '../../lib/protocol'
import type { AwaySummary, AwaySummaryItem, AutonomyEvent, CaseReplayResult, ChangeLogKind, DevFlags, QueueEntry, RatingRecord, RunRecord, TestCaseRecord, WorkflowRecord } from '../../lib/stores'

/* ------------------------------------------------------------------ */
/* Workflow list rows (task 4.12)                                      */
/* ------------------------------------------------------------------ */

export type VersionBadgeKind = 'approved' | 'scheduled' | 'active'

/** One version of one workflow, as the list renders it (newest first). */
export interface VersionRow {
  version: number
  approved: boolean
  scheduled: boolean
  active: boolean
  /** Chips to render, in display order: active, scheduled, approved. */
  badges: VersionBadgeKind[]
}

/** "Last run" line for one workflow, e.g. "Succeeded · 5 min ago". */
export interface LastRunView {
  status: RunState['status']
  statusLabel: string
  whenLabel: string
  /**
   * add-ratings-and-autonomy (task 3.1): the run's id, so the last-run
   * line carries its Flag action. OPTIONAL (additive-field convention) so
   * older LastRunView literals keep compiling.
   */
  runId?: string
  /** What came of it, in plain words: where the file is, or why it failed. */
  detail?: string
}

/** "Runs by itself every day at 09:00. Next: Fri, 1 Jan, 09:00." */
function scheduleText(trigger: ScheduleTrigger, workflowId: string, now: Date): string {
  const next = nextOccurrence(trigger, workflowId, now)
  if (next === null) return `${scheduleWords(trigger)}.`
  const when = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: trigger.timezone }).format(next.dueTime)
  return `${scheduleWords(trigger)}. Next: ${when}.`
}

/** What a run of this workflow is doing at this moment. */
export interface RunNowView {
  /** `waiting` = it needs the user. */
  kind: 'running' | 'queued' | 'waiting'
  text: string
}

export interface WorkflowRow {
  workflowId: string
  name: string
  versions: VersionRow[]
  /** Highest version without an approval record; null when all approved. */
  newestUnapprovedVersion: number | null
  lastRun: LastRunView | null
  /** The active version's trigger and what it means in words, when it runs by itself. */
  schedule?: { trigger: ScheduleTrigger; text: string }
  /** The longest single pause of the active version's repeats, in seconds. */
  longestPauseSeconds?: number
  /** Present while a run of this workflow is queued, running or waiting. */
  runNow?: RunNowView
  /**
   * Task 3.3 (design decision 7): the schedule is paused after a
   * `pause_and_notify` failure — the row renders the paused state and a
   * Resume action.
   */
  schedulePaused: boolean
  /** Task 6.1: true when success notices are turned ON for this workflow. */
  successNotices: boolean
  /**
   * add-email-file-attachments (task 3.3): present ONLY when the device is
   * unpaired and this workflow's active version attaches a file — the exact
   * line the row renders, saying why the file will not be emailed (no
   * paired account) and where it is (the Downloads folder). Built from the
   * snapshot's additive `unpairedAttachment` field.
   */
  attachmentHint?: string
  /**
   * add-watch-workflows (task 3.4): present ONLY for a workflow whose
   * device store holds a committed Watch check — the row's Watch block:
   * when the baseline was saved, when the last check ran, and the most
   * recent check's new items. Everything here is read from the DEVICE's
   * watch store (chrome.storage.local), never from the server.
   */
  watch?: WatchRowView
  /**
   * add-ratings-and-autonomy: the workflow's autonomy LEVEL, RAW — the UI
   * maps it to a label with `autonomyLabel` (0 draft / 2 automatic with
   * review / 3 quiet). OPTIONAL (additive-field convention) so older row
   * literals keep compiling.
   */
  level?: number
  /**
   * add-ratings-and-autonomy (task 3.1): the open "rate this run" prompt,
   * passed through from the snapshot entry — the row renders the rating
   * sheet's entry point for that run. OPTIONAL, same convention.
   */
  ratingRequest?: { runId: string; reason: 'trial-run' | 'flagged' }
}

/**
 * The autonomy ladder's plain words (add-ratings-and-autonomy, tasks
 * 5.3/6.1): 0 → 'On trial', 2 → 'Automatic', 3 → 'Quiet'. Anything the ladder
 * does not know (undefined on an older snapshot literal, the reserved 1, an
 * out-of-range number) falls back to the neutral 'Autonomy' — the UI never
 * invents a level it was not given.
 */
export function autonomyLabel(level: number | undefined): string {
  // Not "Draft": the workflow is approved and works; only its notices differ.
  if (level === 0) return 'On trial'
  if (level === 2) return 'Automatic'
  if (level === 3) return 'Quiet'
  return 'Autonomy'
}

/** The Watch block one workflow row renders (add-watch-workflows task 3.4). */
export interface WatchRowView {
  /** "Baseline saved 3 d ago" — when the current fingerprint's baseline was saved. */
  baselineLabel: string | null
  /** "Last checked 5 min ago" — the last committed check. */
  lastCheckLabel: string | null
  /** The latest check's new item texts, already capped by the store. */
  latestNewItems: string[]
  /** When those items were found (drives the list's caption). */
  latestNewLabel: string | null
}

const STATUS_LABELS: Record<RunState['status'], string> = {
  queued: 'Queued',
  running: 'Running',
  'sign-in-requested': 'Waiting for sign-in',
  'ask-human': 'Waiting for your answer',
  succeeded: 'Succeeded',
  'failed-and-notified': 'Failed',
  'expired-missed': 'Missed',
  'skipped-duplicate': 'Skipped (duplicate)',
  // Task 2.1 (add-offline-aware-scheduling): superseded by a newer missed
  // occurrence under the `latest` catch-up policy — deliberately NOT called
  // a duplicate (design decision 6: reports must not rename a deliberate
  // skip into a duplicate).
  'skipped-superseded': 'Superseded',
  'stopped-by-user': 'Stopped by you',
}

/** One shared clock makes every label in a panel refresh consistent. */
export function formatRelativeTime(iso: string, now: Date): string {
  const then = Date.parse(iso)
  if (Number.isNaN(then)) return 'unknown time'
  const deltaMs = now.getTime() - then
  if (deltaMs < 45_000) return 'just now'
  const minutes = Math.round(deltaMs / 60_000)
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(deltaMs / 3_600_000)
  if (hours < 24) return `${hours} h ago`
  return `${Math.round(deltaMs / 86_400_000)} d ago`
}

export function statusLabel(status: RunState['status']): string {
  return STATUS_LABELS[status]
}

function toVersionRow(entry: WorkflowStatusEntry['versions'][number]): VersionRow {
  const badges: VersionBadgeKind[] = []
  if (entry.active) badges.push('active')
  if (entry.scheduled) badges.push('scheduled')
  if (entry.approved) badges.push('approved')
  return {
    version: entry.version,
    approved: entry.approved,
    scheduled: entry.scheduled,
    active: entry.active,
    badges,
  }
}

function toLastRunView(record: RunRecord, now: Date): LastRunView {
  return {
    status: record.state.status,
    statusLabel: statusLabel(record.state.status),
    whenLabel: formatRelativeTime(record.recordedAt, now),
    // add-ratings-and-autonomy (task 3.1): the Flag action on the last-run
    // line needs the run's id.
    runId: record.runId,
    ...lastRunDetail(record.state),
  }
}

function lastRunDetail(state: RunState): { detail?: string } {
  if (state.status === 'failed-and-notified' && state.failure !== undefined) return { detail: state.failure.message }
  if (state.status !== 'succeeded') return {}
  const files = (state.log ?? []).filter((entry) => entry.captureMethod !== undefined).length
  if (files === 0) return {}
  return { detail: `${files === 1 ? 'The file is' : `${files} files are`} in your Downloads folder, under “${DOWNLOAD_SUBFOLDER}”.` }
}

/** The workflow's run under way, if any: the one running first, then waiting, then queued. */
export function toRunNowView(snapshot: StatusSnapshot, workflowId: string): RunNowView | undefined {
  const active = snapshot.activeRun
  if (active !== null && active.workflowId === workflowId) {
    return { kind: 'running', text: `Running now, in its own window — step ${active.stepIndex + 1}.` }
  }
  const waiting = snapshot.waitingRuns.find((run) => run.workflowId === workflowId)
  if (waiting !== undefined) {
    return {
      kind: 'waiting',
      text: waiting.waiting?.message ?? (waiting.status === 'sign-in-requested' ? 'Waiting for you to sign in.' : 'Waiting for your answer.'),
    }
  }
  if (snapshot.queuedRuns.some((run) => run.workflowId === workflowId)) {
    return { kind: 'queued', text: snapshot.held ? 'Waiting: everything is stopped.' : 'Waiting to start…' }
  }
  return undefined
}

/**
 * The Watch block's labels for one workflow row (task 3.4): pure over the
 * snapshot's additive `watch` field + the shared clock, so vitest pins the
 * wording. Undefined when the device holds no committed check for the
 * workflow (nothing watched yet, or a fetch workflow).
 */
function toWatchRowView(watch: WorkflowStatusEntry['watch'] | undefined, now: Date): WatchRowView | undefined {
  if (watch === undefined) return undefined
  return {
    baselineLabel: watch.baselineAt !== undefined ? `Baseline saved ${formatRelativeTime(watch.baselineAt, now)}` : null,
    lastCheckLabel: watch.lastCheckAt !== undefined ? `Last checked ${formatRelativeTime(watch.lastCheckAt, now)}` : null,
    latestNewItems: watch.latestNewItems ?? [],
    latestNewLabel: watch.latestNewAt !== undefined ? formatRelativeTime(watch.latestNewAt, now) : null,
  }
}

function toWorkflowRow(entry: WorkflowStatusEntry, lastRun: RunRecord | undefined, now: Date): WorkflowRow {
  // Newest first so the version list reads top-down and the newest
  // unapproved version (the one "Approve" opens) is the first hit.
  const versions = [...entry.versions].sort((a, b) => b.version - a.version).map(toVersionRow)
  const newestUnapproved = versions.find((version) => !version.approved)
  const watch = toWatchRowView(entry.watch, now)
  return {
    workflowId: entry.id,
    name: entry.name,
    versions,
    newestUnapprovedVersion: newestUnapproved === undefined ? null : newestUnapproved.version,
    lastRun: lastRun === undefined ? null : toLastRunView(lastRun, now),
    schedulePaused: entry.schedulePaused === true,
    ...(entry.longestPauseSeconds !== undefined ? { longestPauseSeconds: entry.longestPauseSeconds } : {}),
    ...(entry.trigger !== undefined ? { schedule: { trigger: entry.trigger, text: scheduleText(entry.trigger, entry.id, now) } } : {}),
    successNotices: entry.successNotices === true,
    // add-email-file-attachments (task 3.3): the pinned wording — it names
    // the saved file when a run log carried the skip note, else "the file".
    ...(entry.unpairedAttachment !== undefined
      ? {
          attachmentHint: `Attachments need a paired account — pair this device to get "${
            entry.unpairedAttachment.filename ?? 'the file'
          }" by email; it is saved in your Downloads folder.`,
        }
      : {}),
    // add-watch-workflows (task 3.4): the row's Watch block, straight from
    // the device's watch store (via the snapshot's additive field).
    ...(watch !== undefined ? { watch } : {}),
    // add-ratings-and-autonomy: the raw level + the open rating request,
    // passed through from the snapshot's additive fields.
    ...(entry.level !== undefined ? { level: entry.level } : {}),
    ...(entry.ratingRequest !== undefined ? { ratingRequest: entry.ratingRequest } : {}),
  }
}

/** Rows for the workflow list, sorted by name (then id) for stable display. */
export function toWorkflowRows(snapshot: StatusSnapshot, now: Date): WorkflowRow[] {
  return snapshot.workflows
    .map((entry) => {
      const runNow = toRunNowView(snapshot, entry.id)
      return { ...toWorkflowRow(entry, snapshot.lastRunPerWorkflow[entry.id], now), ...(runNow !== undefined ? { runNow } : {}) }
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.workflowId.localeCompare(b.workflowId))
}

/* ------------------------------------------------------------------ */
/* Status sections (task 4.12)                                         */
/* ------------------------------------------------------------------ */

export interface ActiveRunView {
  runId: string
  workflowName: string
  status: RunState['status']
  /** 1-based step the run is on (`RunState.stepIndex` is the NEXT step). */
  stepNumber: number
  /**
   * Total steps when known; always null in v1 — the status snapshot does not
   * carry the workflow document, so the panel renders "Step N" without a total.
   */
  stepTotal: number | null
  /**
   * add-nested-repeats-pauses-and-live-rows: the run is in a planned pause. `until` is when it goes on,
   * `itemsDone` how many items of the outer repeat are done.
   */
  pausing?: { until: string; itemsDone: number }
}

export interface PendingQuestionView {
  runId: string
  /**
   * The run's workflow id (add-repair-flow task 3.5): the repair row's
   * Repair action navigates with it. OPTIONAL (additive-field convention)
   * so older view literals keep compiling.
   */
  workflowId?: string
  workflowName: string
  /** `ask-human` renders as a question; `sign-in-requested` as "needs sign-in"; a page-changed wait as a repair row. */
  kind: 'question' | 'sign-in' | 'repair'
  message: string
  /**
   * The run's primary site, when the snapshot can name it (task 6.2);
   * null when the workflow has no recorded approval origins to read.
   */
  site: string | null
  /**
   * True when this run's site has an OPEN sign-in request in the snapshot —
   * the run is joined to it (task 6.2). Only meaningful for `sign-in` kind;
   * always false for plain questions and repair rows.
   */
  joinedRequest: boolean
  /**
   * add-repair-flow (tasks 3.5/3.6): the classified page-changed failure
   * kind, when the snapshot's run state carries it — the row names the
   * failure the way the repair view's header will. Absent = the generic
   * "a step no longer matches the page" line.
   */
  repairKind?: 'not-found' | 'ambiguous' | 'list-missing'
  /** The failed step's id, when the wait names one (the row's muted detail line). */
  repairStepId?: string
}

export interface QueuedRunView {
  runId: string
  workflowName: string
  trigger: QueueEntry['trigger']
  enqueuedLabel: string
}

function resolveName(snapshot: StatusSnapshot, workflowId: string): string {
  const entry = snapshot.workflows.find((candidate) => candidate.id === workflowId)
  return entry?.name ?? workflowId
}

export function toActiveRunView(snapshot: StatusSnapshot): ActiveRunView | null {
  const run = snapshot.activeRun
  if (run === null) return null
  return {
    runId: run.runId,
    workflowName: resolveName(snapshot, run.workflowId),
    status: run.status,
    stepNumber: run.stepIndex + 1,
    stepTotal: null,
    ...(run.pause !== undefined && Date.parse(run.pause.until) > Date.now() ? { pausing: { until: run.pause.until, itemsDone: run.progress?.done.length ?? 0 } } : {}),
  }
}

/** "Pausing until 1 January, 14:05 — 87 items done". */
export function describePausing(pausing: { until: string; itemsDone: number }, locale?: string): string {
  const at = new Date(pausing.until)
  const when = at.toLocaleString(locale, { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })
  return `Pausing until ${when} — ${pausing.itemsDone} item${pausing.itemsDone === 1 ? '' : 's'} done`
}

/**
 * Ask-human waits and sign-in waits, in the snapshot's waiting order.
 *
 * `siteByWorkflow` (task 6.2) maps workflow id → primary site — build it
 * with `toSiteByWorkflow` from the same snapshot. Runs whose site is open
 * for sign-in are marked `joinedRequest: true` so the panel can say so.
 */
export function toPendingQuestions(snapshot: StatusSnapshot, siteByWorkflow: Record<string, string> = {}): PendingQuestionView[] {
  const openSites = new Set(snapshot.signInRequests.map((request) => request.site))
  return snapshot.waitingRuns.map((run) => {
    const workflowName = resolveName(snapshot, run.workflowId)
    const site = siteByWorkflow[run.workflowId] ?? null
    if (run.status === 'sign-in-requested') {
      return {
        runId: run.runId,
        workflowId: run.workflowId,
        workflowName,
        kind: 'sign-in',
        message: run.waiting?.message ?? `Sign in to ${workflowName} so the run can continue.`,
        site,
        joinedRequest: site !== null && openSites.has(site),
      }
    }
    // add-repair-flow (tasks 3.5/3.6): a page-changed wait is a REPAIR row —
    // the offer's kind + failed step travel when the snapshot carries them
    // (a `list-missing` watch failure is the same row, task 3.6).
    if (run.status === 'ask-human' && run.waiting?.reason === 'page-changed') {
      return {
        runId: run.runId,
        workflowId: run.workflowId,
        workflowName,
        kind: 'repair',
        message: run.waiting.message ?? 'A step no longer matches the page — the run waits for a repair.',
        site,
        joinedRequest: false,
        ...(run.failure?.pageChanged !== undefined ? { repairKind: run.failure.pageChanged } : {}),
        ...(run.waiting.stepId !== undefined && run.waiting.stepId !== '' ? { repairStepId: run.waiting.stepId } : {}),
      }
    }
    return {
      runId: run.runId,
      workflowId: run.workflowId,
      workflowName,
      kind: 'question',
      message: run.waiting?.message ?? 'The workflow has a question for you.',
      site,
      joinedRequest: false,
    }
  })
}

/** Queued runs in arrival order (array order = FIFO, stores.ts contract). */
export function toQueuedRuns(snapshot: StatusSnapshot, now: Date): QueuedRunView[] {
  return snapshot.queuedRuns.map((entry) => ({
    runId: entry.runId,
    workflowName: resolveName(snapshot, entry.workflowId),
    trigger: entry.trigger,
    enqueuedLabel: formatRelativeTime(entry.enqueuedAt, now),
  }))
}

/* ------------------------------------------------------------------ */
/* Sign-in requests (tasks 6.2 / 6.3)                                  */
/* ------------------------------------------------------------------ */

/**
 * What raised a request, in the panel's words. `early-check` is the daily
 * session check (spec: "An early check warns before runs are due") — the
 * user is likely at the computer when it fires, so the wording says when.
 */
const SOURCE_LABELS: Record<SignInRequestStatus['source'], string> = {
  run: 'raised by a run',
  'early-check': 'raised by the morning session check',
}

/** One open sign-in request, as one row renders it. */
export interface SignInRequestRow {
  site: string
  openedAtLabel: string
  /** Waiting runs joined to this request right now. */
  waitingRunCount: number
  sourceLabel: string
  /**
   * The waiting runs joined to this request (add-waiting-run-stop task 2.1):
   * one Stop action renders per run, so a shared-site request can be
   * answered run by run. Snapshot order.
   */
  runs: SignInRequestRunRow[]
}

/** One waiting run inside a sign-in request, as its Stop row renders it. */
export interface SignInRequestRunRow {
  runId: string
  workflowName: string
}

export interface SignInRequestsView {
  /**
   * True when TWO OR MORE requests are open: the panel renders ONE grouped
   * card listing every site (spec "Several sites grouped"), not one card
   * per site. Exactly one open request renders as a single card.
   */
  grouped: boolean
  /** The card's heading ("2 sites need you to sign in"). */
  heading: string
  /** Oldest first — the order the rows render in. */
  sites: SignInRequestRow[]
}

/**
 * The open sign-in requests as the section renders them (task 6.2): oldest
 * first regardless of the snapshot's array order (ties keep that order —
 * Array.sort is stable), grouped as soon as two are open, relative times on
 * the shared panel clock. `runsBySite` (add-waiting-run-stop task 2.1) maps
 * each site to its joined waiting runs — build it with `toWaitingRunsBySite`
 * from the same snapshot; rows without an entry render no run rows. No
 * browser, no react — plain Node-testable.
 */
export function toSignInRequestRows(requests: SignInRequestStatus[], now: Date, runsBySite: Record<string, SignInRequestRunRow[]> = {}): SignInRequestsView {
  const sites = [...requests]
    .map((request, index) => ({ request, index, openedMs: Date.parse(request.openedAt) }))
    .sort((a, b) => {
      const aMs = Number.isNaN(a.openedMs) ? 0 : a.openedMs
      const bMs = Number.isNaN(b.openedMs) ? 0 : b.openedMs
      return aMs - bMs || a.index - b.index
    })
    .map(({ request }) => ({
      site: request.site,
      openedAtLabel: formatRelativeTime(request.openedAt, now),
      waitingRunCount: request.waitingRunCount,
      sourceLabel: SOURCE_LABELS[request.source],
      runs: runsBySite[request.site] ?? [],
    }))
  return {
    grouped: sites.length >= 2,
    heading:
      sites.length === 0
        ? 'No sign-in requests.'
        : sites.length === 1
          ? `Sign in to ${sites[0]?.site ?? ''}`
          : `${sites.length} sites need you to sign in`,
    sites,
  }
}

/**
 * The sign-in-waiting runs joined to each open request, keyed by site
 * (add-waiting-run-stop task 2.1): a run in `sign-in-requested` belongs to
 * its workflow's primary site (the same rule the host's `primarySiteOf`
 * applies, read here from the snapshot's approval origins). Runs whose site
 * cannot be named have no request to join — skipped.
 */
export function toWaitingRunsBySite(snapshot: StatusSnapshot): Record<string, SignInRequestRunRow[]> {
  const siteByWorkflow = toSiteByWorkflow(snapshot)
  const bySite: Record<string, SignInRequestRunRow[]> = {}
  for (const run of snapshot.waitingRuns) {
    if (run.status !== 'sign-in-requested') continue
    const site = siteByWorkflow[run.workflowId]
    if (site === undefined) continue
    const row: SignInRequestRunRow = { runId: run.runId, workflowName: resolveName(snapshot, run.workflowId) }
    const existing = bySite[site]
    if (existing === undefined) bySite[site] = [row]
    else existing.push(row)
  }
  return bySite
}

/**
 * The match pattern's domain part: `http://*.domain/*`, `https://*.domain/*`
 * or the legacy `*://*.domain/*` → `domain`; anything else yields null.
 */
function siteFromOrigin(origin: string): string | null {
  const match = /^(?:https?|\*):\/\/\*\.(.+?)\/\*$/.exec(origin)
  const site = match === null ? null : (match[1] ?? null)
  return site !== null && site !== '' ? site : null
}

/**
 * The approval record keeps the document's domain order — the first declared
 * domain's patterns come first (`computeApprovalRequest` emits one per-scheme
 * pair per domain) — and a workflow's primary site is its FIRST declared
 * domain, the same rule the host's `primarySiteOf` applies. So the snapshot's
 * approval origins name the site a waiting run belongs to, even though the
 * snapshot carries no documents.
 */
function primarySiteOfEntry(entry: WorkflowStatusEntry): string | null {
  const active = entry.versions.find((version) => version.active)
  const newest = [...entry.versions].sort((a, b) => b.version - a.version)[0]
  const origin = (active ?? newest)?.requestedOrigins[0]
  return typeof origin === 'string' ? siteFromOrigin(origin) : null
}

/** workflowId → primary site for every workflow the snapshot can name. */
export function toSiteByWorkflow(snapshot: StatusSnapshot): Record<string, string> {
  const sites: Record<string, string> = {}
  for (const entry of snapshot.workflows) {
    const site = primarySiteOfEntry(entry)
    if (site !== null) sites[entry.id] = site
  }
  return sites
}

/* ------------------------------------------------------------------ */
/* Device notices (tasks 3.3 / 5.2)                                     */
/* ------------------------------------------------------------------ */

/**
 * One device notice as the notices card renders it: the honest sentence the
 * device wrote when a schedule was paused (a `pause_and_notify` failure),
 * withdrawn (ownership moved to another device), healed by a self-applied
 * repair, or paused by chronic repair failures (add-repair-flow task
 * 3.2/3.4), with a relative "when".
 */
export interface DeviceNoticeRow {
  id: string
  kind: 'withdrawn' | 'schedule-paused' | 'repair-applied' | 'repair-exhausted' | 'connector-draft-invalid'
  workflowId: string
  workflowName: string
  text: string
  whenLabel: string
}

/**
 * The notice card's kind label + style (add-repair-flow task 3.2/3.4
 * extended the notice vocabulary; the render branch follows minimally):
 * withdrawals, the chronic pause and the rejected chat draft warn, the
 * self-healed notice and the ordinary pause stay informational.
 */
export function noticeStyle(kind: DeviceNoticeRow['kind']): { label: string; warn: boolean } {
  switch (kind) {
    case 'withdrawn':
      return { label: 'Schedule moved', warn: true }
    case 'repair-applied':
      return { label: 'Repaired itself', warn: false }
    case 'repair-exhausted':
      return { label: 'Repairs exhausted', warn: true }
    case 'connector-draft-invalid':
      return { label: 'Chat draft not imported', warn: true }
    case 'schedule-paused':
      return { label: 'Schedule paused', warn: false }
  }
}

export function toDeviceNoticeRows(notices: DeviceNotice[] | undefined, now: Date): DeviceNoticeRow[] {
  return (notices ?? []).map((notice) => ({
    id: notice.id,
    kind: notice.kind,
    workflowId: notice.workflowId,
    workflowName: notice.workflowName,
    text: notice.text,
    whenLabel: formatRelativeTime(notice.at, now),
  }))
}

/* ------------------------------------------------------------------ */
/* Badge strip (task 4.12)                                             */
/* ------------------------------------------------------------------ */

const BADGE_KIND_LABELS: Record<BadgeKind, string> = {
  idle: 'Idle',
  running: 'Running',
  'needs-signin': 'Needs sign-in',
  away: 'Away summary',
  'needs-attention': 'Needs attention',
}

export interface BadgeChip {
  kind: BadgeKind
  label: string
  text: string | null
  color: string | null
  title: string
}

/**
 * The strip mirrors the toolbar badge: the kind is re-derived with the same
 * pure function the background uses (`deriveBadge`, lib/badge.ts); the text,
 * colour and title come from `snapshot.badge` when the background reported
 * them, falling back to the derivation for idle (nulls).
 */
export function toBadgeChip(snapshot: StatusSnapshot): BadgeChip {
  const derived = deriveBadge({
    held: snapshot.held,
    activeRun: snapshot.activeRun,
    waitingRuns: snapshot.waitingRuns,
    openSignInRequests: snapshot.signInRequests.length,
    awayUnseen: snapshot.awaySummary !== null && !snapshot.awaySummary.seen,
  })
  const label = BADGE_KIND_LABELS[derived.kind]
  const state = derived.state
  return {
    kind: derived.kind,
    label,
    text: snapshot.badge.text ?? state.text,
    color: snapshot.badge.color ?? state.color,
    title: snapshot.badge.title ?? state.title ?? label,
  }
}

/* ------------------------------------------------------------------ */
/* Away summary (task 2.3 of add-offline-aware-scheduling)             */
/* ------------------------------------------------------------------ */

/** The plain words per away item kind ("Y skipped as superseded", design decision 5). */
const AWAY_KIND_LABELS: Record<AwaySummaryItem['kind'], string> = {
  'ran-late': 'ran late',
  superseded: 'skipped as superseded',
  expired: 'expired',
}

/** One processed missed occurrence, as an away-summary row renders it. */
export interface AwayItemView {
  kind: AwaySummaryItem['kind']
  kindLabel: string
  runId: string
  workflowName: string
  /** The occurrence's due time, relative to the shared panel clock. */
  dueLabel: string
}

export interface AwaySummaryView {
  /** The three counts, display order: ran late, superseded, expired. */
  counts: Array<{ label: string; count: number }>
  /** e.g. "2 ran late · 1 skipped as superseded · 0 expired". */
  countsLabel: string
  /** The item rows, in the summary's (processing) order. */
  items: AwayItemView[]
}

/**
 * The away summary as the card renders it (task 2.3): the three counts plus
 * one row per processed occurrence. Pure over the stored summary — the card
 * itself is only a renderer, so the whole away feature stays panel-side and
 * works unpaired.
 */
export function toAwaySummaryView(summary: AwaySummary, now: Date): AwaySummaryView {
  const counts = (['ran-late', 'superseded', 'expired'] as const).map((kind) => ({
    label: AWAY_KIND_LABELS[kind],
    count: summary.items.filter((item) => item.kind === kind).length,
  }))
  return {
    counts,
    countsLabel: counts.map((entry) => `${entry.count} ${entry.label}`).join(' · '),
    items: summary.items.map((item) => ({
      kind: item.kind,
      kindLabel: AWAY_KIND_LABELS[item.kind],
      runId: item.runId,
      workflowName: item.workflowName,
      dueLabel: formatRelativeTime(item.dueTimeIso, now),
    })),
  }
}

/* ------------------------------------------------------------------ */
/* Export rows (task 1.3 of add-store-thin-build)                      */
/* ------------------------------------------------------------------ */

/**
 * One workflow as the export control offers it (task 1.3): the version the
 * export writes is the row's ACTIVE version — the one runs execute — and
 * when none is active (a fresh import, a declined approval) the NEWEST
 * version exports instead, so an unapproved draft is still portable.
 */
export interface ExportWorkflowRowView {
  workflowId: string
  name: string
  /** The version the export writes: the active one, else the newest. */
  version: number
}

/**
 * The export control's rows from the workflow rows (task 1.3). Rows carry
 * their versions sorted newest first (`toWorkflowRows`), so the newest is
 * index 0; rows without a version at all are skipped (nothing to export).
 */
export function toExportWorkflowRows(rows: WorkflowRow[]): ExportWorkflowRowView[] {
  const out: ExportWorkflowRowView[] = []
  for (const row of rows) {
    const version = row.versions.find((candidate) => candidate.active) ?? row.versions[0]
    if (version !== undefined) out.push({ workflowId: row.workflowId, name: row.name, version: version.version })
  }
  return out
}

/* ------------------------------------------------------------------ */
/* Recorder views (add-recorder tasks 2.1 / 4.x)                        */
/* ------------------------------------------------------------------ */

/**
 * The live recording session, as RecordSection renders it (task 2.1). The
 * `recorderSession` field is part of the status snapshot (lib/protocol.ts);
 * null = idle. The suspended wording is the contract's: "Capture paused —
 * the portal is showing a sign-in page".
 */
export function toRecorderSessionView(snapshot: StatusSnapshot | null): RecorderSessionView | null {
  const session = snapshot?.recorderSession ?? null
  if (session === null) return null
  return {
    workflowId: session.workflowId,
    name: session.name,
    origin: session.origin,
    stepCount: session.stepCount,
    suspended: session.status === 'suspended-sign-in',
    statusLabel: session.status === 'suspended-sign-in' ? RECORDER_SUSPENDED_LABEL : 'Recording…',
  }
}

/** The dictated suspended-session wording (design decision 10's UI half). */
export const RECORDER_SUSPENDED_LABEL = 'Capture paused — the portal is showing a sign-in page'

export interface RecorderSessionView {
  workflowId: string
  name: string
  origin: string
  stepCount: number
  /** True while capture is suspended on a sign-in page. */
  suspended: boolean
  statusLabel: string
}

/** The inspect view + the workflow-list delete action are pilot tooling (task 4.4). */
export function isRecorderInspectEnabled(flags: DevFlags | null | undefined): boolean {
  return flags?.recorderInspect === true
}

/**
 * True when a run record (or queue entry) carries the additive `replay`
 * flag (host/replay.ts module augmentation — visible program-wide): such
 * runs are labelled "replay" in the panel (task 4.1 report part).
 */
export function isReplayRun(record: RunRecord | QueueEntry | undefined): boolean {
  const state = record === undefined ? undefined : ('state' in record ? record.state : record)
  return state?.replay === true
}

/** One recording, as a RecordingsSection row renders it (task 4.5 list part). */
export interface RecordingRowView {
  workflowId: string
  name: string
  capturedAt: string
  capturedLabel: string
  stepCount: number
  domains: string[]
  signInSuspended: boolean
  hasDraft: boolean
  guided: boolean
}

/** Rows for the recordings list, newest capture first (ties keep input order). */
export function toRecordingRows(recordings: RecorderListRow[], now: Date): RecordingRowView[] {
  return recordings
    .map((recording, index) => ({ recording, index, capturedMs: Date.parse(recording.capturedAt) }))
    .sort((a, b) => {
      const aMs = Number.isNaN(a.capturedMs) ? 0 : a.capturedMs
      const bMs = Number.isNaN(b.capturedMs) ? 0 : b.capturedMs
      return bMs - aMs || a.index - b.index
    })
    .map(({ recording }) => ({
      workflowId: recording.workflowId,
      name: recording.name,
      capturedAt: recording.capturedAt,
      capturedLabel: formatRelativeTime(recording.capturedAt, now),
      stepCount: recording.stepCount,
      domains: [...recording.domains],
      signInSuspended: recording.signInSuspended,
      hasDraft: recording.hasDraft,
      guided: recording.guided,
    }))
}

/** One step of a replay report (task 4.1 report part), from the run's StepLogEntry[]. */
export interface ReplayReportRow {
  stepId: string
  status: StepLogEntry['status']
  /** The locator that matched (`locatorMatched`), null when none logged. */
  locatorMatched: string | null
  /** Declared checks with their outcome, in log order. */
  checks: Array<{ check: string; passed: boolean; expected: string | null }>
  /** Fallback-locator and other warnings, verbatim. */
  warnings: string[]
}

/** The replay report's rows from a run's step log (pure, tested). */
export function toReplayReportRows(log: StepLogEntry[]): ReplayReportRow[] {
  return log.map((entry) => ({
    stepId: entry.stepId,
    status: entry.status,
    locatorMatched: entry.locatorMatched ?? null,
    checks: (entry.checkResults ?? []).map((result) => ({
      check: result.check,
      passed: result.passed,
      expected: result.expected ?? null,
    })),
    warnings: entry.warnings === undefined ? [] : [...entry.warnings],
  }))
}

/* ------------------------------------------------------------------ */
/* Version history (add-version-history-and-diff, tasks 2.1–2.3)        */
/* ------------------------------------------------------------------ */

/**
 * The LAST version approved ON THIS DEVICE (design decision 5): the max
 * `approvedAt` among the record's approvals, ties → the higher version. This
 * is the approval-screen diff's baseline — deliberately NOT "the previous
 * version number": a restored backup on a new device with no approvals must
 * show no diff, only the full view. Keys are Number()-ed first (JSON storage
 * serialises numeric keys to strings — the stores.ts header caveat).
 */
export function lastApprovedVersionOf(record: WorkflowRecord): number | undefined {
  let best: { version: number; approvedAtMs: number } | undefined
  for (const key of Object.keys(record.approvals)) {
    const version = Number(key)
    const approval = record.approvals[version]
    if (approval === undefined) continue
    const parsed = Date.parse(approval.approvedAt)
    // An unparseable moment can never beat a real one, but still counts as
    // "approved some time" so the tie-break stays deterministic.
    const approvedAtMs = Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed
    if (
      best === undefined ||
      approvedAtMs > best.approvedAtMs ||
      (approvedAtMs === best.approvedAtMs && version > best.version)
    ) {
      best = { version, approvedAtMs }
    }
  }
  return best?.version
}

/** One diff row of the approval screen's "What changed" section. */
export interface ApprovalDiffRow {
  change: WorkflowChange
  /** The plain-language sentence the screen renders (`describeChange`). */
  sentence: string
  /** Site additions and effect changes get the warning style. */
  warning: boolean
}

export interface ApprovalDiffView {
  baselineVersion: number
  /**
   * In `diffWorkflows` order — already risk-ordered with the warnings first
   * (schema diff design decision 3), so the screen renders it as-is.
   */
  changes: ApprovalDiffRow[]
}

/**
 * The approval screen's diff of `doc` (the NEWER document) against an
 * earlier-approved baseline: every change as a typed record plus the same
 * plain-language sentence the renderer uses, so the approval screen and the
 * history's compare view say the same thing. Pure — computed on the device
 * from two documents (the approval rule forbids server-sent text here).
 */
export function buildApprovalDiff(doc: WorkflowDocument, baseline: { version: number; doc: WorkflowDocument }): ApprovalDiffView {
  const changes = diffWorkflows(baseline.doc, doc).map((change) => ({
    change,
    sentence: describeChange(change, doc),
    warning: isWarningChange(change),
  }))
  return { baselineVersion: baseline.version, changes }
}

/**
 * The restore decision for one version (task 2.3): `'restore'` iff the
 * version has an approval record on this device — the same guard the
 * store's `restoreVersion` enforces — otherwise `'needs-approval'`, which
 * routes to the approval screen instead (spec: restoring a version never
 * approved here opens its approval screen and schedules nothing).
 */
export function planRestore(record: WorkflowRecord, version: number): 'restore' | 'needs-approval' {
  return record.approvals[version] !== undefined ? 'restore' : 'needs-approval'
}

/**
 * The approval screen's diff baseline for `version`, or undefined when
 * there is nothing to compare against: no version approved on this device
 * yet, or the newest approval IS `version` (re-approval). The doc travels
 * with the version — the status snapshot does not carry documents.
 */
export function approvalBaselineFor(record: WorkflowRecord, version: number): { version: number; doc: WorkflowDocument } | undefined {
  const baselineVersion = lastApprovedVersionOf(record)
  if (baselineVersion === undefined || baselineVersion === version) return undefined
  const doc = record.versions[baselineVersion]?.doc
  return doc === undefined ? undefined : { version: baselineVersion, doc }
}

/** One change-log entry, as a history row renders it. */
export interface ChangeLogRow {
  kind: ChangeLogKind
  detail: string | null
  whenLabel: string
}

/** One stored version, as the VersionHistory view renders it (newest first). */
export interface VersionHistoryRow {
  version: number
  /** The document's `changeNote` (the author's words), null when absent. */
  note: string | null
  approved: boolean
  active: boolean
  /** Relative approval time on the shared panel clock; null while unapproved here. */
  approvedLabel: string | null
  importedLabel: string
  /** The record's change-log entries for THIS version, in log order. */
  changes: ChangeLogRow[]
}

/**
 * The version-history rows for one workflow record (task 2.1): newest
 * version first, each with its note, approval state + relative time, and
 * the change-log entries whose `version` matches the row. Pure over the
 * record — the VersionHistory component stays a renderer.
 */
export function toVersionHistoryRows(record: WorkflowRecord, now: Date): VersionHistoryRow[] {
  const versions = Object.keys(record.versions)
    .map(Number)
    .sort((a, b) => b - a)
  return versions.map((version) => {
    const entry = record.versions[version]
    const approval = record.approvals[version]
    return {
      version,
      note: entry?.doc.changeNote ?? null,
      approved: approval !== undefined,
      active: record.activeVersion === version,
      approvedLabel: approval === undefined ? null : formatRelativeTime(approval.approvedAt, now),
      importedLabel: entry === undefined ? 'unknown time' : formatRelativeTime(entry.importedAt, now),
      changes: record.changeLog
        .filter((logEntry) => logEntry.version === version)
        .map((logEntry) => ({
          kind: logEntry.kind,
          detail: logEntry.detail ?? null,
          whenLabel: formatRelativeTime(logEntry.at, now),
        })),
    }
  })
}

/* ------------------------------------------------------------------ */
/* Rating sheet + autonomy history (add-ratings-and-autonomy tasks     */
/* 3.1 / 6.1)                                                          */
/* ------------------------------------------------------------------ */

/**
 * The ONE workflow row whose rating sheet shows when several ask at once
 * (task 3.1): the row with the most recent run wins — `lastRunByWorkflow`
 * is the snapshot's `lastRunPerWorkflow` — and ties keep the rows' order
 * (already name-sorted, so the pick is stable). Rows without a
 * ratingRequest never win. Pure over the snapshot's shapes so vitest pins
 * the "most recent" rule.
 */
export function pickRatingRequestRow(
  rows: WorkflowRow[],
  lastRunByWorkflow: StatusSnapshot['lastRunPerWorkflow'],
): WorkflowRow | undefined {
  let best: { row: WorkflowRow; atMs: number } | undefined
  for (const row of rows) {
    if (row.ratingRequest === undefined) continue
    const recordedAt = lastRunByWorkflow[row.workflowId]?.recordedAt
    const parsed = recordedAt === undefined ? Number.NaN : Date.parse(recordedAt)
    // A run the snapshot cannot date sorts OLDEST — an undated request
    // never beats a dated one, and two undated ones keep the list order.
    const atMs = Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed
    if (best === undefined || atMs > best.atMs) best = { row, atMs }
  }
  return best?.row
}

/** The data the version-history view's "Autonomy & ratings" section renders (task 6.1). */
export interface AutonomyHistoryData {
  events: AutonomyEvent[]
  ratings: RatingRecord[]
  /** Saved test cases, active AND retired — a retirement is part of the history. */
  cases: TestCaseRecord[]
  /** The cached replay verdicts for `cases` (per version). */
  caseResults: CaseReplayResult[]
}

/** The autonomy event kinds in the panel's words (the row's leading label). */
const AUTONOMY_EVENT_LABELS: Record<AutonomyEvent['kind'], string> = {
  promote: 'Promoted',
  demote: 'Demoted',
  reset: 'Reset to draft',
  'flag-demote': 'Flagged',
  'approved-version': 'New version approved',
  'site-added': 'New site — reset',
  'server-flag': 'Flagged (from the web app)',
}

/** The rating verdicts in the panel's words. */
const VERDICT_LABELS: Record<RatingRecord['verdict'], string> = {
  good: 'good',
  'needs-fix': 'needs a fix',
  wrong: 'wrong',
}

/** One interleaved "Autonomy & ratings" row, as the history view renders it. */
export interface AutonomyHistoryRow {
  /** Stable list key (kind + iso instant + source index). */
  key: string
  /** The leading label: "Promoted", "Rated", "Case retired", "Replay passed", … */
  kindLabel: string
  /** The plain sentence: what happened and why (reasons verbatim). */
  text: string
  /** Relative time on the shared panel clock. */
  whenLabel: string
  /** Sort instant (ms); exposed so tests can pin the interleaving. */
  atMs: number
}

/**
 * The "Autonomy & ratings" rows for one workflow (task 6.1): promotions,
 * demotions, resets and flags (each with its from → to level and reason),
 * the ratings (verdict + note), the case retirements (recorded reason) and
 * the per-version replay results — interleaved chronologically, NEWEST
 * first. Pure over the `get-autonomy-history` payload; unparseable instants
 * sort oldest so they never leap to the top.
 */
export function toAutonomyHistoryRows(history: AutonomyHistoryData, now: Date): AutonomyHistoryRow[] {
  const rows: Array<AutonomyHistoryRow & { index: number }> = []
  const push = (index: number, at: string, kindLabel: string, text: string, key: string): void => {
    const parsed = Date.parse(at)
    const atMs = Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed
    rows.push({ key, kindLabel, text, whenLabel: formatRelativeTime(at, now), atMs, index })
  }
  history.events.forEach((event, index) => {
    const reason = event.reason !== undefined && event.reason !== '' ? ` — ${event.reason}` : ''
    push(index, event.at, AUTONOMY_EVENT_LABELS[event.kind], `Level ${event.from} → ${event.to}${reason}`, `event-${index}`)
  })
  history.ratings.forEach((rating, index) => {
    const note = rating.note !== undefined && rating.note !== '' ? ` — “${rating.note}”` : ''
    push(history.events.length + index, rating.at, 'Rated', `You rated run ${rating.runId} “${VERDICT_LABELS[rating.verdict]}”${note}`, `rating-${index}`)
  })
  history.cases.forEach((record, index) => {
    if (record.retiredAt === undefined) return
    const reason = record.retiredReason !== undefined && record.retiredReason !== '' ? ` — ${record.retiredReason}` : ''
    push(history.events.length + history.ratings.length + index, record.retiredAt, 'Case retired', `Test case “${record.problem}” was retired${reason}`, `retired-${index}`)
  })
  const caseProblem = new Map(history.cases.map((record) => [record.id, record.problem]))
  history.caseResults.forEach((result, index) => {
    const offset = history.events.length + history.ratings.length + history.cases.length
    const problem = caseProblem.get(result.caseId)
    const name = problem !== undefined ? ` for “${problem}”` : ''
    const detail = result.status === 'fail' && result.detail !== undefined ? ` — ${result.detail}` : ''
    const label = result.status === 'pass' ? 'Replay passed' : 'Replay failed'
    push(offset + index, result.at, label, `Version ${result.version} replay${name} ${result.status === 'pass' ? 'passed' : 'FAILED'}${detail}`, `result-${index}`)
  })
  // Newest first; ties keep the source order (Array.sort is stable).
  return rows
    .sort((a, b) => b.atMs - a.atMs || a.index - b.index)
    .map(({ key, kindLabel, text, whenLabel, atMs }) => ({ key, kindLabel, text, whenLabel, atMs }))
}
