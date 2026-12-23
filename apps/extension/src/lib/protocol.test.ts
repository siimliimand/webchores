/**
 * Guard tests for the runtime message protocol (task 4.1 + the recorder
 * additions of tasks 2.1/2.6–2.10 and 4.x of add-recorder): the `is…`
 * guards must accept exactly the documented message shapes so the panel's
 * `send()` (isBackgroundToPanel) and the background router
 * (isPanelToBackground / isContentToBackground) stay truthful.
 */

import { describe, expect, test } from 'vitest'
import {
  isBackgroundToOffscreen,
  isBackgroundToPanel,
  isContentToBackground,
  isOffscreenToBackground,
  isBuilderContentMessage, isBuilderToContent, isPanelToBackground,
} from './protocol'

/* A minimal valid recording-document-ish payload is not needed: the guards
   only check the `type` discriminator (payload validation is the handler's
   job — protocol.ts header). */

describe('panel → background guards accept the recorder messages', () => {
  test('the new recorder members pass isPanelToBackground', () => {
    const messages: unknown[] = [
      { type: 'recorder-start', name: 'Fetch statement', origin: 'portal.supplier.example' },
      { type: 'recorder-start', workflowId: 'wf_1', name: 'Fetch statement', origin: 'portal.supplier.example' },
      { type: 'recorder-stop' },
      { type: 'recorder-cancel' },
      { type: 'recorder-list' },
      { type: 'recorder-get', workflowId: 'wf_1' },
      { type: 'recorder-update-step', workflowId: 'wf_1', stepId: 's1', update: { note: 'hint' } },
      {
        type: 'recorder-update-step',
        workflowId: 'wf_1',
        stepId: 's1',
        update: { effectAnswer: 'show-only', markInput: { name: 'month', type: 'month' } },
      },
      { type: 'recorder-update-step', workflowId: 'wf_1', stepId: 's1', update: { markInput: null } },
      { type: 'recorder-request-screenshot', workflowId: 'wf_1', stepId: 's1' },
      { type: 'recorder-create-draft', workflowId: 'wf_1' },
      { type: 'recorder-replay', workflowId: 'wf_1' },
      { type: 'recorder-delete', workflowId: 'wf_1' },
    ]
    for (const message of messages) expect(isPanelToBackground(message)).toBe(true)
  })

  test('existing members still pass, unknown types still fail', () => {
    expect(isPanelToBackground({ type: 'get-status' })).toBe(true)
    expect(isPanelToBackground({ type: 'run-on-demand', workflowId: 'wf_1' })).toBe(true)
    // Task 1.3 of add-store-thin-build: the file-export request.
    expect(isPanelToBackground({ type: 'export-workflow', workflowId: 'wf_1' })).toBe(true)
    expect(isPanelToBackground({ type: 'export-workflow', workflowId: 'wf_1', version: 2 })).toBe(true)
    expect(isPanelToBackground({ type: 'recorder-flush' })).toBe(false)
    expect(isPanelToBackground({})).toBe(false)
    expect(isPanelToBackground(null)).toBe(false)
    expect(isPanelToBackground('recorder-stop')).toBe(false)
  })
})

describe('background → panel guards accept the recorder replies', () => {
  test('the new reply members pass isBackgroundToPanel', () => {
    const replies: unknown[] = [
      { type: 'recorder-start-result', ok: true, recordingId: 'wf_1', workflowId: 'wf_1' },
      { type: 'recorder-start-result', ok: false, error: 'origin-not-granted' },
      { type: 'recorder-stop-result', ok: true, workflowId: 'wf_1' },
      { type: 'recorder-list-result', recordings: [] },
      {
        type: 'recorder-list-result',
        recordings: [{ workflowId: 'wf_1', name: 'Fetch', capturedAt: '2026-12-09T10:00:00.000Z', domains: ['portal.example'], stepCount: 2, signInSuspended: false, hasDraft: false }],
      },
      { type: 'recorder-detail', found: false, recording: null },
      { type: 'recorder-draft-result', ok: true, workflowId: 'wf_1', version: 1 },
      { type: 'recorder-draft-result', ok: false, errors: ['broken'] },
      { type: 'recorder-replay-result', ok: true, runId: 'run-1' },
      { type: 'operation-result', request: 'recorder-cancel', ok: true },
    ]
    for (const reply of replies) expect(isBackgroundToPanel(reply)).toBe(true)
  })

  test('existing replies still pass, unknown replies still fail', () => {
    expect(isBackgroundToPanel({ type: 'status', snapshot: {} })).toBe(true)
    // Task 1.3 of add-store-thin-build: the export reply (doc verbatim).
    expect(isBackgroundToPanel({ type: 'export-workflow-result', ok: true, workflowId: 'wf_1', version: 1, doc: { id: 'wf_1' } })).toBe(true)
    expect(isBackgroundToPanel({ type: 'export-workflow-result', ok: false, workflowId: 'wf_1', error: 'no such workflow' })).toBe(true)
    expect(isBackgroundToPanel({ type: 'recorder-snapshot' })).toBe(false)
  })
})

