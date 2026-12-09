import { describe, expect, it } from 'vitest'
import { bringForwardLink, composeEmail, type ComposeData } from '../../src/email/compose.js'

/**
 * Compose snapshots for the notification kinds (task 9.8 + add-email-file-
 * attachments). The baseline holds: bodies carry workflow name, when, outcome,
 * reason, sites and links — NO page content. An attach workflow's notice adds
 * exactly one explanation line, and only an attachment email carries file
 * bytes (on `attachments`). Text and HTML are generated from the same lines
 * and cannot drift.
 */

const WEB_ORIGIN = 'http://localhost:5173'

describe('composeEmail — run-notice', () => {
  const data: ComposeData = {
    kind: 'run-notice',
    workflowName: 'Price watch',
    when: new Date('2026-11-26T14:05:00.000Z'),
    outcome: 'succeeded',
  }
  const email = composeEmail(data)

  it('subject names the workflow and outcome', () => {
    expect(email.subject).toBe('Workflow "Price watch" ran — succeeded')
    expect(email.kind).toBe('run-notice')
  })

  it('body has name, outcome, when — and nothing else (no content, no attachment line)', () => {
    expect(email.text).toContain('Your workflow "Price watch" ran.')
    expect(email.text).toContain('Outcome: succeeded.')
    expect(email.text).toContain('When: 2026-11-26 14:05 UTC.')
    // privacy spec: no page content; a plain workflow (no attach declared)
    // says nothing about files at all.
    expect(email.text).not.toMatch(/locator|selector|html|screenshot|attachment/i)
    // add-email-file-attachments: an email WITHOUT attachments keeps exactly
    // the four base keys; one WITH a file gains `attachments` (pinned in
    // unit/attachments.test.ts).
    expect(Object.keys(email).sort()).toEqual(['html', 'kind', 'subject', 'text'])
  })

  it('html mirrors the text lines', () => {
    expect(email.html).toContain('<p>Your workflow &quot;Price watch&quot; ran.</p>')
    expect(email.html).toContain('Outcome: succeeded.')
  })
})

describe('composeEmail — failure', () => {
  const email = composeEmail({
    kind: 'failure',
    workflowName: 'Price watch',
    when: new Date('2026-11-26T14:05:00.000Z'),
    reason: 'Check "price matched 19,99 €" failed on step "find-price".',
  })

  it('subject names the workflow and the body carries the stored failure summary', () => {
    expect(email.subject).toBe('Workflow "Price watch" failed')
    expect(email.text).toContain('Reason: Check "price matched 19,99 €" failed on step "find-price".')
    expect(email.text).toContain('When: 2026-11-26 14:05 UTC.')
  })
})

describe('composeEmail — sign-in', () => {
  it('single site: bring-forward deep link with ext id + first site', () => {
    const email = composeEmail({
      kind: 'sign-in',
      sites: ['github.com'],
      webOrigin: WEB_ORIGIN,
      extId: 'ext-abc-123',
    })
    expect(email.subject).toBe('Sign-in needed for github.com')
    expect(email.text).toContain(`${WEB_ORIGIN}/bring-forward?ext=ext-abc-123&site=github.com`)
    expect(email.html).toContain(`${WEB_ORIGIN}/bring-forward?ext=ext-abc-123&amp;site=github.com`)
  })

  it('grouped: names every site; without extId it links the plain web origin (degrades honestly)', () => {
    const email = composeEmail({
      kind: 'grouped-sign-in',
      sites: ['example.com', 'other.example'],
      webOrigin: WEB_ORIGIN,
    })
    expect(email.subject).toBe('Sign-in needed for 2 sites')
    expect(email.text).toContain('"example.com", "other.example"')
    expect(email.text).toContain(WEB_ORIGIN)
    expect(email.text).not.toContain('/bring-forward')
  })

  it('link builder encodes ids and tolerates a trailing slash origin', () => {
    expect(bringForwardLink({ sites: ['a.b'], webOrigin: 'http://x/', extId: 'id with space' })).toBe(
      'http://x/bring-forward?ext=id%20with%20space&site=a.b',
    )
  })
})

describe('composeEmail — missed-run', () => {
  const email = composeEmail({
    kind: 'missed-run',
    workflowName: 'Price watch',
    dueTime: new Date('2026-11-26T10:00:00.000Z'),
  })

  it('says the workflow, its due time and that it did not happen', () => {
    expect(email.subject).toBe('Workflow "Price watch" did not run')
    expect(email.text).toContain('It was scheduled for 2026-11-26 10:00 UTC but no result arrived.')
    expect(email.text).toContain('did not run')
  })
})

describe('composeEmail — escaping', () => {
  it('HTML-escapes hostile workflow names and sites; text keeps them verbatim', () => {
    const email = composeEmail({
      kind: 'run-notice',
      workflowName: 'Bad <img src=x onerror=alert(1)>',
      when: new Date('2026-11-26T00:00:00.000Z'),
      outcome: 'succeeded',
    })
    expect(email.html).not.toContain('<img')
    expect(email.html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(email.text).toContain('Bad <img src=x onerror=alert(1)>')
  })
})
