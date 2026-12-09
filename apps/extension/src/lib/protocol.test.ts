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
  isPanelToBackground,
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