describe('panel → background guards accept the drafting messages', () => {
  test('the add-own-ai-drafting members pass isPanelToBackground', () => {
    const messages: unknown[] = [
      { type: 'drafting-get-state', workflowId: 'wf_1' },
      { type: 'drafting-configure-key', provider: 'anthropic', apiKey: 'sk-ant-test', model: 'claude-sonnet-5-5' },
      { type: 'drafting-remove-key', provider: 'google' },
      { type: 'drafting-ack-disclosure' },
      {
        type: 'drafting-start',
        workflowId: 'wf_1',
        provider: 'manual',
        notes: 'monthly statement',
        standingAnswers: { nothingFound: 'succeed_empty', several: 'stop' },
        markedInputs: [{ name: 'v1', type: 'month' }],
      },
      { type: 'drafting-start', workflowId: 'wf_1', provider: 'anthropic', notes: '', standingAnswers: { nothingFound: 'ask', several: 'ask' }, markedInputs: [] },
      { type: 'drafting-copy-text', workflowId: 'wf_1' },
      { type: 'drafting-submit-answer', workflowId: 'wf_1', text: 'pasted answer' },
      { type: 'drafting-cancel', workflowId: 'wf_1' },
    ]
    for (const message of messages) expect(isPanelToBackground(message)).toBe(true)
  })

  test('unknown drafting-ish types still fail', () => {
    expect(isPanelToBackground({ type: 'drafting-run' })).toBe(false)
  })
})

describe('panel → background guards accept the ratings/flag/gate messages (add-ratings-and-autonomy)', () => {
  test('rate-run / flag-run / retire-test-case / run-version-gate / get-version-gate pass isPanelToBackground', () => {
    const messages: unknown[] = [
      { type: 'rate-run', runId: 'run-1', workflowId: 'wf_1', verdict: 'good' },
      { type: 'rate-run', runId: 'run-1', workflowId: 'wf_1', verdict: 'needs-fix', note: 'wrong column' },
      { type: 'rate-run', runId: 'run-1', workflowId: 'wf_1', verdict: 'wrong', note: 'it should have stopped' },
      { type: 'flag-run', runId: 'run-1', workflowId: 'wf_1' },
      { type: 'flag-run', runId: 'run-1', workflowId: 'wf_1', reason: 'looked wrong' },
      { type: 'retire-test-case', workflowId: 'wf_1', caseId: 'run-1:failed-run', reason: 'site no longer lists 2024' },
      { type: 'run-version-gate', workflowId: 'wf_1', version: 2 },
      { type: 'get-version-gate', workflowId: 'wf_1', version: 2 },
    ]
    for (const message of messages) expect(isPanelToBackground(message)).toBe(true)
    expect(isPanelToBackground({ type: 'rate-run', runId: 'run-1', workflowId: 'wf_1', verdict: 'excellent' })).toBe(true) // guard checks the discriminator only
    expect(isPanelToBackground({ type: 'un-rate-run', runId: 'run-1' })).toBe(false)
  })
})

