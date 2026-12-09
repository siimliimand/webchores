import { describe, expect, it } from 'vitest'
import { PostmarkMailer } from '../../src/auth/postmark-mailer.js'
import { ConsoleMailer } from '../../src/auth/console-mailer.js'
import { composeEmail, formatAttachmentSize, type RunNoticeData } from '../../src/email/compose.js'
import {
  ATTACHMENT_WAIT_MS,
  attachmentNoticeDecision,
  attachmentPollDelayMs,
  attachmentWaitDeadlineFromRun,
  hasAttachOutput,
  parseAttachmentSkipWarning,
} from '../../src/email/attachments.js'

/**
 * Unit half of the attachment suite (add-email-file-attachments, task 2.6
 * item 7 — no DB): the pure attach decision table, the pinned notice wording,
 * the Postmark attachment mapping (fake fetch), the console mailer's
 * name+size-only attachment capture, and the workflow-doc attach probe.
 * The DB-backed integration half lives in tests/attachments.test.ts.
 */

const ATTACH_DOC = {
  steps: [
    { id: 's1', type: 'download' },
    { id: 'out', type: 'output', kind: 'email_notice', attach: 's1' },
  ],
}

function noticeData(attachment?: RunNoticeData['attachment']): RunNoticeData {
  return {
    kind: 'run-notice',
    workflowName: 'Monthly statements',
    when: new Date('2026-12-01T08:00:00.000Z'),
    outcome: 'succeeded',
    ...(attachment ? { attachment } : {}),
  }
}

describe('hasAttachOutput', () => {
  it('true when an output step of kind email_notice carries a string attach', () => {
    expect(hasAttachOutput(ATTACH_DOC)).toBe(true)
  })

  it('unwraps the BACKUP ENVELOPE (sync/backup.ts stores `{ doc, testCases, active? }` as the column)', () => {
    // The production write shape: the envelope, with the document inside.
    expect(hasAttachOutput({ doc: ATTACH_DOC, testCases: [] })).toBe(true)
    expect(hasAttachOutput({ doc: ATTACH_DOC, testCases: [], active: true })).toBe(true)
    // An envelope whose inner doc does not attach is still not an attach workflow.
    expect(hasAttachOutput({ doc: { steps: [{ id: 's1', type: 'download' }] }, testCases: [] })).toBe(false)
    // A `doc` property that is not an object is ignored (fall back to the value itself).
    expect(hasAttachOutput({ doc: 'not-a-doc' })).toBe(false)
    // A workflow document never has a top-level `doc` field (strictObject schema),
    // so the unwrap is unambiguous.
  })

  it('false for non-attach docs and defensive against malformed shapes', () => {
    expect(hasAttachOutput({ steps: [{ id: 's1', type: 'download' }] })).toBe(false)
    expect(hasAttachOutput({ steps: [{ id: 'out', type: 'output', kind: 'email_notice', attach: 7 }] })).toBe(false)
    expect(hasAttachOutput({ steps: [{ id: 'out', type: 'output', kind: 'email_notice' }] })).toBe(false)
    expect(hasAttachOutput({ steps: [{ id: 'out', type: 'assert', kind: 'email_notice', attach: 's1' }] })).toBe(false)
    expect(hasAttachOutput({})).toBe(false)
    expect(hasAttachOutput(null)).toBe(false)
    expect(hasAttachOutput('doc')).toBe(false)
    expect(hasAttachOutput({ steps: 'not-an-array' })).toBe(false)
    expect(hasAttachOutput({ steps: [null, 42] })).toBe(false)
  })
})

