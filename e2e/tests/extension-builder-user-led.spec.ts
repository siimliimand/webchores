import { builderDriver } from '../support/builder.js'
import { expect, test } from '../support/fixtures.js'
import { portalUrl } from '../support/harness.js'
import { openSidePanel, panelRequest } from '../support/runner.js'

/**
 * The guided builder, one element and one step at a time, end to end on the
 * fixture portal in a real Chromium with the real extension. Only the model's
 * answers are scripted. One session walks through: a refused "That's
 * everything", an element the AI needs no step for, a step from a description,
 * a step from a button, pausing, a page moved by hand and the way back, the
 * two standing questions and a passing test run.
 */

test('the user points at one element at a time, to a workflow that passes its test run', async ({ runnerExtension, portal }) => {
  test.setTimeout(240_000)
  const { context, background } = runnerExtension
  const notices = `${portalUrl(portal)}/notices`
  const page = await context.newPage()
  await page.goto(notices)
  await expect(page.getByRole('table', { name: 'Notices' })).toBeVisible()
  const panel = await openSidePanel(context, runnerExtension.extensionId)
  await page.bringToFront()
  const { state, send, script, point, describe, confirm, finish } = builderDriver(panel, background)
  const heading = page.getByRole('heading', { name: 'Notices', exact: true })

  // 1. Starting sends nothing and points at once. Finishing now is refused in plain words.
  await send({ type: 'builder-start', name: 'Notices', goal: 'read the notices heading', provider: 'hosted' })
  expect(await state()).toMatchObject({ status: 'pick', turnsUsed: 0, stepList: [] })
  await send({ type: 'builder-finish', anyway: true })
  expect((await state()).notice).toContain('does not save or read anything yet')
  expect((await state()).status).toBe('pick')

  // 2. Nothing can be asked without an element.
  expect(await panelRequest(panel, { type: 'builder-pick-choice', instruction: 'read the heading' })).toMatchObject({ ok: false })

  // 3. An element the AI needs no step for: nothing is added and the session points again.
  await point(heading)
  await script({ say: 'Nothing to do here.', done: true })
  expect(await describe('I am already on the notices page')).toBe('pick')
  expect(await state()).toMatchObject({ stepList: [], turnsUsed: 1 })

  // 4. A description makes one step, however much the AI would like to do.
  const extract = (value: string) => ({ say: '', action: { kind: 'extract', target: '@picked', value, expect: { text: 'The heading' } } })
  await point(heading)
  await script(extract('title'), extract('again'))
  expect(await describe('read the heading, twice')).toBe('confirm')
  await confirm()
  await expect.poll(async () => (await state()).status).toBe('pick')
  expect(await state()).toMatchObject({ stepCount: 1, turnsUsed: 2 })

  // 5. A button makes a step without the AI.
  await point(heading)
  await send({ type: 'builder-pick-action', action: 'read', name: 'again' })
  await confirm()
  expect(await state()).toMatchObject({ stepCount: 2, turnsUsed: 2 })

  // 6. Esc pauses, so the page works again; a page moved by hand is asked about, and "Go back" returns.
  await page.keyboard.press('Escape')
  await expect.poll(async () => (await state()).status).toBe('next-step')
  await page.goto(`${notices}?items=4`)
  await send({ type: 'builder-pick-start' })
  expect(await state()).toMatchObject({ status: 'next-step', movedByHand: { to: `${notices}?items=4` } })
  await send({ type: 'builder-pick-start', whenMoved: 'go-back' })
  expect(page.url()).toBe(notices)
  expect(await state()).toMatchObject({ status: 'pick', movedByHand: null })

  // 7. A page that loads while pointing is noticed by itself.
  await page.goto(`${notices}?items=4`)
  await expect.poll(async () => (await state()).movedByHand?.to, { timeout: 15_000 }).toBe(`${notices}?items=4`)
  await send({ type: 'builder-pick-start', whenMoved: 'go-back' })

  // 8. The two standing questions, then the workflow passes its test run.
  const end = await finish('ask')
  expect(end, JSON.stringify({ error: end.error, draft: end.draft })).toMatchObject({ status: 'draft-ready', draft: { replayPassed: true } })
})
