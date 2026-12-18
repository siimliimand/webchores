import { beforeEach, describe, expect, test } from 'vitest'
import { MemoryDriver, setStorageDriver, getStorageDriver } from '../lib/storage'
import { FakeGoogle, fakeAuth } from './fakeGoogle'
import { createGoogleSender, googleSendAlarmName, parseGoogleSendAlarm } from './sender'
import { googleWaitingKey, loadWaitingRows, makeBatches, lineOf, type WaitingRows } from './waiting'
import { saveGoogleChoice } from './choice'
import type { AlarmsDep } from '../host/types'

let google: FakeGoogle
let driver: MemoryDriver
let alarms: Map<string, number>
const alarmsDep: AlarmsDep = {
  create: (name, info) => void alarms.set(name, info.when ?? 0),
  clear: async (name) => alarms.delete(name),
  get: async (name) => (alarms.has(name) ? { name, scheduledTime: alarms.get(name)! } : undefined),
} as AlarmsDep
const NOW = new Date('2026-12-16T10:00:00Z')
let ids = 0
const sender = (extra: { stopped?: () => Promise<boolean> } = {}) =>
  createGoogleSender({ google: { fetch: google.fetch as typeof fetch, auth: fakeAuth(google) }, alarms: alarmsDep, now: () => NOW, ...extra })

async function waitWith(kind: 'google_sheet' | 'google_doc', rows: Array<Record<string, string>>): Promise<void> {
  const record: WaitingRows = {
    kind, marker: 'webchores:wf:row', columns: ['Title', 'Price'], numbers: ['Price'], attempts: 0,
    batches: makeBatches(rows, () => `b${++ids}`),
  }
  await driver.set(googleWaitingKey('wf', 'row'), record)
}
beforeEach(() => {
  google = new FakeGoogle()
  driver = new MemoryDriver()
  setStorageDriver(driver)
  alarms = new Map()
  ids = 0
})

describe('sending waiting rows (task 7.4)', () => {
  test('a Sheet gets its rows, the waiting record is gone, no alarm is left', async () => {
    google.addSheet('s1')
    await saveGoogleChoice('wf', 'row', { kind: 'google_sheet', fileId: 's1', name: 'Ads', sheetId: 0, sheetTitle: 'Sheet1' })
    await waitWith('google_sheet', [{ Title: 'Bike', Price: '12' }])
    const summary = await sender().sendStep('wf', 'row')
    expect(summary).toEqual({ sent: 1, remaining: 0 })
    expect(google.sheet('s1').tabs[0]!.rows).toEqual([['Title', 'Price'], ['Bike', 12]])
    expect(await loadWaitingRows('wf', 'row')).toBeUndefined()
    expect(alarms.size).toBe(0)
  })

  test('a Doc gets a line for each row', async () => {
    google.addDoc('d1')
    await saveGoogleChoice('wf', 'row', { kind: 'google_doc', fileId: 'd1', name: 'Notes' })
    await waitWith('google_doc', [{ Title: 'Bike', Price: '12' }])
    await sender().sendStep('wf', 'row')
    expect(google.doc('d1').text).toBe('Bike – 12')
  })

  test('no connection: the rows stay, a retry alarm is armed after 1, then 5 minutes', async () => {
    google.addSheet('s1')
    await saveGoogleChoice('wf', 'row', { kind: 'google_sheet', fileId: 's1', name: 'Ads', sheetId: 0, sheetTitle: 'Sheet1' })
    await waitWith('google_sheet', [{ Title: 'Bike', Price: '12' }])
    google.failNext(503)
    expect((await sender().sendStep('wf', 'row')).failure).toBe('retry-later')
    expect(alarms.get(googleSendAlarmName('wf', 'row'))).toBe(NOW.getTime() + 60_000)
    google.failNext(500)
    await sender().handleAlarm(googleSendAlarmName('wf', 'row'))
    expect(alarms.get(googleSendAlarmName('wf', 'row'))).toBe(NOW.getTime() + 5 * 60_000)
    expect((await loadWaitingRows('wf', 'row'))?.attempts).toBe(2)
    await sender().handleAlarm(googleSendAlarmName('wf', 'row'))
    expect(await loadWaitingRows('wf', 'row')).toBeUndefined()
    expect(alarms.size).toBe(0)
    expect(google.sheet('s1').tabs[0]!.rows).toHaveLength(2)
  })

  test('a lost answer and the next attempt add the batch once', async () => {
    google.addSheet('s1')
    await saveGoogleChoice('wf', 'row', { kind: 'google_sheet', fileId: 's1', name: 'Ads', sheetId: 0, sheetTitle: 'Sheet1' })
    await waitWith('google_sheet', [{ Title: 'Bike', Price: '12' }])
    google.loseNextAnswer()
    await sender().sendStep('wf', 'row')
    await sender().sendStep('wf', 'row')
    expect(google.sheet('s1').tabs[0]!.rows).toEqual([['Title', 'Price'], ['Bike', 12]])
  })

  test('things only the user can fix wait without an alarm and say what', async () => {
    google.addSheet('s1', [['Title']])
    await saveGoogleChoice('wf', 'row', { kind: 'google_sheet', fileId: 's1', name: 'Ads', sheetId: 0, sheetTitle: 'Sheet1' })
    await waitWith('google_sheet', [{ Title: 'Bike', Price: '12' }])
    const summary = await sender().sendStep('wf', 'row')
    expect(summary).toMatchObject({ failure: 'column-missing', needsColumn: 'Price', remaining: 1 })
    expect(alarms.size).toBe(0)
    expect((await loadWaitingRows('wf', 'row'))?.needs).toBe('column-missing')
  })

  test('no chosen file: the rows wait for a choice', async () => {
    await waitWith('google_sheet', [{ Title: 'Bike', Price: '12' }])
    expect((await sender().sendStep('wf', 'row')).failure).toBe('choose-another-file')
    expect((await loadWaitingRows('wf', 'row'))?.batches).toHaveLength(1)
  })

  test('"Stop everything" stops sending', async () => {
    google.addSheet('s1')
    await saveGoogleChoice('wf', 'row', { kind: 'google_sheet', fileId: 's1', name: 'Ads', sheetId: 0, sheetTitle: 'Sheet1' })
    await waitWith('google_sheet', [{ Title: 'Bike', Price: '12' }])
    await sender({ stopped: async () => true }).sendStep('wf', 'row')
    expect(google.calls).toHaveLength(0)
    expect((await loadWaitingRows('wf', 'row'))?.batches).toHaveLength(1)
  })

  test('a token that is not there asks to connect again', async () => {
    await saveGoogleChoice('wf', 'row', { kind: 'google_sheet', fileId: 's1', name: 'Ads', sheetId: 0, sheetTitle: 'Sheet1' })
    await waitWith('google_sheet', [{ Title: 'Bike', Price: '12' }])
    const s = createGoogleSender({
      google: { fetch: google.fetch as typeof fetch, auth: { token: async () => { throw new Error('no') }, drop: async () => {} } },
      alarms: alarmsDep,
      now: () => NOW,
    })
    expect((await s.sendStep('wf', 'row')).failure).toBe('sign-in-again')
    expect(alarms.size).toBe(0)
  })
})