describe('background → panel guards accept the ratings/flag/gate replies (add-ratings-and-autonomy)', () => {
  test('rate-run-result / flag-run-result / retire-test-case-result / version-gate-started / version-gate pass isBackgroundToPanel', () => {
    const replies: unknown[] = [
      { type: 'rate-run-result', ok: true },
      { type: 'rate-run-result', ok: false, error: 'workflow not found' },
      { type: 'flag-run-result', ok: true },
      { type: 'retire-test-case-result', ok: true },
      { type: 'retire-test-case-result', ok: false, error: 'no such active test case' },
      { type: 'version-gate-started', workflowId: 'wf_1', version: 2, started: 3, skipped: 1 },
      {
        type: 'version-gate',
        workflowId: 'wf_1',
        version: 2,
        cases: [
          { caseId: 'run-1:failed-run', status: 'pass' },
          { caseId: 'run-2:failed-run', status: 'fail', detail: 'the October row is missing' },
          { caseId: 'run-3:failed-run', status: 'running' },
        ],
        canApprove: false,
      },
    ]
    for (const reply of replies) expect(isBackgroundToPanel(reply)).toBe(true)
    expect(isBackgroundToPanel({ type: 'version-gate-blocking' })).toBe(false)
  })

  test('get-autonomy-history passes isPanelToBackground; autonomy-history passes isBackgroundToPanel (task 6.1)', () => {
    expect(isPanelToBackground({ type: 'get-autonomy-history', workflowId: 'wf_1' })).toBe(true)
    expect(isPanelToBackground({ type: 'get-autonomy-history' })).toBe(true) // guard checks the discriminator only
    expect(
      isBackgroundToPanel({
        type: 'autonomy-history',
        workflowId: 'wf_1',
        events: [{ at: '2026-12-01T10:00:00.000Z', kind: 'promote', from: 0, to: 2, reason: 'two clean trial runs' }],
        ratings: [],
        cases: [],
        caseResults: [],
      }),
    ).toBe(true)
    expect(isBackgroundToPanel({ type: 'autonomy-history-result' })).toBe(false)
  })
})

describe('background → panel guards accept the drafting replies', () => {
  test('drafting replies pass isBackgroundToPanel', () => {
    const replies: unknown[] = [
      { type: 'drafting-state', workflowId: 'wf_1', session: null, keys: { anthropic: null, google: null }, disclosureSeen: false, attemptsRemaining: { session: 3, day: 10 } },
      {
        type: 'drafting-state',
        workflowId: 'wf_1',
        session: { workflowId: 'wf_1', provider: 'manual', status: 'active', startedAt: '2026-12-10T00:00:00.000Z', attemptsUsed: 1, attemptsRemaining: { session: 2, day: 9 }, questions: null, questionsTruncated: false, copyText: 'x', lastVersion: null, lastReport: null },
        keys: { anthropic: { provider: 'anthropic', model: 'claude-sonnet-5-5', tested: true }, google: null },
        disclosureSeen: true,
        attemptsRemaining: { session: 2, day: 9 },
      },
      { type: 'drafting-key-result', ok: true, originGranted: true, tested: false },
      { type: 'drafting-start-result', ok: true, workflowId: 'wf_1', outcome: 'pending_paste', status: null },
      { type: 'drafting-submit-result', ok: true, workflowId: 'wf_1', outcome: 'draft_valid', version: 1, doc: { id: 'wf_1' } },
      { type: 'drafting-submit-result', ok: false, workflowId: 'wf_1', outcome: 'provider_error', errorKind: 'quota', error: '429' },
      { type: 'drafting-submit-result', ok: true, workflowId: 'wf_1', outcome: 'needs_answers', questions: ['q?'], questionsTruncated: false },
      { type: 'drafting-copy-text', ok: true, text: 'the exact pending turn' },
      { type: 'operation-result', request: 'drafting-cancel', ok: true },
    ]
    for (const reply of replies) expect(isBackgroundToPanel(reply)).toBe(true)
    expect(isBackgroundToPanel({ type: 'drafting-flow' })).toBe(false)
  })
})

