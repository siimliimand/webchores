/**
 * The trial confirmation prompt's pure logic (add-readiness-check task 3.3,
 * design risk note): the prompt SHOWS the evidence — inputs, file name and
 * size, first extracted values — and the pending trial is the newest
 * succeeded unanswered run.
 */

import { describe, expect, test } from 'vitest'
import type { TrialRunRecord } from '../../lib/stores'
import { describeTrialFile, formatBytes, pendingTrialConfirmation, trialPromptLines, TRIAL_NO_OTHER_ITEMS_LABEL, TRIAL_QUESTION } from './trialPrompt'

function trial(overrides: Partial<TrialRunRecord> = {}): TrialRunRecord {
  return {
    runId: 'run-1',
    ranAt: '2026-12-10T08:00:00.000Z',
    inputs: { month: '2026-09' },
    succeeded: true,
    confirmation: null,
    ...overrides,
  }
}

describe('formatBytes', () => {
  test('bytes, kB and MB without locale', () => {
    expect(formatBytes(823)).toBe('823 B')
    expect(formatBytes(1200)).toBe('1.2 kB')
    expect(formatBytes(48_213)).toBe('48.2 kB')
    expect(formatBytes(3_400_000)).toBe('3.4 MB')
    expect(formatBytes(345_000_000)).toBe('345 MB')
  })

  test('a nonsensical size stays honest', () => {
    expect(formatBytes(-1)).toBe('unknown size')
    expect(formatBytes(Number.NaN)).toBe('unknown size')
  })
})

describe('describeTrialFile', () => {
  test('the file line names the file and its size', () => {
    expect(describeTrialFile({ filename: 'statement.pdf', sizeBytes: 48_213 })).toBe('Saved file: "statement.pdf" (48.2 kB)')
  })

  test('no observed file, no line (the prompt still shows the values)', () => {
    expect(describeTrialFile(undefined)).toBeNull()
  })
})

describe('pendingTrialConfirmation', () => {
  test('the newest succeeded unanswered trial is the one to ask about', () => {
    const trials = [
      trial({ runId: 'run-1', confirmation: 'confirmed', answeredAt: '2026-12-10T08:05:00.000Z' }),
      trial({ runId: 'run-2', succeeded: false }), // failed: never prompts
      trial({ runId: 'run-3' }),
    ]
    expect(pendingTrialConfirmation(trials)?.runId).toBe('run-3')
  })

  test('every succeeded trial answered means nothing to ask', () => {
    const trials = [
      trial({ runId: 'run-1', confirmation: 'confirmed', answeredAt: '2026-12-10T08:05:00.000Z' }),
      trial({ runId: 'run-2', confirmation: 'rejected', answeredAt: '2026-12-10T08:06:00.000Z' }),
      trial({ runId: 'run-3', succeeded: false }),
    ]
    expect(pendingTrialConfirmation(trials)).toBeUndefined()
    expect(pendingTrialConfirmation([])).toBeUndefined()
  })

  test('a rejected run stays listed (the report names it), it just does not prompt', () => {
    const trials = [trial({ runId: 'run-1', confirmation: 'rejected', answeredAt: '2026-12-10T08:06:00.000Z' })]
    expect(trials[0]?.confirmation).toBe('rejected')
    expect(pendingTrialConfirmation(trials)).toBeUndefined()
  })
})

describe('trialPromptLines', () => {
  test('inputs, then the file, then the extracted values', () => {
    const lines = trialPromptLines(
      trial({
        inputs: { month: '2026-09' },
        file: { filename: 'statement.pdf', sizeBytes: 823 },
        extractedFirst: { balance: '€5.00' },
      }),
    )
    expect(lines).toEqual(['Ran with: month = 2026-09', 'Saved file: "statement.pdf" (823 B)', 'Read: balance = €5.00'])
  })

  test('without file or values only the inputs line shows (still evidence, not just a button)', () => {
    expect(trialPromptLines(trial())).toEqual(['Ran with: month = 2026-09'])
  })
})

describe('the rows a collecting trial would have added (add-workflow-memory task 5.3)', () => {
  const collected = [
    {
      file: 'WebChores/products.csv',
      columns: ['Name', 'Link'],
      rows: [
        { Name: 'Anvil', Link: 'https://shop.example/anvil' },
        { Name: 'Bolt', Link: 'https://shop.example/bolt' },
      ],
      total: 52,
    },
  ]

  test('shows the count, the file, every kept row and how many more there were', () => {
    const lines = trialPromptLines(trial({ collected }))
    expect(lines).toContain('A real run would add 52 rows to "WebChores/products.csv". This trial saved nothing.')
    expect(lines).toContain('Name: Anvil · Link: https://shop.example/anvil')
    expect(lines).toContain('Name: Bolt · Link: https://shop.example/bolt')
    expect(lines).toContain('…and 50 more.')
  })

  test('says nothing about rows when the trial collected none', () => {
    expect(trialPromptLines(trial()).join('\n')).not.toContain('would add')
  })
})

describe('the pinned wordings', () => {
  test('the question and the alternative answer (spec wording)', () => {
    expect(TRIAL_QUESTION).toBe('Is this the right result?')
    expect(TRIAL_NO_OTHER_ITEMS_LABEL).toBe('There are no other items')
  })
})
