/**
 * add-workflow-memory tasks 4.1–4.4 through the REAL host, machine and stores
 * over MemoryDriver: remembered inputs resolve at run START, a second run of a
 * memory workflow waits for the first, the end of a run is merge → file →
 * single commit, and rows never reach history, the outbox or the log.
 */
import { describe, expect, test } from 'vitest'
import { createRunState, type FakeElement, type FakePageScript, type RunState } from '@bwa/interpreter'
import { validateWorkflow, workflowDocumentSchema, type WorkflowDocument } from '@bwa/workflow-schema'
import { addWaitingRun, loadResultOutbox, loadRunHistory, loadRunQueue } from '../lib/stores'
import { makeHarness, portalDomain, type HostHarness } from './fakes'
import { loadCollection, loadWorkflowMemory, storedInputValues } from './memoryStore'
import type { SaveFile } from './memoryRun'

const WF = 'wf_memory_host'
const SHOP = `https://${portalDomain()}/products`

function card(name: string, link: string): FakeElement {
  return {
    inside: 'grid',
    locators: ['role=listitem'],
    text: `${name} card`,
    rowCells: [
      { locator: 'role=heading', text: name },
      { locator: 'role=link', text: 'More', link },
    ],
  }
}

function shopPage(cards: FakeElement[]): FakePageScript {
  return { urlPrefix: SHOP, elements: [{ text: 'Products' }, { id: 'grid', role: 'list', text: 'Products' }, ...cards] }
}

function makeDoc(opts: { onEmpty?: 'stop' | 'accept'; mode?: 'append' | 'per_run'; remember?: boolean; version?: number } = {}): WorkflowDocument {
  const raw = {
    id: WF,
    schema: '1.0',
    version: opts.version ?? 1,
    name: 'Collect products',
    kind: 'fetch',
    permissions: { domains: [portalDomain()], writes: false },
    inputs: { page: { type: 'number', default: 1, ...(opts.remember === false ? {} : { remember: { add: 1 } }) } },
    steps: [
      { id: 'go', type: 'navigate', url: `${SHOP}?page={{page}}`, expect: { textVisible: 'Products', timeoutMs: 5000 } },
      {
        id: 'read',
        type: 'extract',
        set: 'products',
        target: { locators: ['role=listitem'], within: { role: 'list', containsText: 'Products' } },
        expect: { textVisible: 'Products', timeoutMs: 5000 },
      },
      {
        id: 'save',
        type: 'collect',
        source: 'products',
        columns: [
          { name: 'Name', locators: ['role=heading'] },
          { name: 'Link', locators: ['role=link'], read: 'link' },
        ],
        key: ['Link'],
        mode: opts.mode ?? 'append',
        onEmpty: opts.onEmpty ?? 'stop',
        saveAs: 'WebChores/products.csv',
      },
    ],
  }
  const validation = validateWorkflow(raw)
  if (!validation.ok) throw new Error(validation.errors.map((issue) => `${issue.code} ${issue.path}: ${issue.message}`).join('; '))
  return workflowDocumentSchema.parse(raw)
}

interface Saved {
  name: string
  text: string
  conflictAction?: string
}

function recorder(opts: { failWith?: string } = {}): { saved: Saved[]; saveFile: SaveFile } {
  const saved: Saved[] = []
  return {
    saved,
    saveFile: async (name, bytes, _mime, options) => {
      if (opts.failWith !== undefined) throw new Error(opts.failWith)
      saved.push({ name, text: new TextDecoder().decode(bytes), ...(options?.conflictAction !== undefined ? { conflictAction: options.conflictAction } : {}) })
      return { filename: name, size: bytes.length } as never
    },
  }
}

async function harness(saveFile: SaveFile, cards: FakeElement[] = [card('Anvil', 'https://shop.example/anvil')]): Promise<HostHarness> {
  return makeHarness({ pages: [shopPage(cards)], grantedPermissions: ['downloads'], saveFile })
}

async function drive(h: HostHarness, steps = 3): Promise<void> {
  for (let remaining = steps; remaining > 0; remaining--) await h.host.advanceActive({ type: 'step-completed' })
}

function setCards(h: HostHarness, cards: FakeElement[]): void {
  const page = h.pages[0]
  if (page === undefined) throw new Error('no page')
  page.elements = shopPage(cards).elements ?? []
}

