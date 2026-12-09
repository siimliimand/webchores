import type { EmailKind } from '../auth/mailer.js'

/**
 * Composes the five product notification emails (task 9.8) from STORED data
 * only — workflow names, times, statuses and links. Never page content, never
 * attachments (privacy spec; the run-notice baseline is explicit about this).
 * Pure functions: no DB, no env, no clock — the email worker resolves the
 * data and passes it in.
 *
 * Text and simple HTML variants are generated from the same lines, so the
 * two forms cannot drift apart.
 */

/** One line of email body content (plain text). */
interface Line {
  text: string
  /** Rendered as the intro paragraph in the HTML variant. */
  bold?: boolean
}

export interface ComposedEmail {
  kind: EmailKind
  subject: string
  text: string
  html: string
}

export interface RunNoticeData {
  kind: 'run-notice'
  workflowName: string
  /** When the run happened (finishedAt if known, else startedAt). */
  when: Date
  outcome: 'succeeded' | string
}

export interface FailureData {
  kind: 'failure'
  workflowName: string
  when: Date
  /** The run's stored failure summary: failed check name or step error. */
  reason: string
}

export interface SignInData {
  kind: 'sign-in' | 'grouped-sign-in'
  /** Hosts that need a fresh sign-in, e.g. ['github.com']. */
  sites: string[]
  /** Web app origin (env WEB_ORIGIN). */
  webOrigin: string
  /** Extension id for the bring-forward deep link, when the request carried one. */
  extId?: string
}

export interface MissedRunData {
  kind: 'missed-run'
  workflowName: string
  /** The scheduled due instant that produced no run. */
  dueTime: Date
}

/** One waiting run listed in the offline email (names + times only). */
export interface WaitingRunRef {
  workflowName: string
  dueTime: Date
}

export interface OfflineDeviceData {
  kind: 'offline-device'
  deviceName: string
  /** The device's lastSeenAt — the start of the CURRENT offline period. */
  offlineSince: Date
  /** Waiting runs (state 'awaiting-device'), capped at a sane listing size. */
  waitingRuns: WaitingRunRef[]
  /** How many waiting runs beyond the cap (0 when all are listed). */
  moreWaitingCount: number
}

export type ComposeData = RunNoticeData | FailureData | SignInData | MissedRunData | OfflineDeviceData

/** `2026-11-26 14:05 UTC` — explicit UTC; the server does not know the user's zone. */
function formatInstant(date: Date): string {
  const iso = date.toISOString()
  return `${iso.slice(0, 16).replace('T', ' ')} UTC`
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function linesToHtml(lines: readonly Line[]): string {
  const body = lines
    .map((line) => `<p>${escapeHtml(line.text)}</p>`)
    .join('\n')
  return `<!doctype html><html><body style="font-family: sans-serif; color: #1a1a1a">${body}</body></html>`
}

function compose(kind: EmailKind, subject: string, lines: readonly Line[]): ComposedEmail {
  return {
    kind,
    subject,
    text: lines.map((line) => line.text).join('\n\n'),
    html: linesToHtml(lines),
  }
}

/** Bring-forward deep link when the extension id is known; the plain web app otherwise (the page degrades honestly). */
export function bringForwardLink(data: Pick<SignInData, 'webOrigin' | 'extId' | 'sites'>): string {
  const base = data.webOrigin.endsWith('/') ? data.webOrigin.slice(0, -1) : data.webOrigin
  if (data.extId) {
    const ext = encodeURIComponent(data.extId)
    const site = encodeURIComponent(data.sites[0] ?? '')
    return `${base}/bring-forward?ext=${ext}&site=${site}`
  }
  return base
}

function composeRunNotice(data: RunNoticeData): ComposedEmail {
  return compose(
    'run-notice',
    `Workflow "${data.workflowName}" ran — ${data.outcome}`,
    [
      { text: `Your workflow "${data.workflowName}" ran.`, bold: true },
      { text: `Outcome: ${data.outcome}.` },
      { text: `When: ${formatInstant(data.when)}.` },
      { text: 'Open the web app to see the run history.' },
    ],
  )
}

function composeFailure(data: FailureData): ComposedEmail {
  return compose(
    'failure',
    `Workflow "${data.workflowName}" failed`,
    [
      { text: `Your workflow "${data.workflowName}" did not complete.`, bold: true },
      { text: `Reason: ${data.reason}` },
      { text: `When: ${formatInstant(data.when)}.` },
      { text: 'Open the web app to review the run and re-teach the step if needed.' },
    ],
  )
}

function composeSignIn(data: SignInData): ComposedEmail {
  const single = data.kind === 'sign-in' || data.sites.length === 1
  const siteList = data.sites.map((site) => `"${site}"`).join(', ')
  const subject = single
    ? `Sign-in needed for ${data.sites[0] ?? 'a website'}`
    : `Sign-in needed for ${data.sites.length} sites`
  return compose(
    data.kind,
    subject,
    [
      { text: single ? `A workflow needs you to sign in to ${siteList}.` : `Workflows need you to sign in to ${siteList}.`, bold: true },
      { text: `Open this link to bring your sign-in forward: ${bringForwardLink(data)}` },
      { text: 'The link opens the web app, which hands the sign-in to your browser extension.' },
    ],
  )
}

function composeMissedRun(data: MissedRunData): ComposedEmail {
  return compose(
    'missed-run',
    `Workflow "${data.workflowName}" did not run`,
    [
      { text: `Your workflow "${data.workflowName}" did not run.`, bold: true },
      { text: `It was scheduled for ${formatInstant(data.dueTime)} but no result arrived.` },
      { text: 'This usually means the browser was closed or the extension could not reach the site. The schedule stays active; the next occurrence will run as usual.' },
    ],
  )
}

/**
 * The offline-period email (design decision 4 of add-offline-aware-scheduling):
 * "Your computer has been offline since …; N runs are waiting" — device name,
 * instants and counts only, never page content (privacy baseline).
 */
function composeOfflineDevice(data: OfflineDeviceData): ComposedEmail {
  const waitingCount = data.waitingRuns.length + data.moreWaitingCount
  const lines: Line[] = [
    {
      text: `Your computer "${data.deviceName}" has been offline since ${formatInstant(data.offlineSince)}.`,
      bold: true,
    },
    {
      text:
        waitingCount === 1
          ? '1 scheduled run is waiting for it.'
          : `${waitingCount} scheduled runs are waiting for it.`,
    },
  ]
  for (const run of data.waitingRuns) {
    lines.push({ text: `- "${run.workflowName}" (due ${formatInstant(run.dueTime)})` })
  }
  if (data.moreWaitingCount > 0) {
    lines.push({ text: `…and ${data.moreWaitingCount} more waiting run(s) — see the web app for the full list.` })
  }
  lines.push({ text: 'Turn the computer on and open Chrome; the missed work will catch up on its own.' })
  const subject =
    waitingCount === 1
      ? `Your computer has been offline since ${formatInstant(data.offlineSince)} — 1 run is waiting`
      : `Your computer has been offline since ${formatInstant(data.offlineSince)} — ${waitingCount} runs are waiting`
  return compose('offline-device', subject, lines)
}

/** The one entry point the email worker calls. */
export function composeEmail(data: ComposeData): ComposedEmail {
  switch (data.kind) {
    case 'run-notice':
      return composeRunNotice(data)
    case 'failure':
      return composeFailure(data)
    case 'sign-in':
    case 'grouped-sign-in':
      return composeSignIn(data)
    case 'missed-run':
      return composeMissedRun(data)
    case 'offline-device':
      return composeOfflineDevice(data)
  }
}
