/**
 * The device's memory of items done (loops with `skipKnown`): written in the
 * same storage write as the `succeeded` record, by no other run, and purged
 * with its workflow.
 */
import { beforeEach, describe, expect, test } from 'vitest'
import { createRunState, type FakePageScript, type RunState } from '@bwa/interpreter'
import { validateWorkflow, workflowDocumentSchema, type WorkflowDocument } from '@bwa/workflow-schema'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import { deleteWorkflowRecord, loadRunHistory } from '../lib/stores'
import { MAX_DONE_ITEMS, applyDoneItemsCommit, loadDoneItemsMap, storageDoneItems, type DoneItemsMap } from './doneItemsStore'
import { makeHarness, portalDomain, type HostHarness } from './fakes'
import { recordRunOutcome } from './reporting'

const BASE = `https://${portalDomain()}`
const LIST = `${BASE}/jobs/`
const WF = 'wf_jobs'

function pages(numbers: number[]): FakePageScript[] {
  return [
    { urlPrefix: LIST, elements: numbers.map((k, index) => ({ locators: ['css=li a', `nth=${index + 1}|css=li a`], text: `job ${k}`, href: `${BASE}/job/${k}` })) },
    ...numbers.map((k) => ({ urlPrefix: `${BASE}/job/${k}`, elements: [{ locators: ['css=h1'], text: `Job ${k}` }] })),
  ]
}

function doc(): WorkflowDocument {
  const raw = {
    id: WF,
    schema: '1.0',
    version: 1,
    name: 'New jobs',
    kind: 'fetch',
    permissions: { domains: [portalDomain()], writes: false },
    inputs: {},
    steps: [
      { id: 'go', type: 'navigate', url: LIST, expect: { elementPresent: 'css=li a' } },
      { id: 'each', type: 'loop', each: ['css=li a'], maxIterations: 50, skipKnown: true, pause: { items: { unit: 'seconds', min: 0 } }, steps: ['open', 'back'] },
      { id: 'open', type: 'click', effect: 'read', open: 'address', target: { locators: ['nth={{each_item}}|css=li a'] }, expect: { elementPresent: 'css=h1' } },
      { id: 'back', type: 'navigate', url: '{{each_page_url}}', expect: { elementPresent: 'css=li a' } },
    ],
  }
  const validation = validateWorkflow(raw)
  if (!validation.ok) throw new Error(validation.errors.map((issue) => issue.message).join('; '))
  return workflowDocumentSchema.parse(raw)
}

function state(status: RunState['status'], extra: Partial<RunState> = {}): RunState {
  const base = createRunState({ runId: `run-${status}`, workflowId: WF, trigger: 'on-demand', startedAtDueRef: `${WF}@on-demand` })
  return { ...base, status, donePending: ['aaaa', 'bbbb'], ...extra }
}

const now = new Date('2026-12-23T10:00:00.000Z')
let driver: MemoryDriver

beforeEach(() => {
  driver = new MemoryDriver()
  setStorageDriver(driver)
})

describe('the commit', () => {
  test('a succeeded run remembers its items; the history record does not carry them', async () => {
    await recordRunOutcome(state('succeeded'), { now })
    expect(await loadDoneItemsMap()).toEqual({ [WF]: ['aaaa', 'bbbb'] })
    expect([...(await storageDoneItems().load(WF))]).toEqual(['aaaa', 'bbbb'])
    expect((await loadRunHistory()).at(-1)?.state.donePending).toBeUndefined()
  })

  test.each([
    ['failed', state('failed-and-notified')],
    ['stopped', state('stopped-by-user')],
    ['waiting', state('ask-human')],
    ['replay', { ...state('succeeded'), replay: true } as RunState],
    ['test run', state('succeeded', { eachLimit: 3 })],
  ])('a %s run remembers nothing', async (_name, run) => {
    await recordRunOutcome(run, { now })
    expect(await loadDoneItemsMap()).toEqual({})
  })

  test('the oldest identities go first at the cap, and one seen again is not doubled', () => {
    const map: DoneItemsMap = { [WF]: Array.from({ length: MAX_DONE_ITEMS }, (_, index) => `id${index}`) }
    applyDoneItemsCommit(map, { workflowId: WF, ids: ['id1', 'new'] })
    expect(map[WF]).toHaveLength(MAX_DONE_ITEMS)
    expect(map[WF]?.slice(-2)).toEqual(['id1', 'new'])
    expect(map[WF]?.[0]).toBe('id2')
  })
})

describe('over the host', () => {
  async function harness(numbers: number[]): Promise<HostHarness> {
    const h = await makeHarness({ pages: pages(numbers) })
    h.adapter.doneItems = storageDoneItems()
    await h.activate(doc())
    return h
  }

  async function runOnce(h: HostHarness): Promise<string[]> {
    const before = h.adapter.openedUrls.length
    expect((await h.host.runOnDemand(WF)).ok).toBe(true)
    for (let remaining = 40; remaining > 0; remaining--) await h.host.advanceActive({ type: 'step-completed' })
    expect((await loadRunHistory()).at(-1)?.state.status).toBe('succeeded')
    return h.adapter.openedUrls.slice(before).filter((url) => url.includes('/job/'))
  }

  test('the second run opens only what is new, and deleting the workflow forgets', async () => {
    const h = await harness([1, 2])
    expect(await runOnce(h)).toEqual([`${BASE}/job/1`, `${BASE}/job/2`])
    expect((await loadDoneItemsMap())[WF]).toHaveLength(2)

    // The list changes in place: the fake keeps the run's tab, as the browser does.
    const [list, ...jobs] = pages([3, 1, 2])
    ;(h.pages[0] as FakePageScript).elements = list?.elements
    h.pages.push(...jobs)
    expect(await runOnce(h)).toEqual([`${BASE}/job/3`])
    expect((await loadDoneItemsMap())[WF]).toHaveLength(3)
    expect(await runOnce(h)).toEqual([])

    await deleteWorkflowRecord(WF)
    expect(await loadDoneItemsMap()).toEqual({})
  })
})
