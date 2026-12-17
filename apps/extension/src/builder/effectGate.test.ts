/*
 * The effect gate's tests (task 3.2, design decision 2): the pure
 * classifier over (action, outline entry) — auto-run kinds, navigation
 * targets, approval-first form controls, and the money-wording block.
 */

import { describe, expect, test } from 'vitest'
import { classifyEffect, marksNavigation, moneyBlockNotice } from './effectGate'
import type { OutlineEntry } from '../content/outline'

function entry(overrides: Partial<OutlineEntry> = {}): OutlineEntry {
  return { id: 'e1', role: 'button', name: 'Search', nearby: '', ...overrides }
}

describe('classifyEffect (decision 2)', () => {
  test('the always-auto kinds run without asking', () => {
    for (const kind of ['navigate', 'wait_for', 'extract', 'save_page']) {
      expect(classifyEffect({ kind }, entry({ role: 'textbox', name: 'anything' }))).toBe('auto')
    }
  })

  test('a click on a link, tab or menu target runs without asking', () => {
    expect(classifyEffect({ kind: 'click' }, entry({ role: 'link', name: 'Reports' }), true)).toBe('auto')
    expect(classifyEffect({ kind: 'click' }, entry({ role: 'tab', name: 'Monthly' }))).toBe('auto')
    expect(classifyEffect({ kind: 'click' }, entry({ role: 'menuitem', name: 'Export' }))).toBe('auto')
  })

  test('a click on a disclosure (expanded/collapsed state) runs without asking', () => {
    expect(classifyEffect({ kind: 'click' }, entry({ role: 'button', name: 'Filters', state: 'expanded' }))).toBe('auto')
    expect(classifyEffect({ kind: 'click' }, entry({ role: 'button', name: 'Filters', state: 'collapsed' }))).toBe('auto')
  })

  test('a download by a button, and a link that runs the page’s code, are asked about', () => {
    expect(classifyEffect({ kind: 'download' }, entry({ role: 'button', name: 'Maksa arve' }))).toBe('needs-approval')
    expect(classifyEffect({ kind: 'download' }, entry({ role: 'link', name: 'Statement' }), true)).toBe('auto')
    expect(classifyEffect({ kind: 'click' }, entry({ role: 'link', name: 'Maksa arve' }))).toBe('needs-approval')
  })

  test('any other click needs approval', () => {
    expect(classifyEffect({ kind: 'click' }, entry({ role: 'button', name: 'Search' }))).toBe('needs-approval')
  })

  test('a select on a combobox (a form control) needs approval — only navigation selects are auto', () => {
    expect(classifyEffect({ kind: 'select' }, entry({ role: 'combobox', name: 'Month' }))).toBe('needs-approval')
    expect(classifyEffect({ kind: 'select' }, entry({ role: 'link', name: 'Files' }))).toBe('auto')
  })

  test('type and check always need approval (form controls)', () => {
    expect(classifyEffect({ kind: 'type' }, entry({ role: 'textbox', name: 'Query' }))).toBe('needs-approval')
    expect(classifyEffect({ kind: 'check' }, entry({ role: 'checkbox', name: 'Notify', state: 'unchecked' }))).toBe('needs-approval')
  })

  test('a clear payment button is blocked for every step that clicks, also one called a download', () => {
    expect(classifyEffect({ kind: 'click' }, entry({ role: 'button', name: 'Pay now' }))).toBe('blocked-money')
    expect(classifyEffect({ kind: 'download' }, entry({ role: 'button', name: 'Place order' }))).toBe('blocked-money')
  })

  test('a link to a web address is not blocked; a "#" link runs a script and counts as a button', () => {
    const link = entry({ role: 'link', name: 'Pay now' })
    expect(classifyEffect({ kind: 'click' }, link, true)).toBe('auto')
    expect(classifyEffect({ kind: 'click' }, link, false)).toBe('blocked-money')
  })

  test('reading and waiting press nothing, so a payment name does not block them', () => {
    expect(classifyEffect({ kind: 'extract' }, entry({ name: 'Pay now' }))).toBe('auto')
    expect(classifyEffect({ kind: 'wait_for' }, entry({ name: 'Pay now' }))).toBe('auto')
  })

  test('text near the element and a money word in a longer name do not block', () => {
    expect(classifyEffect({ kind: 'click' }, entry({ name: 'Download PDF', nearby: 'Payment due | Pay now' }))).toBe('needs-approval')
    expect(classifyEffect({ kind: 'click' }, entry({ name: 'Payment history' }))).toBe('needs-approval')
    expect(classifyEffect({ kind: 'download' }, entry({ role: 'link', name: 'Statement', nearby: 'pay now' }), true)).toBe('auto')
  })

  test('a null entry gives the conservative verdict (auto kinds stay auto)', () => {
    expect(classifyEffect({ kind: 'navigate' }, null)).toBe('auto')
    expect(classifyEffect({ kind: 'click' }, null)).toBe('needs-approval')
    expect(classifyEffect({ kind: 'type' }, null)).toBe('needs-approval')
  })
})

describe('marksNavigation', () => {
  test('roles and disclosure states', () => {
    expect(marksNavigation(entry({ role: 'link' }))).toBe(true)
    expect(marksNavigation(entry({ role: 'treeitem' }))).toBe(true)
    expect(marksNavigation(entry({ role: 'button', state: 'expanded' }))).toBe(true)
    expect(marksNavigation(entry({ role: 'button' }))).toBe(false)
  })
})

describe('moneyBlockNotice', () => {
  test('names the button and says that payment buttons are not pressed', () => {
    expect(moneyBlockNotice('Pay now')).toContain('“Pay now”')
    expect(moneyBlockNotice('Pay now')).toContain('does not press payment buttons')
  })
})