describe('task 4.1: remembered inputs resolve at run start', () => {
  test('two queued runs read pages 1 and 2, in order', async () => {
    const { saveFile } = recorder()
    const h = await harness(saveFile)
    const doc = makeDoc()
    await h.activate(doc)
    // Queue two runs back to back: the second must not read before the first finished.
    expect((await h.host.runOnDemand(WF)).ok).toBe(true)
    expect((await h.host.runOnDemand(WF)).ok).toBe(true)
    expect(await loadRunQueue()).toHaveLength(1) // the second waits in the queue
    await drive(h)
    setCards(h, [card('Bolt', 'https://shop.example/bolt')])
    await drive(h)
    const history = await loadRunHistory()
    const pages = history.map((record) => record.state.resolvedInputs.page)
    expect(pages).toEqual(['1', '2'])
    expect((await storedInputValues(WF, doc.inputs)).page).toBe('3')
  })

  test('a value the user sets by hand is used for that run and does not move memory', async () => {
    const { saveFile } = recorder()
    const h = await harness(saveFile)
    const doc = makeDoc()
    await h.activate(doc)
    expect((await h.host.runOnDemand(WF, { inputs: { page: '7' } })).ok).toBe(true)
    await drive(h)
    const record = (await loadRunHistory()).at(-1)
    expect(record?.state.resolvedInputs.page).toBe('7')
    expect(record?.state.status).toBe('succeeded')
    expect((await storedInputValues(WF, doc.inputs)).page).toBeUndefined()
    // Rows still collected.
    expect((await loadCollection(WF, 'save'))?.rows).toHaveLength(1)
  })

  test('submitting the prefilled value untouched still moves memory', async () => {
    const { saveFile } = recorder()
    const h = await harness(saveFile)
    const doc = makeDoc()
    await h.activate(doc)
    await h.host.runOnDemand(WF, { inputs: { page: '1' } }) // equals the default
    await drive(h)
    expect((await storedInputValues(WF, doc.inputs)).page).toBe('2')
  })
})

describe('task 4.2: one unfinished run per memory workflow', () => {
  test('a second run stays queued while the first is active; diagnostics are not held', async () => {
    const { saveFile } = recorder()
    const h = await harness(saveFile)
    await h.activate(makeDoc())
    await h.host.runOnDemand(WF)
    await h.host.runOnDemand(WF)
    expect((await loadRunQueue()).map((entry) => entry.workflowId)).toEqual([WF])
    await h.host.runOnDemand(WF, { trial: true })
    // The trial ran past the held second run? It queues behind the active run's slot, but is not held by memory.
    const queue = await loadRunQueue()
    expect(queue.some((entry) => entry.trial !== undefined)).toBe(true)
  })
})

describe('task 4.2 (continued): other workflows are not held', () => {
  test('while a memory run WAITS, a second run of it stays queued and another workflow starts', async () => {
    const { saveFile } = recorder()
    const h = await harness(saveFile)
    await h.activate(makeDoc())
    const plain = workflowDocumentSchema.parse({
      id: 'wf_plain_other',
      schema: '1.0',
      version: 1,
      name: 'Plain',
      kind: 'fetch',
      permissions: { domains: [portalDomain()], writes: false },
      inputs: {},
      steps: [{ id: 'go', type: 'navigate', url: SHOP, expect: { textVisible: 'Products', timeoutMs: 5000 } }],
    })
    await h.activate(plain)
    // A first run of the memory workflow is waiting (its slot is free).
    const waiting = createRunState({
      runId: 'run-waiting',
      workflowId: WF,
      trigger: 'on-demand',
      startedAtDueRef: `${WF}@on-demand:2026-11-25T08:00:00.000Z`,
      resolvedInputs: { page: '1' },
    })
    await addWaitingRun({ ...waiting, status: 'sign-in-requested', waiting: { reason: 'sign-in', stepId: 'go' } } as RunState)
    await h.host.enqueue(h.entryFor(makeDoc(), 'run-second'))
    await h.host.enqueue(h.entryFor(plain, 'run-plain'))
    // The other workflow ran (a one-step run ends at once); the held run did not start.
    expect((await loadRunHistory()).map((record) => [record.runId, record.state.status])).toEqual([['run-plain', 'succeeded']])
    expect((await loadRunQueue()).map((entry) => entry.runId)).toEqual(['run-second'])
  })
})