describe('the chat-connector guards accept the add-chat-connector messages', () => {
  test('the connector requests pass isPanelToBackground; unknown connector-ish types fail', () => {
    const requests: unknown[] = [
      {
        type: 'connector-prepare-share',
        workflowId: 'wf_1',
        notes: 'the table is second',
        standingAnswers: { nothingFound: 'ask', several: 'stop' },
        markedInputs: [{ name: 'month', type: 'month' }],
      },
      { type: 'connector-share-recording', workflowId: 'wf_1', name: 'Monthly report', text: 'the exact previewed payload' },
      { type: 'connector-delete-recording', workflowId: 'wf_1' },
    ]
    for (const request of requests) expect(isPanelToBackground(request)).toBe(true)
    expect(isPanelToBackground({ type: 'connector-share' })).toBe(false)
    expect(isPanelToBackground({ type: 'connector-share-recording', workflowId: 'wf_1' })).toBe(true) // guard checks the discriminator only
  })

  test('the connector replies pass isBackgroundToPanel; unknown reply types fail', () => {
    const replies: unknown[] = [
      { type: 'connector-share-text', ok: true, text: 'the exact payload' },
      { type: 'connector-share-text', ok: false, error: 'No recording exists for workflow "wf_1".' },
      { type: 'connector-share-result', ok: true, recordingId: 'rec_1' },
      { type: 'connector-share-result', ok: false, error: 'unauthorized' },
      { type: 'operation-result', request: 'connector-delete-recording', ok: true },
    ]
    for (const reply of replies) expect(isBackgroundToPanel(reply)).toBe(true)
    expect(isBackgroundToPanel({ type: 'connector-share-result' })).toBe(true) // discriminator-only guard
    expect(isBackgroundToPanel({ type: 'connector-text' })).toBe(false)
  })
})

describe('the repair guards accept the add-repair-flow messages', () => {
  test('the repair requests pass isPanelToBackground; unknown repair-ish types fail', () => {
    const requests: unknown[] = [
      { type: 'repair-get-state', runId: 'run-1' },
      { type: 'repair-start', runId: 'run-1', provider: 'manual' },
      { type: 'repair-start', runId: 'run-1', provider: 'anthropic', notes: 'the button moved' },
      { type: 'repair-submit-answer', runId: 'run-1', text: 'pasted reply' },
      { type: 'repair-copy-text', runId: 'run-1' },
      { type: 'repair-cancel', runId: 'run-1' },
      { type: 'repair-apply', runId: 'run-1' },
      { type: 'repair-handover-start', runId: 'run-1' },
      { type: 'repair-handover-cancel', runId: 'run-1' },
      { type: 'repair-stop', runId: 'run-1' },
    ]
    for (const request of requests) expect(isPanelToBackground(request)).toBe(true)
    expect(isPanelToBackground({ type: 'repair-open', runId: 'run-1' })).toBe(false)
    expect(isPanelToBackground({ type: 'repair-start-result', runId: 'run-1' })).toBe(false)
  })

  test('the repair replies pass isBackgroundToPanel; unknown reply types fail', () => {
    const replies: unknown[] = [
      { type: 'repair-state', runId: 'run-1', found: true, workflowId: 'wf_1', workflowName: 'Fetch', failure: { kind: 'not-found', stepId: 's2', message: 'gone' }, session: null },
      { type: 'repair-start-result', ok: true, runId: 'run-1', outcome: 'pending_paste', status: null },
      { type: 'repair-submit-result', ok: true, runId: 'run-1', outcome: 'proposal_stored', version: 2, doc: { id: 'wf_1' } },
      { type: 'repair-submit-result', ok: true, runId: 'run-1', outcome: 'needs_answers', questions: ['q?'], questionsTruncated: false },
      { type: 'repair-submit-result', ok: false, runId: 'run-1', outcome: 'provider_error', errorKind: 'quota', error: '429' },
      { type: 'repair-copy-text', ok: true, text: 'the exact pending turn' },
      { type: 'repair-apply-result', ok: true, runId: 'run-1', version: 2, restartedRunId: 'run-2' },
      { type: 'repair-apply-result', ok: false, runId: 'run-1', error: 'no proposal yet' },
      { type: 'repair-handover-result', ok: true, runId: 'run-1', outcome: 'draft_stored', version: 2, doc: { id: 'wf_1' } },
      { type: 'repair-handover-result', ok: true, runId: 'run-1', outcome: 'evidence', evidence: 'css=div.row (matches 3)' },
      { type: 'repair-handover-result', ok: false, runId: 'run-1', outcome: 'timeout' },
      { type: 'operation-result', request: 'repair-stop', ok: true },
    ]
    for (const reply of replies) expect(isBackgroundToPanel(reply)).toBe(true)
    expect(isBackgroundToPanel({ type: 'repair-flow' })).toBe(false)
  })
})

