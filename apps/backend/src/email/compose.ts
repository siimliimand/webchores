import type { EmailKind } from '../auth/mailer.js'

/**
 * Composes the product notification emails (task 9.8 + add-email-file-
 * attachments) from STORED data only — workflow names, times, statuses and
 * links. Never page content. The one exception to "no files": a workflow that
 * DECLARES an attachment (`attach` on its email_notice output) emails the
 * user's own captured file bytes — data the user's device uploaded for exactly
 * this delivery — and the notice says so, or explains why no file is attached.
 * Still never page content. Pure functions: no DB, no env, no clock — the
 * email worker resolves the data and passes it in.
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

/** A file carried on a composed email (add-email-file-attachments). */
export interface EmailAttachment {
  filename: string
  contentBase64: string
  contentType: string
}

export interface ComposedEmail {
  kind: EmailKind
  subject: string
  text: string
  html: string
  /** Present exactly when the email carries the run's file. */
  attachments?: readonly EmailAttachment[]
}

/**
 * Why a declared attachment is (or is not) on the notice (design decisions
 * 4–5 + file-capture spec "A missing attachment is explained"). The worker
 * derives this from the run's stored rows and pinned step-log markers.
 */
export type RunNoticeAttachment =
  | { status: 'attached'; filename: string; sizeBytes: number }
  | {
      status: 'missing'
      reason: 'watch-method' | 'too-large' | 'not-available-in-time'
      /** Where the device saved the file (when it saved one at all). */
      savedAs?: string
      /** Reserved for the too-large line's size (the pinned text carries "10 MB"). */
      sizeText?: string
    }

export interface RunNoticeData {
  kind: 'run-notice'
  workflowName: string
  /** When the run happened (finishedAt if known, else startedAt). */
  when: Date
  outcome: 'succeeded' | string
  /** Present only for attach workflows — the explanation line's input. */
  attachment?: RunNoticeAttachment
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

/**
 * The late-attachment email (add-email-file-attachments): the run notice went
 * out before the file upload landed; this small email delivers the file by
 * itself. The bytes ride on ComposedEmail.attachments (resolved by the worker).
 */
export interface AttachmentEmailData {
  kind: 'attachment-email'
  workflowName: string
  filename: string
  sizeBytes: number
  when: Date
}

export type ComposeData =
  | RunNoticeData
  | FailureData
  | SignInData
  | MissedRunData
  | OfflineDeviceData
  | AttachmentEmailData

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

function compose(kind: EmailKind, subject: string, lines: readonly Line[], attachments?: readonly EmailAttachment[]): ComposedEmail {
  return {
    kind,
    subject,
    text: lines.map((line) => line.text).join('\n\n'),
    html: linesToHtml(lines),
    ...(attachments ? { attachments } : {}),
  }
}

/**
 * `47.2 KB` / `1.3 MB` — one decimal below a gigabyte, bytes below a kilobyte.
 * Pure display formatting for the attachment explanation line.
 */
export function formatAttachmentSize(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * The ONE explanation line a run notice carries for an attach workflow
 * (design decisions 4–5; wording pinned — run-observability spec). Rendered
 * right after the outcome line, so it reads as part of the result.
 */
function attachmentLine(attachment: RunNoticeAttachment): Line {
  switch (attachment.status) {
    case 'attached':
      return { text: `The file "${attachment.filename}" (${formatAttachmentSize(attachment.sizeBytes)}) is attached to this email.` }
    case 'missing':
      switch (attachment.reason) {
        case 'watch-method':
          return { text: `The file could not be attached on this site; it is in your Downloads folder as "${attachment.savedAs ?? '(unknown)'}".` }
        case 'too-large':
          return { text: `The file was larger than 10 MB and was not attached; it is in your Downloads folder as "${attachment.savedAs ?? '(unknown)'}".` }
        case 'not-available-in-time':
          return { text: 'The file was not available within an hour of the run; if it arrives later, it will be emailed separately.' }
      }
  }
}

function composeRunNotice(data: RunNoticeData): ComposedEmail {
  const lines: Line[] = [
    { text: `Your workflow "${data.workflowName}" ran.`, bold: true },
    { text: `Outcome: ${data.outcome}.` },
  ]
  if (data.attachment) lines.push(attachmentLine(data.attachment))
  lines.push(
    { text: `When: ${formatInstant(data.when)}.` },
    { text: 'Open the web app to see the run history.' },
  )
  return compose('run-notice', `Workflow "${data.workflowName}" ran — ${data.outcome}`, lines)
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

/**
 * The late-attachment email (add-email-file-attachments): the file's own
 * small delivery note. The bytes themselves are resolved by the worker and
 * carried on ComposedEmail.attachments — compose stays pure metadata.
 */
function composeAttachmentEmail(data: AttachmentEmailData): ComposedEmail {
  return compose(
    'attachment-email',
    `The file from "${data.workflowName}" — ${data.filename}`,
    [
      {
        text: `Here is the file "${data.filename}" from your workflow "${data.workflowName}" (run ${formatInstant(data.when)}), attached to this email.`,
        bold: true,
      },
    ],
  )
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
    case 'attachment-email':
      return composeAttachmentEmail(data)
  }
}
