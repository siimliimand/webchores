import path from 'node:path'

import type { Locator, Page, Worker } from 'playwright'

import { expect } from './fixtures.js'
import { panelRequest } from './runner.js'

export interface BuilderStep {
  id: string
  kind: string
  value?: string
  canChange?: boolean
}

/** What the builder tests read of the session (the panel's own view of it). */
export interface BuilderStatus {
  status: string
  turnsUsed: number
  pendingRequest: { text: string } | null
  proposal: { leavesTo?: string; siteUnknown?: boolean; siteHint?: string; each?: { count: number; names: string[] } } | null
  stepResult: { checks: { expectedMet: boolean }; conditionMatched?: boolean; readText?: string } | null
  picked: { id: string; name: string } | null
  pickedGroup: { count: number; chosen: boolean; choosable: boolean; lastClick?: string } | null
  pickedPager?: boolean
  change?: { stepId: string; title: string; broken: unknown } | null
  openRepeat?: { count: number } | null
  tabs?: { names: string[]; active: string } | null
  openPath?: { side: 'then' | 'else'; name: string; steps: number; fits?: boolean | null; canFind?: boolean } | null
  trial?: { items: Array<{ item: number; values: unknown[]; matched: boolean | null; failed?: unknown }>; ended: string } | null
  stepList: Array<BuilderStep | { steps: BuilderStep[] }>
  stepCount?: number
  replayRemoves?: string[]
  movedByHand: { from: string; to: string } | null
  tabMove?: { site: string }
  notice: string | null
  moneyBlocked: string | null
  error: string | null
  draft: { replayPassed: boolean | null; replayError?: string } | null
  standingAnswers: unknown
}

/** Drives one guided session through the panel's messages: the user points, the model's answers are scripted. */
export function builderDriver(panel: Page, background: Worker) {
  const state = async (): Promise<BuilderStatus> => (await panelRequest<{ session: BuilderStatus }>(panel, { type: 'builder-get-state' })).session
  const send = async (message: Record<string, unknown>): Promise<void> => {
    const reply = await panelRequest(panel, message)
    expect(reply, `${JSON.stringify(message)} -> ${JSON.stringify(reply)}`).toMatchObject({ ok: true })
  }
  const settle = async (): Promise<string> => {
    await expect.poll(async () => (await state()).status, { timeout: 60_000 }).not.toMatch(/proposing|running/)
    return (await state()).status
  }
  /** Every click and download says whether it moves money; the scripted ones do not, unless the test says so. */
  const withMoney = (answer: object): object => {
    const action = (answer as { action?: { kind: string; money?: object } }).action
    if (action === undefined || action.money !== undefined || !['click', 'download'].includes(action.kind)) return answer
    return { ...answer, action: { ...action, money: { moves: false, why: 'It only opens or shows something.' } } }
  }
  /** In an answer, `@picked` is the element the user pointed at, `@id(role|name)` one of the outline. */
  const script = (...answers: object[]): Promise<void> => scriptRaw(answers.map(fenced))
  const fenced = (answer: object): string => '```json\n' + JSON.stringify(withMoney(answer)) + '\n```'
  /** The answer comes after `ms`, like from a slow model. */
  const scriptSlow = (ms: number, answer: object): Promise<void> => scriptRaw([`@wait(${ms})${fenced(answer)}`])
  const scriptRaw = (texts: string[]): Promise<void> =>
    background.evaluate((values) => {
      ;(globalThis as unknown as { __bwa_test_builderAnswers: string[] }).__bwa_test_builderAnswers = values
    }, texts)
  /** Clicks an element on the page while the session points; the page never gets the click. */
  const point = async (element: Locator): Promise<void> => {
    await expect.poll(async () => (await state()).status, { timeout: 30_000 }).toBe('pick')
    await element.click()
    await expect.poll(async () => (await state()).picked?.id, { timeout: 15_000 }).toBeDefined()
  }
  /** Says what should happen with the picked element; the first request of a session is sent as well. */
  const describe = async (instruction: string): Promise<string> => {
    await send({ type: 'builder-pick-choice', instruction })
    if ((await settle()) === 'first-request') {
      await send({ type: 'builder-send-request' })
      await settle()
    }
    return (await state()).status
  }
  /** The user's words about the picked element and the model's scripted answer to them. */
  const ask = async (instruction: string, answer: object): Promise<string> => {
    await script({ say: '', ...answer })
    return describe(instruction)
  }
  const approveIfAsked = async (): Promise<string> => {
    if ((await settle()) !== 'approval') return (await state()).status
    await send({ type: 'builder-approve-step' })
    return settle()
  }
  const confirm = async (extra: Record<string, unknown> = {}): Promise<void> => {
    expect(await approveIfAsked(), JSON.stringify(await state())).toBe('confirm')
    await send({ type: 'builder-confirm-step', ...extra })
    expect(await state(), (await state()).error ?? '').toMatchObject({ instruction: null })
  }
  /** "That's everything", the two questions, and the test run of the draft. */
  const finish = async (several: 'stop' | 'ask' = 'stop'): Promise<BuilderStatus> => {
    await send({ type: 'builder-finish', anyway: true })
    expect(await settle(), (await state()).error ?? (await state()).notice ?? '').toBe('standing-questions')
    await panelRequest(panel, { type: 'builder-standing-answers', nothingFound: 'stop', several })
    await expect.poll(async () => (await state()).status, { timeout: 100_000 }).toMatch(/draft-ready|replay-failed|error/)
    return state()
  }
  return { state, send, settle, script, scriptSlow, point, describe, ask, approveIfAsked, confirm, finish }
}

/** The answers a model gives for the usual steps on the picked element. */
export const answers = {
  open: (each = false): object => ({ action: { kind: 'click', target: '@picked', ...(each ? { each: true } : {}), expect: { text: 'The page it leads to' } } }),
  read: (value: string, each = false): object => ({ action: { kind: 'extract', target: '@picked', value, ...(each ? { each: true } : {}), expect: { text: 'The value' } } }),
  download: (): object => ({ action: { kind: 'download', target: '@picked', expect: { text: 'The file' } } }),
}

/** Pictures of the panel for the eye: set BWA_SHOTS to a folder. */
export async function screenshots(panel: Page, name: string): Promise<void> {
  const folder = process.env.BWA_SHOTS
  if (folder === undefined) return
  const before = panel.viewportSize()
  for (const colorScheme of ['light', 'dark'] as const) {
    for (const width of [320, 420]) {
      await panel.emulateMedia({ colorScheme })
      await panel.setViewportSize({ width, height: 900 })
      await panel.screenshot({ path: path.join(folder, `${name}-${colorScheme}-${width}.png`), fullPage: true })
    }
  }
  await panel.emulateMedia({ colorScheme: 'light' })
  if (before !== null) await panel.setViewportSize(before)
}