describe('task 4.3 (continued): a worker stop around the file', () => {
  test('stopped BEFORE the file is written: nothing is committed and the next run starts clean', async () => {
    const { saved, saveFile } = recorder()
    const h = await harness(saveFile)
    const doc = makeDoc()
    await h.activate(doc)
    await h.host.runOnDemand(WF)
    // The worker stops before the last step finishes: the run never reached its end.
    await h.host.advanceActive({ type: 'step-completed' })
    await h.host.recoverRuns({ interruptionReason: 'chrome-restart' })
    expect(saved).toHaveLength(0)
    expect(await loadCollection(WF, 'save')).toBeUndefined()
    expect((await storedInputValues(WF, doc.inputs)).page).toBeUndefined()
  })

  test('stopped AFTER the file is written but before the commit: the next run writes the same rows once', async () => {
    const { saved, saveFile } = recorder()
    const h = await harness(saveFile)
    const doc = makeDoc()
    await h.activate(doc)
    const setMany = h.driver.setMany.bind(h.driver)
    let crash = true
    h.driver.setMany = async (entries: Record<string, unknown>) => {
      if (crash && 'workflowMemory' in entries) {
        crash = false
        throw new Error('worker stopped')
      }
      return setMany(entries)
    }
    await h.host.runOnDemand(WF)
    await drive(h)
    expect(saved).toHaveLength(1) // the file was written, the commit was not
    expect(await loadCollection(WF, 'save')).toBeUndefined()
    // The next run reads the SAME page and rewrites the whole file: no row appears twice.
    await h.host.runOnDemand(WF)
    await drive(h)
    expect(saved).toHaveLength(2)
    expect(saved[1]?.text).toBe(saved[0]?.text)
    expect((await loadCollection(WF, 'save'))?.rows).toHaveLength(1)
  })
})

