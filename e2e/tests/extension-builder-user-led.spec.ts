import { expect, test } from '../support/fixtures.js'
import { portalUrl } from '../support/harness.js'
import { openSidePanel, panelRequest } from '../support/runner.js'

/**
 * The user-led guided builder (add-user-led-builder-steps), end to end on the
 * fixture portal in a real Chromium with the real extension. Only the model's
 * answers are scripted. One session walks through: a first instruction the AI
 * says needs nothing, a refused "That's everything", a two-step instruction
 * (the AI marks the last step), a suggestion, a page moved by hand and the
 * way back, the two standing questions and a passing test run.
 */

interface Status {
  status: string
  pendingRequest: { text: string } | null
  instruction: { kind: string; text: string } | null
  steps: string[]
  movedByHand: { from: string; to: string } | null
  notice: string | null
  error: string | null
  draft: { replayPassed: boolean | null; replayError?: string } | null
  standingAnswers: unknown
}

test('the user leads one instruction at a time, to a workflow that passes its test run', async ({ runnerExtension, portal }) => {
  test.setTimeout(240_000)
  const { context, background } = runnerExtension
  const notices = `${portalUrl(portal)}/notices`
  const page = await context.newPage()
  await page.goto(notices)
  await expect(page.getByRole('table', { name: 'Notices' })).toBeVisible()
  const panel = await openSidePanel(context, runnerExtension.extensionId)
  await page.bringToFront()

  const state = async (): Promise<Status> => (await panelRequest<{ session: Status }>(panel, { type: 'builder-get-state' })).session
  const send = async (message: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const reply = await panelRequest<Record<string, unknown>>(panel, message)
    expect(reply, JSON.stringify(message)).toMatchObject({ ok: true })
    return reply
  }
  const settle = async (): Promise<string> => {
    await expect.poll(async () => (await state()).status, { timeout: 60_000 }).not.toMatch(/first-request|proposing|running/)
    return (await state()).status
  }
  const script = (...answers: object[]) =>
    background.evaluate((values) => {
      ;(globalThis as unknown as { __bwa_test_builderAnswers: string[] }).__bwa_test_builderAnswers = values
    }, answers.map((answer) => '```json\n' + JSON.stringify(answer) + '\n```'))
  const requestsSent = () =>
    background.evaluate(() => (globalThis as unknown as { __bwa_test_builderAnswers?: string[] }).__bwa_test_builderAnswers?.length ?? 0)

  // 1. The first instruction. Nothing is sent until the user sends the first request.
  await send({ type: 'builder-start', name: 'Notices', instruction: 'I am already on the notices page', goal: 'read the notices heading', provider: 'hosted' })
  await expect.poll(async () => (await state()).status).toBe('first-request')
  const first = (await state()).pendingRequest?.text ?? ''
  const heading = /"id": "(e\d+)",\s+"role": "heading",\s+"name": "Notices"/.exec(first)?.[1]
  expect(heading, first.slice(-2000)).toBeDefined()
  const extract = (value: string, last = false) => ({
    say: '',
    action: { kind: 'extract', target: heading, value, expect: { text: 'The heading' }, ...(last ? { last: true } : {}) },
  })
  await script({ say: 'Nothing to do here.', done: true })
  await send({ type: 'builder-send-request' })
  expect(await settle(), (await state()).error ?? '').toBe('next-step')
  expect((await state()).steps).toEqual([])

  // 2. "That's everything" is refused in plain words: no AI call, nothing saved or read yet.
  await script()
  await send({ type: 'builder-finish', anyway: true })
  expect(await state()).toMatchObject({ status: 'next-step' })
  expect((await state()).notice).toContain('does not save or read anything yet')
  expect(await requestsSent()).toBe(0)

  // 3. A two-step instruction: the first step is confirmed and the AI goes on;
  //    it marks the second as the last, and confirming that sends nothing.
  await script(extract('title'), extract('again', true))
  await send({ type: 'builder-next-step', text: 'read the heading, twice' })
  expect(await settle(), (await state()).error ?? '').toBe('confirm')
  await send({ type: 'builder-confirm-step' })
  expect(await settle(), (await state()).error ?? '').toBe('confirm')
  await send({ type: 'builder-confirm-step' })
  expect(await state()).toMatchObject({ status: 'next-step', instruction: null })
  expect((await state()).steps).toHaveLength(2)
  expect(await requestsSent()).toBe(0) // both scripted answers were used, none is left over

  // 4. A suggestion gives one step and waits again.
  await script(extract('third'))
  await send({ type: 'builder-suggest-step' })
  expect(await settle(), (await state()).error ?? '').toBe('confirm')
  await send({ type: 'builder-confirm-step' })
  expect(await state()).toMatchObject({ status: 'next-step', instruction: null })
  expect((await state()).steps).toHaveLength(3)

  // 5. The page is moved by hand while the panel waits: it is flagged, nothing is sent,
  //    and "Go back" returns to the page where the last step ended.
  await page.goto(`${notices}?items=4`)
  await script({ say: 'Fine.', done: true })
  await send({ type: 'builder-next-step', text: 'check that the page is right' })
  expect(await state()).toMatchObject({ status: 'next-step', movedByHand: { to: `${notices}?items=4` } })
  expect(await requestsSent()).toBe(1) // the answer is still unused: nothing was sent
  await send({ type: 'builder-next-step', text: 'check that the page is right', whenMoved: 'go-back' })
  expect(await settle(), (await state()).error ?? '').toBe('next-step')
  expect(page.url()).toBe(notices)
  expect((await state()).movedByHand).toBeNull()

  // 6. Now it can finish; the two standing questions are asked once, with nothing chosen yet.
  await send({ type: 'builder-finish', anyway: true })
  expect(await state()).toMatchObject({ status: 'standing-questions', standingAnswers: null })
  await panelRequest(panel, { type: 'builder-standing-answers', nothingFound: 'stop', several: 'ask' })

  // 7. The workflow built from the confirmed steps passes its test run.
  await expect.poll(async () => (await state()).status, { timeout: 100_000 }).toMatch(/draft-ready|replay-failed|error/)
  const end = await state()
  expect(end, JSON.stringify({ error: end.error, draft: end.draft })).toMatchObject({ status: 'draft-ready', draft: { replayPassed: true } })
})