describe('helpers', () => {
  test('alarm names round-trip and others are ignored', () => {
    expect(parseGoogleSendAlarm(googleSendAlarmName('wf:1', 'row"x'))).toEqual({ workflowId: 'wf:1', stepId: 'row"x' })
    expect(parseGoogleSendAlarm('step:abc')).toBeNull()
  })
  test('a line from a template, or the values joined', () => {
    expect(lineOf('{{Title}}: {{Price}} €', ['Title', 'Price'], { Title: 'Bike', Price: '12' })).toBe('Bike: 12 €')
    expect(lineOf(undefined, ['Title', 'Price'], { Title: 'Bike', Price: '12' })).toBe('Bike – 12')
  })
  test('driver is isolated', async () => {
    expect(await getStorageDriver().get('x')).toBeUndefined()
  })
})

describe('a later match helps rows that already wait (simplify-saving-data, 3.2)', () => {
  test('rows stop for the missing column, then go under the matched one', async () => {
    google.addSheet('s1', [['Title', 'Cost']])
    await saveGoogleChoice('wf', 'row', { kind: 'google_sheet', fileId: 's1', name: 'Ads', sheetId: 0, sheetTitle: 'Sheet1' })
    await waitWith('google_sheet', [{ Title: 'Bike', Price: '12' }])
    const first = await sender().sendStep('wf', 'row')
    expect(first).toMatchObject({ failure: 'column-missing', needsColumn: 'Price', remaining: 1 })
    await saveGoogleChoice('wf', 'row', { kind: 'google_sheet', fileId: 's1', name: 'Ads', sheetId: 0, sheetTitle: 'Sheet1', columns: { Price: 'Cost' } })
    const second = await sender().sendStep('wf', 'row')
    expect(second).toEqual({ sent: 1, remaining: 0 })
    expect(google.sheet('s1').tabs[0]!.rows).toEqual([['Title', 'Cost'], ['Bike', 12]])
  })
})