describe('parseAttachmentSkipWarning (pinned note-string contract with the extension)', () => {
  it('parses the watch-method marker with its savedAs name', () => {
    expect(parseAttachmentSkipWarning('attachment skipped: watch method — saved as statement.pdf')).toEqual({
      reason: 'watch-method',
      savedAs: 'statement.pdf',
    })
  })

  it('parses the too-large marker (size in the reason, filename after the last saved-as)', () => {
    expect(parseAttachmentSkipWarning('attachment skipped: too large (12.0 MB) — saved as big-file.zip')).toEqual({
      reason: 'too-large',
      savedAs: 'big-file.zip',
    })
  })

  it('falls back to (unknown) when the saved-as part is missing', () => {
    expect(parseAttachmentSkipWarning('attachment skipped: watch method')).toEqual({
      reason: 'watch-method',
      savedAs: '(unknown)',
    })
  })

  it('ignores ordinary warnings', () => {
    expect(parseAttachmentSkipWarning('fallback locator "css=a.next" matched at position 2 of 2')).toBeNull()
    expect(parseAttachmentSkipWarning('attachment skipped:')).toBeNull()
  })
})

describe('attachmentNoticeDecision', () => {
  const ROW = { filename: 'statement.pdf', mime: 'application/pdf', sizeBytes: 48213 }
  const base = { attachWorkflow: true, status: 'succeeded', attachmentRows: [], warnings: [] as string[] }

  it('irrelevant for non-attach workflows — even with rows present (byte-identical notices)', () => {
    expect(attachmentNoticeDecision({ ...base, attachWorkflow: false, attachmentRows: [ROW], elapsedMs: 0 })).toEqual({
      action: 'irrelevant',
    })
  })

  it('irrelevant for non-succeeded runs of attach workflows', () => {
    expect(attachmentNoticeDecision({ ...base, status: 'failed-and-notified', attachmentRows: [ROW], elapsedMs: 0 })).toEqual({
      action: 'irrelevant',
    })
    expect(attachmentNoticeDecision({ ...base, status: 'skipped-duplicate', elapsedMs: 0 })).toEqual({ action: 'irrelevant' })
  })

  it('send with attached when a row exists (first row wins)', () => {
    expect(
      attachmentNoticeDecision({
        ...base,
        attachmentRows: [ROW, { filename: 'other.pdf', mime: 'application/pdf', sizeBytes: 1 }],
        elapsedMs: 0,
      }),
    ).toEqual({ action: 'send', attachment: { status: 'attached', filename: 'statement.pdf', sizeBytes: 48213 } })
  })

  it('send with too-large from the pinned warning (savedAs after the last marker)', () => {
    expect(
      attachmentNoticeDecision({
        ...base,
        warnings: ['fallback locator matched', 'attachment skipped: too large (12.0 MB) — saved as big-file.zip'],
        elapsedMs: 0,
      }),
    ).toEqual({ action: 'send', attachment: { status: 'missing', reason: 'too-large', savedAs: 'big-file.zip' } })
  })

  it('send with watch-method from the pinned warning', () => {
    expect(
      attachmentNoticeDecision({
        ...base,
        warnings: ['attachment skipped: watch method — saved as (unknown)'],
        elapsedMs: 0,
      }),
    ).toEqual({ action: 'send', attachment: { status: 'missing', reason: 'watch-method', savedAs: '(unknown)' } })
  })

  it('the FIRST skip warning wins (pilot scope: one attachment per notice)', () => {
    expect(
      attachmentNoticeDecision({
        ...base,
        warnings: [
          'attachment skipped: watch method — saved as first.pdf',
          'attachment skipped: too large (12.0 MB) — saved as second.pdf',
        ],
        elapsedMs: 0,
      }),
    ).toEqual({ action: 'send', attachment: { status: 'missing', reason: 'watch-method', savedAs: 'first.pdf' } })
  })

  it('wait when nothing arrived within the hour, then send not-available-in-time past it', () => {
    expect(attachmentNoticeDecision({ ...base, elapsedMs: ATTACHMENT_WAIT_MS - 1 })).toEqual({ action: 'wait' })
    expect(attachmentNoticeDecision({ ...base, elapsedMs: ATTACHMENT_WAIT_MS })).toEqual({
      action: 'send',
      attachment: { status: 'missing', reason: 'not-available-in-time' },
    })
  })
})

