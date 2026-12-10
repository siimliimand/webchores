/**
 * Workflow-schema parity corpus, validated from the BACKEND environment
 * (task 9.13/B5) — closes the workflow-schema scenario "Parity between
 * extension and backend". The extension bundles @bwa/workflow-schema and so
 * does this API (the schedule-registration route re-validates triggers with
 * the shared `scheduleTriggerSchema`); this test pins that the SAME corpus
 * decisions hold here, in plain Node with no extension globals, and that the
 * generated schema.v1.json stays a superset of the validator (runParity's
 * contractual direction: violations must be empty; `invalid-compare` — the
 * step type the interpreter refuses post-7.7 — must remain a semanticOnly
 * reject the JSON Schema still accepts).
 *
 * Pure: no database, always runs (like tests/unit/*).
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { runParity, validateWorkflow, type ParityReport } from '@bwa/workflow-schema'

interface CorpusEntry {
  file: string
  expect: 'accept' | 'reject'
  code?: string
  /** True when the doc is rejected only by rules a JSON Schema cannot express. */
  semanticOnly?: boolean
}

/** The corpus lives inside the workspace package (pnpm links it for us). */
const corpusUrl = new URL('../../../packages/workflow-schema/tests/corpus/', import.meta.url)

const manifest = JSON.parse(readFileSync(new URL('manifest.json', corpusUrl), 'utf8')) as { docs: CorpusEntry[] }
const entries = manifest.docs
const docs = entries.map((entry) => JSON.parse(readFileSync(new URL(entry.file, corpusUrl), 'utf8')) as unknown)

describe('workflow-schema parity from the backend environment', () => {
  const report: ParityReport = runParity(docs)

  it('validates the corpus exactly as the manifest expects (validateWorkflow, plain node)', () => {
    expect(report.total).toBe(entries.length)
    entries.forEach((entry, index) => {
      const result = report.results[index]
      expect(result, entry.file).toBeDefined()
      if (result === undefined) return
      expect(result.validatorAccepted, entry.file).toBe(entry.expect === 'accept')
      if (entry.code !== undefined && entry.expect === 'reject') {
        expect(result.validatorCodes, entry.file).toContain(entry.code)
      }
    })
  })

  it('every valid document validates through the shared validator (the API-side contract)', () => {
    entries.forEach((entry, index) => {
      if (entry.expect !== 'accept') return
      expect(validateWorkflow(docs[index]).ok, entry.file).toBe(true)
    })
  })

  it('JSON Schema accepts ⊇ validator accepts — no violations', () => {
    expect(report.violations).toEqual([])
  })

  it('invalid-compare stays a semanticOnly reject (COMPARE_INVALID) inside the schema superset', () => {
    const index = entries.findIndex((entry) => entry.file === 'invalid-compare.json')
    expect(index).toBeGreaterThanOrEqual(0)
    const entry = entries[index] as CorpusEntry
    const result = report.results[index]
    expect(entry.expect).toBe('reject')
    expect(entry.semanticOnly).toBe(true)
    expect(result?.validatorAccepted).toBe(false)
    // add-watch-workflows made `compare` structurally valid; "a fetch
    // document must not carry it" is now the semantic rule COMPARE_INVALID
    // (the JSON Schema stays a superset and cannot see it).
    expect(result?.validatorCodes).toContain('COMPARE_INVALID')
    // The JSON Schema cannot see the rejected-kind rule; the superset
    // direction REQUIRES it to still accept the document.
    expect(result?.jsonSchemaAccepted).toBe(true)
    expect(report.jsonSchemaOnlyAccepted.some((candidate) => candidate.index === index)).toBe(true)
  })

  it('every semanticOnly reject stays inside the JSON Schema; every structural reject stays outside', () => {
    entries.forEach((entry, index) => {
      const result = report.results[index]
      if (result === undefined) return
      if (entry.semanticOnly === true) {
        expect(result.jsonSchemaAccepted, `${entry.file} must be accepted by schema.v1.json`).toBe(true)
      }
      if (entry.semanticOnly !== true && entry.expect === 'reject') {
        expect(result.jsonSchemaAccepted, `${entry.file} must be rejected by schema.v1.json`).toBe(false)
      }
    })
  })
})
