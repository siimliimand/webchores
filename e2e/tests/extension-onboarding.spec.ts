import { writeFileSync } from 'node:fs'

import type { WorkflowDocument } from '@bwa/workflow-schema'

import { expect, test } from '../support/fixtures.js'
import { portalUrl } from '../support/harness.js'
import {
  E2E_DOMAIN,
  openPanelPage,
  openRecordForm,
  openSidePanel,
  pollFor,
  readBadgeText,
  readStorage,
  validateWorkflowAgainstSchema,
} from '../support/runner.js'

/**
 * The FIRST-RUN GUIDE, end to end in a real headless Chromium with the REAL
 * apps/extension build (e2e auto-grant variant — task 3.2 of add-onboarding).
 * This is the one spec on the `runnerExtensionFresh` fixture (no
 * `onboardingSeenAt` seed — see support/fixtures.ts): the guide auto-opens
 * as a FULL SCREEN while the marker is absent, exactly the first-run
 * behaviour under test.
 *
 * The three tests walk the task's flow in order; each launches its own fresh
 * profile (per-test fixture, the suite's isolation rule):
 *
 * 1. fresh profile → the guide replaces the status view → the five cards
 *    (profile question's BOTH answers, the first-site grant with its inline
 *    validation, the "what version 1 can do" card) → Done → status view →
 *    Help reopens from card 1 → Skip → status view, marker stored.
 * 2. the guide does not block the authoring path: skip → the recorder's
 *    minimal start (extension-recorder.spec.ts's pattern) → Stop saves.
 * 3. a SCHEDULED import (early check on — the key absent) → the approval
 *    screen's Schedule section carries the two computed sign-in expectation
 *    lines AND the single-session note → approve → re-open the screen for a
 *    version 2: the note is gone (once per workflow id — the stored marker),
 *    the expectation lines are still there (computed, never persisted).
 *
 * Every word the assertions match comes from apps/extension/src/onboarding
 * /copy.ts (and firstSite.ts's error voice) — stable substrings of the REAL
 * copy, copied verbatim.
 */

/* ------------------------------------------------------------------ */
/* The scheduled under-test document (schema v1)                        */
/* ------------------------------------------------------------------ */

/**
 * The runner spec's golden-path document shape (sign-in page navigate +
 * one locator assert) with a DAILY schedule trigger attached. The trigger's
 * `earlyCheck` is deliberately ABSENT — the check is ON, which is exactly
 * what makes the approval screen show the single-session note. A `version`
 * bump re-imports the same lineage as a draft (the runner spec's
 * second-import pattern) to prove the note is once per WORKFLOW, not per
 * version.
 */
function scheduledWorkflowDoc(portalOrigin: string, version: number): WorkflowDocument {
  return {
    id: 'e2e_onboarding_scheduled',
    schema: '1.0',
    version,
    name: 'Scheduled statement check',
    kind: 'fetch',
    permissions: { domains: [E2E_DOMAIN], writes: false },
    inputs: {},
    trigger: { type: 'schedule', cron: '0 8 * * *', timezone: 'UTC' },
    steps: [
      {
        id: 's1',
        type: 'navigate',
        url: `${portalOrigin}/signin`,
        expect: { textVisible: 'Sign in' },
        onFail: 'stop',
      },
      {
        id: 's2',
        type: 'assert',
        target: { locators: ['role=heading[name=Sign in]', 'text=Sign in'] },
        expect: { textVisible: 'Sign in' },
      },
    ],
  }
}