describe('wait constants', () => {
  it('poll cadence: first attempt +15 s, subsequent polls +30 s', () => {
    expect(attachmentPollDelayMs(0)).toBe(15_000)
    expect(attachmentPollDelayMs(1)).toBe(30_000)
    expect(attachmentPollDelayMs(5)).toBe(30_000)
  })

  it('deadline = (finishedAt ?? startedAt) + 1h', () => {
    const startedAt = new Date('2026-12-01T08:00:00.000Z')
    expect(attachmentWaitDeadlineFromRun(new Date('2026-12-01T08:05:00.000Z'), startedAt).toISOString()).toBe(
      '2026-12-01T09:05:00.000Z',
    )
    expect(attachmentWaitDeadlineFromRun(null, startedAt).toISOString()).toBe('2026-12-01T09:00:00.000Z')
  })
})

describe('run-notice attachment lines (pinned wording)', () => {
  it('attached: names the file and its human size', () => {
    const email = composeEmail(noticeData({ status: 'attached', filename: 'statement.pdf', sizeBytes: 48213 }))
    expect(email.text).toContain('Outcome: succeeded.')
    expect(email.text).toContain('The file "statement.pdf" (47.1 KB) is attached to this email.')
    // exactly ONE explanation line, right after the outcome line
    expect(email.text).toBe(
      'Your workflow "Monthly statements" ran.\n\nOutcome: succeeded.\n\n' +
        'The file "statement.pdf" (47.1 KB) is attached to this email.\n\n' +
        'When: 2026-12-01 08:00 UTC.\n\nOpen the web app to see the run history.',
    )
  })

  it('watch-method: says it could not be attached and names the Downloads file', () => {
    const email = composeEmail(noticeData({ status: 'missing', reason: 'watch-method', savedAs: 'statement.pdf' }))
    expect(email.text).toContain('The file could not be attached on this site; it is in your Downloads folder as "statement.pdf".')
  })

  it('too-large: says it was over 10 MB and names the Downloads file', () => {
    const email = composeEmail(noticeData({ status: 'missing', reason: 'too-large', savedAs: 'big-file.zip' }))
    expect(email.text).toContain('The file was larger than 10 MB and was not attached; it is in your Downloads folder as "big-file.zip".')
  })

  it('not-available-in-time: promises the follow-up email', () => {
    const email = composeEmail(noticeData({ status: 'missing', reason: 'not-available-in-time' }))
    expect(email.text).toContain('The file was not available within an hour of the run; if it arrives later, it will be emailed separately.')
  })

  it('compose never carries the attachments key itself — the worker adds the bytes', () => {
    // The explanation line is metadata-only text; only the worker's
    // withAttachmentBytes step adds `attachments` (integration-pinned in
    // tests/attachments.test.ts "send-then-delete").
    const attachedNotice = composeEmail(noticeData({ status: 'attached', filename: 'a.pdf', sizeBytes: 2048 }))
    expect(Object.keys(attachedNotice).sort()).toEqual(['html', 'kind', 'subject', 'text'])
    const lateEmail = composeEmail({
      kind: 'attachment-email',
      workflowName: 'Monthly statements',
      filename: 'a.pdf',
      sizeBytes: 2048,
      when: new Date('2026-12-01T08:00:00.000Z'),
    })
    expect(Object.keys(lateEmail).sort()).toEqual(['html', 'kind', 'subject', 'text'])
  })
})

describe('attachment-email compose', () => {
  it('subject and body name the workflow, file and run instant', () => {
    const email = composeEmail({
      kind: 'attachment-email',
      workflowName: 'Monthly statements',
      filename: 'statement.pdf',
      sizeBytes: 48213,
      when: new Date('2026-12-01T08:00:00.000Z'),
    })
    expect(email.kind).toBe('attachment-email')
    expect(email.subject).toBe('The file from "Monthly statements" — statement.pdf')
    expect(email.text).toContain('Here is the file "statement.pdf" from your workflow "Monthly statements" (run 2026-12-01 08:00 UTC), attached to this email.')
  })
})

