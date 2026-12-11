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
    for (const kind of ['navigate', 'wait_for', 'extract', 'save_page', 'download']) {
      expect(classifyEffect({ kind }, entry({ role: 'textbox', name: 'anything' }))).toBe('auto')
    }
  })

  test('a click on a link, tab or menu target runs without asking', () => {
    expect(classifyEffect({ kind: 'click' }, entry({ role: 'link', name: 'Reports' }))).toBe('auto')
    expect(classifyEffect({ kind: 'click' }, entry({ role: 'tab', name: 'Monthly' }))).toBe('auto')
    expect(classifyEffect({ kind: 'click' }, entry({ role: 'menuitem', name: 'Export' }))).toBe('auto')
  })

  test('a click on a disclosure (expanded/collapsed state) runs without asking', () => {
    expect(classifyEffect({ kind: 'click' }, entry({ role: 'button', name: 'Filters', state: 'expanded' }))).toBe('auto')
    expect(classifyEffect({ kind: 'click' }, entry({ role: 'button', name: 'Filters', state: 'collapsed' }))).toBe('auto')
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

  test('money wording on the entry name blocks the step outright — even for an auto kind', () => {
    expect(classifyEffect({ kind: 'click' }, entry({ role: 'link', name: 'Payment history' }))).toBe('blocked-money')
    expect(classifyEffect({ kind: 'download' }, entry({ role: 'link', name: 'Statement', nearby: 'pay now' }))).toBe('blocked-money')
  })

  test('money wording never fires on unrelated shared substrings (whole-phrase matching)', () => {
    expect(classifyEffect({ kind: 'click' }, entry({ role: 'button', name: 'Payload viewer' }))).toBe('needs-approval')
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
  test('names the target when the entry carries a name', () => {
    expect(moneyBlockNotice(entry({ name: 'Pay now' }))).toContain('“Pay now”')
    expect(moneyBlockNotice(entry({ name: 'Pay now' }))).toContain('money-moving')
  })
  test('stays honest without a name', () => {
    expect(moneyBlockNotice(null)).toContain('money-moving')
    expect(moneyBlockNotice(entry({ name: '' }))).not.toContain('“”')
  })
})