describe('content → background guards accept the recorder frame messages', () => {
  test('recorder-capture / recorder-suspended / recorder-resumed pass isContentToBackground', () => {
    expect(
      isContentToBackground({
        type: 'recorder-capture',
        action: { kind: 'click', url: 'https://x/', mainFrame: true, locators: [], sensitive: false, dataSent: false, at: '2026-12-09T10:00:00.000Z' },
      }),
    ).toBe(true)
    expect(isContentToBackground({ type: 'recorder-suspended', url: 'https://x/login', reason: 'sign-in' })).toBe(true)
    expect(isContentToBackground({ type: 'recorder-resumed', url: 'https://x/' })).toBe(true)
    expect(isContentToBackground({ type: 'recorder-stop-capture' })).toBe(false)
  })

  test('existing content members still pass', () => {
    expect(isContentToBackground({ type: 'page-ready-notify', url: 'https://x/' })).toBe(true)
    expect(isContentToBackground({ type: 'content-error', message: 'boom' })).toBe(true)
  })
})

describe('offscreen guards accept the masked-screenshot bridge', () => {
  test('mask-screenshot passes isBackgroundToOffscreen; the result passes isOffscreenToBackground', () => {
    expect(
      isBackgroundToOffscreen({ type: 'mask-screenshot', dataUrl: 'data:image/png;base64,x', rects: [{ x: 1, y: 2, width: 3, height: 4 }] }),
    ).toBe(true)
    expect(isBackgroundToOffscreen({ type: 'create-blob-url', id: 'a', bytes: 'xx', mime: 'application/pdf' })).toBe(true)
    expect(isBackgroundToOffscreen({ type: 'mask-screenshot' })).toBe(true) // guard checks the discriminator only
    expect(
      isOffscreenToBackground({ type: 'mask-screenshot-result', ok: true, dataUrl: 'data:image/jpeg;base64,y' }),
    ).toBe(true)
    expect(isOffscreenToBackground({ type: 'mask-screenshot-result', ok: false, error: 'nope' })).toBe(true)
    expect(isOffscreenToBackground({ type: 'create-blob-url-result', id: 'a', ok: true, url: 'blob:x' })).toBe(true)
    expect(isOffscreenToBackground({ type: 'mask-screenshot' })).toBe(false)
  })
})

describe('the builder usage guards accept the add-guided-builder task 6.1 debug seam', () => {
  test('builder-get-usage passes isPanelToBackground; builder-usage passes isBackgroundToPanel', () => {
    expect(isPanelToBackground({ type: 'builder-get-usage' })).toBe(true)
    expect(isPanelToBackground({ type: 'builder-get-usage', sessionId: '7e6b1c60-5b6f-4d5a-9a2e-1a1b2c3d4e5f' })).toBe(true)
    expect(
      isBackgroundToPanel({
        type: 'builder-usage',
        rows: [{ at: '2026-12-11T10:00:00.000Z', purpose: 'build-step', route: 'hosted', provider: 'hosted', model: null, sessionId: 's', stepIndex: 1, inputTokens: null, outputTokens: null, costMicroUsd: null, outlineEntries: 4, outlineChars: 1200 }],
        totals: { calls: 1, inputTokens: 0, outputTokens: 0, costMicroUsd: 0 },
      }),
    ).toBe(true)
    expect(
      isBackgroundToPanel({
        type: 'builder-usage',
        sessionId: 's',
        rows: [],
        totals: { calls: 0, inputTokens: 0, outputTokens: 0, costMicroUsd: 0 },
      }),
    ).toBe(true)
    expect(isBackgroundToPanel({ type: 'builder-usage-result' })).toBe(false)
    expect(isPanelToBackground({ type: 'builder-usage' })).toBe(false) // the reply type is not a request
  })
})