describe('task 4.3: merge, then file, then one commit', () => {
  test('a successful run writes the file and commits the collection, the next value and the record in ONE write', async () => {
    const { saved, saveFile } = recorder()
    const h = await harness(saveFile)
    const doc = makeDoc()
    await h.activate(doc)
    await h.host.runOnDemand(WF)
    await drive(h)
    expect(saved).toHaveLength(1)
    expect(saved[0]?.name).toBe('WebChores/products.csv')
    expect(saved[0]?.conflictAction).toBe('overwrite')
    expect(saved[0]?.text).toContain('Anvil')
    const commits = h.driver.setManyCalls.filter((keys) => keys.includes('runHistory') && keys.includes('workflowMemory'))
    expect(commits).toHaveLength(1)
    expect(commits[0]).toContain('collection:wf_memory_host:save')
    expect((await loadWorkflowMemory(WF)).collections).toEqual(['save'])
    expect((await storedInputValues(WF, doc.inputs)).page).toBe('2')
  })

  test('a failed file save fails the run and changes nothing', async () => {
    const { saveFile } = recorder({ failWith: 'disk full' })
    const h = await harness(saveFile)
    const doc = makeDoc()
    await h.activate(doc)
    await h.host.runOnDemand(WF)
    await drive(h)
    const record = (await loadRunHistory()).at(-1)
    expect(record?.state.status).toBe('failed-and-notified')
    expect(record?.state.failure?.code).toBe('FILE_SAVE_FAILED')
    expect(record?.state.failure?.message).toContain('WebChores/products.csv')
    expect(await loadCollection(WF, 'save')).toBeUndefined()
    expect((await storedInputValues(WF, doc.inputs)).page).toBeUndefined()
  })

  test('a run without a saver fails naming the file instead of succeeding', async () => {
    const h = await makeHarness({ pages: [shopPage([card('Anvil', 'https://shop.example/anvil')])], grantedPermissions: ['downloads'] })
    await h.activate(makeDoc())
    await h.host.runOnDemand(WF)
    await drive(h)
    expect((await loadRunHistory()).at(-1)?.state.failure?.code).toBe('FILE_SAVE_FAILED')
  })

  test('a failed storage write fails the run and leaves memory as it was', async () => {
    const { saveFile } = recorder()
    const h = await harness(saveFile)
    const doc = makeDoc()
    await h.activate(doc)
    const setMany = h.driver.setMany.bind(h.driver)
    let refused = false
    h.driver.setMany = async (entries: Record<string, unknown>) => {
      if (!refused && 'workflowMemory' in entries) {
        refused = true
        throw new Error('quota exceeded')
      }
      return setMany(entries)
    }
    await h.host.runOnDemand(WF)
    await drive(h)
    const record = (await loadRunHistory()).at(-1)
    expect(record?.state.status).toBe('failed-and-notified')
    expect(record?.state.failure?.code).toBe('MEMORY_WRITE_FAILED')
    expect(await loadCollection(WF, 'save')).toBeUndefined()
    expect((await storedInputValues(WF, doc.inputs)).page).toBeUndefined()
  })

  test('a full collection fails the run, removes nothing and keeps the schedule from repeating it', async () => {
    const { saveFile } = recorder()
    const h = await harness(saveFile)
    const doc = makeDoc()
    await h.activate(doc)
    // Pre-fill the stored collection to the limit.
    const rows = Array.from({ length: 10_000 }, (_, i) => [`n${i}`, `https://shop.example/${i}`])
    await h.driver.set('workflowMemory', { [WF]: { values: {}, collections: ['save'] } })
    await h.driver.set(`collection:${WF}:save`, { columns: ['Name', 'Link'], rows, file: 'WebChores/products.csv', separator: 'comma', updatedAt: '2026-11-24T00:00:00.000Z' })
    await h.host.runOnDemand(WF)
    await drive(h)
    const record = (await loadRunHistory()).at(-1)
    expect(record?.state.status).toBe('failed-and-notified')
    expect(record?.state.failure?.code).toBe('COLLECTION_FULL')
    expect((await loadCollection(WF, 'save'))?.rows).toHaveLength(10_000)
  })

  test('an empty list ends the run NO_MORE_ROWS and the value stays', async () => {
    const { saveFile } = recorder()
    const h = await harness(saveFile, [])
    const doc = makeDoc()
    await h.activate(doc)
    await h.host.runOnDemand(WF)
    await drive(h)
    const record = (await loadRunHistory()).at(-1)
    expect(record?.state.failure?.code).toBe('NO_MORE_ROWS')
    expect((await storedInputValues(WF, doc.inputs)).page).toBeUndefined()
  })

  test('onEmpty accept: an empty page succeeds and moves nothing', async () => {
    const { saved, saveFile } = recorder()
    const h = await harness(saveFile, [])
    const doc = makeDoc({ onEmpty: 'accept' })
    await h.activate(doc)
    await h.host.runOnDemand(WF)
    await drive(h)
    expect((await loadRunHistory()).at(-1)?.state.status).toBe('succeeded')
    expect(saved).toHaveLength(0)
    expect((await storedInputValues(WF, doc.inputs)).page).toBeUndefined()
  })

  test('per_run mode writes a dated file with uniquify and keeps no collection', async () => {
    const { saved, saveFile } = recorder()
    const h = await harness(saveFile)
    await h.activate(makeDoc({ mode: 'per_run' }))
    await h.host.runOnDemand(WF)
    await drive(h)
    expect(saved[0]?.name).toMatch(/^WebChores\/products-\d{4}-\d{2}-\d{2}\.csv$/)
    expect(saved[0]?.conflictAction).toBe('uniquify')
    expect(await loadCollection(WF, 'save')).toBeUndefined()
  })
})

describe('task 4.4: rows stay out of history and the outbox; diagnostics never commit', () => {
  test('the history record and the outbox hold no rows', async () => {
    const { saveFile } = recorder()
    // The extract step's variable holds the row text ('Secret Widget card'): it must not reach history.
    const h = await harness(saveFile, [card('Secret Widget', 'https://shop.example/secret')])
    await h.activate(makeDoc())
    await h.host.runOnDemand(WF)
    await drive(h)
    const record = (await loadRunHistory()).at(-1)
    expect(record?.state.collectPending).toBeUndefined()
    expect(record?.state.vars.products).toBeUndefined()
    expect(JSON.stringify(await loadRunHistory())).not.toContain('Secret Widget')
    expect(JSON.stringify(await loadResultOutbox())).not.toContain('Secret Widget')
  })

  test('a trial run reads memory but never writes it', async () => {
    const { saved, saveFile } = recorder()
    const h = await harness(saveFile)
    const doc = makeDoc()
    await h.activate(doc)
    await h.host.runOnDemand(WF, { trial: true })
    await drive(h)
    expect(saved).toHaveLength(0)
    expect(await loadCollection(WF, 'save')).toBeUndefined()
    expect((await storedInputValues(WF, doc.inputs)).page).toBeUndefined()
  })
})
