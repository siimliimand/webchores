// @vitest-environment jsdom
/**
 * ReadinessItems component tests (add-readiness-check task 4.1): the
 * checklist the readiness view AND the approval screen's gate render —
 * seven items in the schema's fixed order, the per-status chips, and the
 * per-item fix slots. The report comes from the REAL `evaluateReadiness`
 * over a fixture document, so the component is pinned against the schema
 * package, not a hand-built list. Static markup (renderToStaticMarkup) —
 * the view's I/O lives in ReadinessView, which follows the approval
 * screen's precedent (pure logic tested, component not Node-renderable).
 */

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, test } from 'vitest'
import { evaluateReadiness, type WorkflowDocument } from '@bwa/workflow-schema'
import { READINESS_STATUS_LABELS, ReadinessItemsList } from './ReadinessItems'

const DOC: WorkflowDocument = {
  id: 'wf_portal',
  schema: '1.0',
  version: 1,
  name: 'Portal statements',
  kind: 'fetch',
  permissions: { domains: ['portal.supplier.example'], writes: false },
  inputs: {},
  cases: { item: 'get-pdf', nothingFound: 'stop', several: 'ask' },
  steps: [
    { id: 'open', type: 'navigate', url: 'https://portal.supplier.example/', expect: { textVisible: 'Portal' }, onFail: 'stop' },
    { id: 'get-pdf', type: 'download', effect: 'read', target: { locators: ['css=#statement'] }, saveAs: 'statement.pdf', expect: { elementPresent: 'css=#statement' }, onFail: 'stop' },
  ],
}

/** The report of a version with NO evidence (self-test + trials missing). */
const REPORT = evaluateReadiness(DOC, {})

const ITEM_IDS = [
  'inputs-named',
  'results-defined',
  'effects-settled',
  'empty-case-answered',
  'several-case-answered',
  'replay-passed',
  'trials-confirmed',
] as const

describe('ReadinessItemsList', () => {
  test('renders all seven items in the schema\u2019s fixed order', () => {
    const html = renderToStaticMarkup(createElement(ReadinessItemsList, { items: REPORT.items }))
    const positions = ITEM_IDS.map((id) => html.indexOf(`data-readiness-id="${id}"`))
    expect(positions.every((position) => position !== -1)).toBe(true)
    expect([...positions].sort((a, b) => a - b)).toEqual(positions)
  })

  test('the status chips carry the plain-language labels per status', () => {
    expect(READINESS_STATUS_LABELS).toEqual({ pass: 'passes', fail: 'fails', missing: 'to do' })
    const html = renderToStaticMarkup(createElement(ReadinessItemsList, { items: REPORT.items }))
    // A fresh version: the two run items are missing, the answered cases pass.
    expect(html).toContain('readiness-status--missing')
    expect(html).toContain('readiness-status--pass')
    expect(html).toContain('to do')
    expect(html).toContain('passes')
  })

  test('the reason text renders muted, plain language (spec: computed, not judged)', () => {
    const html = renderToStaticMarkup(createElement(ReadinessItemsList, { items: REPORT.items }))
    expect(html).toContain('The self-test has not run for this version yet')
    expect(html).toContain('Answered: if nothing is found')
  })

  test('fix slots render under their item (the readiness view\u2019s actions)', () => {
    const html = renderToStaticMarkup(
      createElement(ReadinessItemsList, {
        items: REPORT.items,
        fixByItem: {
          'replay-passed': createElement('button', { type: 'button', key: 'st' }, 'Run the self-test'),
          'empty-case-answered': createElement('p', { key: 'q' }, 'If nothing is found'),
        },
      }),
    )
    expect(html).toContain('Run the self-test')
    expect(html).toContain('If nothing is found')
  })

  test('without fix slots it is the plain list (the approval screen\u2019s gate variant)', () => {
    const html = renderToStaticMarkup(createElement(ReadinessItemsList, { items: REPORT.items }))
    expect(html).not.toContain('<button')
  })
})