describe('the guided-builder session/protocol guards accept the new messages', () => {
  test('builder-send-request / workflow-rename / drafting-test-key pass isPanelToBackground; the edit start fields pass too', () => {
    const messages: unknown[] = [
      // The privacy gate's Send (the session holds in 'first-request' until it).
      { type: 'builder-send-request' },
      // Gap 4: the DIRECT rename control (no AI anywhere on the path).
      { type: 'workflow-rename', workflowId: 'wf_1', name: 'Monthly statements' },
      // Gap 5: the key test button (the background reads the STORED key).
      { type: 'drafting-test-key', provider: 'anthropic', model: 'claude-sonnet-5-5' },
      { type: 'drafting-test-key', provider: 'google', model: 'gemini-3.5-flash' },
      // Gap 1: the guided EDIT start (goal omitted; workflowId + editRequest present).
      {
        type: 'builder-start',
        name: 'Fetch invoices',
        provider: 'hosted',
        standingAnswers: { nothingFound: 'ask', several: 'ask' },
        workflowId: 'wf_edit',
        editRequest: 'Add a download step',
      },
      // The old build shape stays valid (goal present, no edit fields).
      {
        type: 'builder-start',
        goal: 'download the monthly statement',
        name: 'Fetch invoices',
        provider: 'hosted',
        standingAnswers: { nothingFound: 'ask', several: 'ask' },
      },
    ]
    for (const message of messages) expect(isPanelToBackground(message)).toBe(true)
  })

  test('the user-led builder messages pass isPanelToBackground (add-user-led-builder-steps)', () => {
    const messages: unknown[] = [
      { type: 'builder-start', name: 'Fetch invoices', provider: 'hosted' },
      { type: 'builder-start', goal: 'get the invoices', name: 'Fetch invoices', provider: 'hosted' },
      { type: 'builder-finish' },
      { type: 'builder-end-repeat' },
      { type: 'builder-confirm-step', each: true },
      { type: 'builder-pick-start', whenMoved: 'go-back' },
      { type: 'builder-pick-resize', direction: 'larger' },
      { type: 'builder-pick-choice', instruction: 'open this one' },
      { type: 'builder-try-repeat', repeatId: 's1' },
    ]
    for (const message of messages) expect(isPanelToBackground(message)).toBe(true)
    // Gone with add-pointing-led-steps: no step without pointing at its element.
    for (const type of ['builder-next-step', 'builder-suggest-step', 'builder-drop-instruction', 'builder-remove-last-step']) expect(isPanelToBackground({ type, text: 'x' })).toBe(false)
  })

  test('the frame reports of pointing pass isBuilderContentMessage', () => {
    expect(isBuilderContentMessage({ type: 'builder-pick-cancelled', sessionId: 's1' })).toBe(true)
    expect(isBuilderContentMessage({ type: 'builder-frame-ready' })).toBe(true)
    expect(isBuilderContentMessage({ type: 'builder-pick-start', sessionId: 's1' })).toBe(false)
  })

  test('the commands for acting on its own pass isBuilderToContent, their replies isBuilderContentMessage', () => {
    for (const type of ['builder-mark-seen', 'builder-item-link']) {
      expect(isBuilderToContent({ type, sessionId: 's1' })).toBe(true)
      expect(isBuilderContentMessage({ type: `${type}-result`, ok: true })).toBe(true)
    }
  })

  test('the drafting-test-key reply passes isBackgroundToPanel; unknown shapes still fail', () => {
    expect(isBackgroundToPanel({ type: 'drafting-test-key-result', ok: true, model: 'claude-sonnet-5-5' })).toBe(true)
    expect(isBackgroundToPanel({ type: 'drafting-test-key-result', ok: false, error: 'Anthropic rejected the API key (401): invalid x-api-key' })).toBe(true)
    expect(isBackgroundToPanel({ type: 'drafting-test-key', ok: true })).toBe(false) // the request type is not a reply
    expect(isPanelToBackground({ type: 'drafting-test-key-result' })).toBe(false) // the reply type is not a request
  })
})