describe('formatAttachmentSize', () => {
  it('bytes under a kilobyte, one decimal KB/MB', () => {
    expect(formatAttachmentSize(512)).toBe('512 B')
    expect(formatAttachmentSize(48213)).toBe('47.1 KB')
    expect(formatAttachmentSize(1_400_000)).toBe('1.3 MB')
    expect(formatAttachmentSize(1024)).toBe('1.0 KB')
  })
})

describe('PostmarkMailer attachment mapping (fake fetch)', () => {
  function captureMailer(calls: Array<Record<string, unknown>>): PostmarkMailer {
    return new PostmarkMailer({
      serverToken: 'test-token',
      from: 'BWA <no-reply@example.com>',
      fetchImpl: (async (_url: unknown, init: RequestInit) => {
        calls.push(JSON.parse(init.body as string) as Record<string, unknown>)
        return new Response(JSON.stringify({ MessageId: 'pm-1', ErrorCode: 0 }), { status: 200 })
      }) as typeof fetch,
    })
  }

  it('maps attachments to Postmark Attachments (Name/Content/ContentType)', async () => {
    const calls: Array<Record<string, unknown>> = []
    await captureMailer(calls).deliver({
      to: 'user@example.com',
      kind: 'run-notice',
      subject: 's',
      text: 't',
      accountId: 'acc-1',
      attachments: [
        { filename: 'statement.pdf', contentBase64: Buffer.from('pdf-bytes').toString('base64'), contentType: 'application/pdf' },
      ],
    })
    expect(calls[0]!.Attachments).toEqual([
      { Name: 'statement.pdf', Content: Buffer.from('pdf-bytes').toString('base64'), ContentType: 'application/pdf' },
    ])
  })

  it('omits the Attachments field when the email carries none', async () => {
    const calls: Array<Record<string, unknown>> = []
    await captureMailer(calls).deliver({ to: 'user@example.com', kind: 'run-notice', subject: 's', text: 't', accountId: 'acc-1' })
    expect('Attachments' in calls[0]!).toBe(false)
  })
})

describe('ConsoleMailer attachments (name + size only, never content)', () => {
  it('logs one line per attachment with name and byte size; captures metadata without content', async () => {
    const lines: string[] = []
    const mailer = new ConsoleMailer({ log: (line) => lines.push(line) })
    const contentBase64 = Buffer.from('file-content').toString('base64')
    await mailer.send({
      to: 'user@example.com',
      kind: 'run-notice',
      subject: 's',
      text: 't',
      accountId: 'acc-1',
      attachments: [{ filename: 'statement.pdf', contentBase64, contentType: 'application/pdf' }],
    })

    expect(lines).toContain('[mailer:console] attachment "statement.pdf" (12 bytes)')
    expect(lines.join('\n')).not.toContain(contentBase64)
    expect(lines.join('\n')).not.toContain('file-content')

    const captured = mailer.sent.at(-1)!
    expect(captured.attachments).toEqual([{ filename: 'statement.pdf', sizeBytes: 12 }])
    const stored = captured.attachments?.[0] as unknown as Record<string, unknown>
    expect('contentBase64' in stored).toBe(false)
  })

  it('emails without attachments log no attachment lines and capture no metadata', async () => {
    const lines: string[] = []
    const mailer = new ConsoleMailer({ log: (line) => lines.push(line) })
    await mailer.send({ to: 'user@example.com', kind: 'run-notice', subject: 's', text: 't', accountId: 'acc-1' })
    expect(lines.filter((line) => line.includes('attachment'))).toHaveLength(0)
    expect(mailer.sent.at(-1)!.attachments).toBeUndefined()
  })
})