test.describe('extension onboarding', () => {
  test.setTimeout(180_000)

  test('fresh profile: the guide replaces the status view, walks its five cards, finishes, and reopens from Help', async ({
    runnerExtensionFresh: extension,
  }) => {
    // The panel tested as a TAB (the e2e pattern).
    const panel = await openSidePanel(extension.context, extension.extensionId)

    /* -------------------------------------------------------------- */
    /* Step 1 — the guide IS the screen; the status view is not shown.  */
    /* -------------------------------------------------------------- */
    const guide = panel.locator('section.onboarding')
    await expect(guide).toBeVisible()
    await expect(guide.getByRole('heading', { name: 'Welcome to WebChores' })).toBeVisible()
    await expect(guide.getByText('It never sees your passwords.')).toBeVisible()
    await expect(guide.getByRole('button')).toHaveCount(1)
    // The card REPLACES the status view on first run: no Workflows section,
    // no app header.
    await expect(panel.locator('section[aria-label="Workflows"]')).toHaveCount(0)
    await expect(panel.getByRole('heading', { name: 'WebChores', exact: true })).toHaveCount(0)

    // Its button leads to the start screen; back from there, Help has the whole guide.
    await guide.getByRole('button', { name: 'Get started' }).click()
    await expect(panel.getByLabel('What do you want done?')).toBeVisible()
    await panel.getByRole('button', { name: '← Back' }).click()
    await panel.getByRole('button', { name: 'Help' }).click()
    await expect(guide.locator('[data-onboarding-progress]')).toHaveText('Card 1 of 5')
    await expect(guide.getByRole('heading', { name: 'What it does and does not do' })).toBeVisible()
    await expect(guide.getByText('It runs small, read-only jobs: open a page, check something is there, save a file.')).toBeVisible()
    await expect(guide.getByText('It never sees, stores or types your passwords. You sign in yourself, in your own window.')).toBeVisible()
    await expect(guide.getByText('When a job lands on a sign-in page it pauses and asks you to sign in, then continues where it stopped.')).toBeVisible()

    /* -------------------------------------------------------------- */
    /* Step 2 — cards 2–3: the profile question with BOTH answers.      */
    /* -------------------------------------------------------------- */
    await guide.getByRole('button', { name: 'Next' }).click()
    await expect(guide.locator('[data-onboarding-progress]')).toHaveText('Card 2 of 5')
    await guide.getByRole('button', { name: 'Next' }).click()
    await expect(guide.getByRole('heading', { name: 'Which Chrome profile' })).toBeVisible()
    // "Yes" reveals the dedicated-profile advice: the four costs verbatim +
    // the Chrome Help link with its real href.
    await guide.getByRole('button', { name: 'Yes', exact: true }).click()
    await expect(guide.getByText('You install this extension again in that profile.')).toBeVisible()
    await expect(guide.getByText('You sign in to every site again there.')).toBeVisible()
    await expect(guide.getByText('A window of that profile stays open while jobs run.')).toBeVisible()
    await expect(
      guide.getByText(
        'On sites that allow only one signed-in session at a time, a running job can end your own session in another window.',
      ),
    ).toBeVisible()
    const helpLink = guide.getByRole('link', { name: 'How to create a separate profile (Chrome Help)' })
    await expect(helpLink).toBeVisible()
    await expect(helpLink).toHaveAttribute('href', 'https://support.google.com/chrome/answer/2364827')
    // "No" toggles the answer: the normal-profile line replaces the costs —
    // and nothing else changes (still card 3).
    await guide.getByRole('button', { name: 'No', exact: true }).click()
    await expect(guide.getByText('Your normal profile is fine; runs use their own window.')).toBeVisible()
    await expect(guide.getByText('You install this extension again in that profile.')).toHaveCount(0)
    await expect(helpLink).toHaveCount(0)
    await expect(guide.locator('[data-onboarding-progress]')).toHaveText('Card 3 of 5')

    /* -------------------------------------------------------------- */
    /* Step 3 — card 4: allow the fixture site (the auto-grant build    */
    /* resolves the permission request) + the inline validation.        */
    /* -------------------------------------------------------------- */
    await guide.getByRole('button', { name: 'Next' }).click()
    await expect(guide.getByRole('heading', { name: 'Allow your first site' })).toBeVisible()
    const siteInput = guide.getByLabel('Site to allow')
    await siteInput.fill('portal.e2e.test')
    await guide.getByRole('button', { name: 'Allow on this site' }).click()
    await expect(
      guide.getByText('Chrome granted access to portal.e2e.test — approve a workflow for it when you are ready.'),
    ).toBeVisible()
    // The validation: a non-hostname is refused inline, before any grant.
    await siteInput.fill('not a host')
    await guide.getByRole('button', { name: 'Allow on this site' }).click()
    await expect(
      guide.getByText('"not a host" is not a bare hostname (lowercase, no port, no path) — e.g. portal.supplier.example.'),
    ).toBeVisible()
    // Valid again: the confirmation line returns.
    await siteInput.fill('portal.e2e.test')
    await guide.getByRole('button', { name: 'Allow on this site' }).click()
    await expect(
      guide.getByText('Chrome granted access to portal.e2e.test — approve a workflow for it when you are ready.'),
    ).toBeVisible()

    /* -------------------------------------------------------------- */
    /* Step 4 — card 5 → Done → status view; Help reopens from card 1;  */
    /* Skip → status view, marker stored.                               */
    /* -------------------------------------------------------------- */
    await guide.getByRole('button', { name: 'Next' }).click()
    await expect(guide.getByRole('heading', { name: 'What version 1 can do' })).toBeVisible()
    // The five lines verbatim (copy.ts whatVersion1CanDo).
    await expect(guide.getByText('It reads pages and saves files to your Downloads folder.')).toBeVisible()
    await expect(
      guide.getByText('It cannot change anything on a site: no clicks that submit, buy or delete, and it never sends data to a site.'),
    ).toBeVisible()
    await expect(
      guide.getByText(
        'It works on the one site (or sites) a workflow names, approved one workflow at a time — never all-sites access.',
      ),
    ).toBeVisible()
    await expect(guide.getByText('It asks you to sign in when a run needs it, and never sees or types your password.')).toBeVisible()
    await expect(
      guide.getByText('Nothing runs on our servers. Jobs run on your computer, in your Chrome, only while your computer is on.'),
    ).toBeVisible()

    await guide.getByRole('button', { name: 'Done' }).click()
    // The status view is back: the app header and the Workflows section.
    await expect(panel.getByRole('heading', { name: 'WebChores' })).toBeVisible()
    await expect(panel.locator('section[aria-label="Workflows"]')).toBeVisible()
    await expect(panel.locator('section.onboarding')).toHaveCount(0)

    // Help reopens the guide — ALWAYS from its first card.
    await panel.getByRole('button', { name: 'Help' }).click()
    await expect(panel.locator('section.onboarding')).toBeVisible()
    const reopened = panel.locator('section.onboarding')
    await expect(reopened.locator('[data-onboarding-progress]')).toHaveText('Card 1 of 5')
    await expect(reopened.getByRole('heading', { name: 'What it does and does not do' })).toBeVisible()

    // Skip ends it again — and the seen marker is stored either way.
    await reopened.getByRole('button', { name: 'Skip' }).click()
    await expect(panel.locator('section.onboarding')).toHaveCount(0)
    await expect(panel.locator('section[aria-label="Workflows"]')).toBeVisible()
    // Persistency, read through the page (chrome.storage exists in extension
    // pages): the marker carries an ISO moment after the skip.
    const marker = await readStorage<{ seenAt: string }>(panel, 'onboardingSeenAt')
    expect(Number.isNaN(Date.parse(marker?.seenAt ?? ''))).toBe(false)
  })

  test('after the guide, the recorder path works: skip → record on the fixture portal → stop saves', async ({
    runnerExtensionFresh: extension,
    portal,
  }) => {
    const origin = portalUrl(portal)
    const panel = await openSidePanel(extension.context, extension.extensionId)

    // Fresh profile → the guide; Skip lands on the status view (and stores
    // the marker — the authoring path is never blocked by the guide).
    await panel.getByRole('button', { name: 'Get started' }).click()
    await panel.getByRole('button', { name: '← Back' }).click()
    await expect(panel.locator('section[aria-label="Workflows"]')).toBeVisible()

    // The recorder spec's minimal start pattern: the recorder captures the
    // ACTIVE tab of the focused window, so the portal tab is opened AFTER
    // the panel and brought to front before the Record click.
    const portalPage = await extension.context.newPage()
    await portalPage.goto(origin) // signed-out portal → /signin
    await portalPage.bringToFront()
    await openRecordForm(panel)
    await panel.getByLabel('Site to record on').fill('portal.e2e.test')
    await panel.getByLabel('Workflow name').fill('Post-guide recording')
    await panel.getByRole('button', { name: 'Record' }).click()

    // Live: the card in the panel (the panel's poll may lag in a background
    // tab) and the REC badge. The origin grant is already true — the e2e
    // build's manifest grants *://*.portal.e2e.test/* at install — so Chrome
    // grants silently and the session starts.
    await expect(panel.locator('.recorder-live')).toBeVisible({ timeout: 20_000 })
    await pollFor<string>('the REC badge', () => readBadgeText(extension.context), (text) => text === 'REC')

    // Stop → saved (an empty recording is valid — the guide did not block
    // the authoring path; the recording itself is the recorder spec's job).
    await panel.getByRole('button', { name: 'Stop' }).click()
    await expect(panel.getByText('Recording saved.')).toBeVisible({ timeout: 20_000 })
    await pollFor<string>('the badge returning to idle after Stop', () => readBadgeText(extension.context), (text) => text === '')
    const recordings = await pollFor<Record<string, { name?: string }>>(
      'the saved recording in the recordings store',
      async () => (await readStorage<Record<string, { name?: string }>>(panel, 'recordings')) ?? {},
      (store) => Object.keys(store).length === 1,
    )
    const [workflowId] = Object.keys(recordings)
    expect(workflowId, 'one recording keyed by its workflow lineage').toBeTruthy()
    expect(recordings[workflowId as string]?.name).toBe('Post-guide recording')
    // The live session cleared with the stop.
    expect(await readStorage(panel, 'recorderSession')).toBeUndefined()
  })

  test('a scheduled import shows the sign-in expectation lines and the single-session note once per workflow', async ({
    runnerExtensionFresh: extension,
    portal,
  }) => {
    const origin = portalUrl(portal)
    const doc = validateWorkflowAgainstSchema(scheduledWorkflowDoc(origin, 1))
    const panel = await openSidePanel(extension.context, extension.extensionId)

    // Fresh profile → skip the guide → the status view with the real import
    // control.
    await panel.getByRole('button', { name: 'Get started' }).click()
    await panel.getByRole('button', { name: '← Back' }).click()
    await expect(panel.locator('section[aria-label="Workflows"]')).toBeVisible()

    /* -------------------------------------------------------------- */
    /* Step 6 — import through the panel's real file control → the       */
    /* approval screen: the Schedule section carries the two computed    */
    /* expectation lines AND the single-session note (early check on).   */
    /* -------------------------------------------------------------- */
    const workflowFile = test.info().outputPath('onboarding-scheduled.v1.workflow.json')
    writeFileSync(workflowFile, JSON.stringify(doc, null, 2))
    await openPanelPage(panel, 'Workflow files')
    await panel.getByLabel('Import workflow JSON').setInputFiles(workflowFile)

    const approvalScreen = panel.locator('section.approval')
    await expect(approvalScreen).toBeVisible()
    await expect(panel.getByRole('heading', { name: /Approve “Scheduled statement check” version 1/ })).toBeVisible()

    // The Schedule section: the wrapper div directly holding its heading.
    const scheduleSection = approvalScreen.locator('div:has(> h2:text-is("Schedule"))')
    // Daily cron → the subweekly hands-free line; the bank line is ALWAYS
    // appended (the extension does not guess the site type). Both verbatim
    // from onboarding/copy.ts expectations.
    await expect(
      scheduleSection.getByText('Daily or weekly: jobs are hands-free most of the time on sites that keep you signed in.'),
    ).toBeVisible()
    await expect(scheduleSection.getByText('Short-session sites such as banks ask you to sign in every time.')).toBeVisible()
    // The single-session note — its tail names the off-switch verbatim.
    await expect(
      scheduleSection.getByText('Switch the check off here if that happens.'),
    ).toBeVisible()

    // The note is once per workflow: the approval screen's mount recorded it
    // (fire-and-forget write) — poll storage for the marker.
    const shown = await pollFor<Record<string, string>>(
      'the single-session note marker in storage',
      async () => (await readStorage<Record<string, string>>(panel, 'singleSessionNoteShown')) ?? {},
      (marker) => marker[doc.id] !== undefined,
    )
    expect(Number.isNaN(Date.parse(shown[doc.id] ?? ''))).toBe(false)

    // Approve (the auto-grant resolves the permission request) → back to the
    // list, where the card says it is on schedule.
    await panel.getByRole('button', { name: 'Approve and grant access' }).click()
    await expect(approvalScreen).not.toBeVisible({ timeout: 20_000 })
    const row = panel.locator('section[aria-label="Workflows"] .workflow-row', { hasText: 'Scheduled statement check' })
    await expect(row).toBeVisible({ timeout: 20_000 })
    await expect(row.locator('.workflow-state')).toHaveText('On schedule')

    /* -------------------------------------------------------------- */
    /* Step 7 — the note is ONCE per workflow: import a version-2 doc    */
    /* (bumped version, same lineage) → the approval screen again. The   */
    /* note is GONE from the Schedule section while the two expectation  */
    /* lines are STILL there (they are computed, never persisted).       */
    /* -------------------------------------------------------------- */
    const v2 = validateWorkflowAgainstSchema(scheduledWorkflowDoc(origin, 2))
    const v2File = test.info().outputPath('onboarding-scheduled.v2.workflow.json')
    writeFileSync(v2File, JSON.stringify(v2, null, 2))
    await openPanelPage(panel, 'Workflow files')
    await panel.getByLabel('Import workflow JSON').setInputFiles(v2File)
    await expect(approvalScreen).toBeVisible()
    await expect(panel.getByRole('heading', { name: /Approve “Scheduled statement check” version 2/ })).toBeVisible()

    const scheduleSectionV2 = approvalScreen.locator('div:has(> h2:text-is("Schedule"))')
    await expect(
      scheduleSectionV2.getByText('Daily or weekly: jobs are hands-free most of the time on sites that keep you signed in.'),
    ).toBeVisible()
    await expect(scheduleSectionV2.getByText('Short-session sites such as banks ask you to sign in every time.')).toBeVisible()
    await expect(
      scheduleSectionV2.getByText('Switch the check off here if that happens.'),
    ).toHaveCount(0)

    // The marker still carries exactly this workflow id — once per WORKFLOW,
    // not per version (the v2 screen did not add an entry).
    const markerAfter = await readStorage<Record<string, string>>(panel, 'singleSessionNoteShown')
    expect(Object.keys(markerAfter ?? {})).toEqual([doc.id])
  })
})
