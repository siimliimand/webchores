import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { buildJsonSchema } from './jsonSchema'
import { runParity } from './index'
import type { ParityReport } from './parity'

interface CorpusEntry {
  file: string
  expect: 'accept' | 'reject'
  code?: string
  /** True when the doc is rejected only by rules a JSON Schema cannot express. */
  semanticOnly?: boolean
}

const manifest = JSON.parse(
  readFileSync(new URL('../tests/corpus/manifest.json', import.meta.url), 'utf8'),
) as { docs: CorpusEntry[] }

const entries = manifest.docs
const docs = entries.map((entry) =>
  JSON.parse(readFileSync(new URL(`../tests/corpus/${entry.file}`, import.meta.url), 'utf8')),
)

describe('parity harness (validateWorkflow vs JSON Schema)', () => {
  const report: ParityReport = runParity(docs)

  test('the validator decides exactly what the corpus manifest expects', () => {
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

  test('JSON Schema accepts ⊇ validator accepts (no violations)', () => {
    expect(report.violations).toEqual([])
  })

  test('semantic-only rejects stay inside the JSON Schema (the superset direction)', () => {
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
    expect(report.jsonSchemaOnlyAccepted.length).toBeGreaterThan(0)
  })

  test('every valid corpus document is accepted by both ends', () => {
    entries.forEach((entry, index) => {
      if (entry.expect !== 'accept') return
      const result = report.results[index]
      expect(result?.validatorAccepted, entry.file).toBe(true)
      expect(result?.jsonSchemaAccepted, entry.file).toBe(true)
    })
  })

  test('the committed schema.v1.json matches a fresh generation', () => {
    const committed = JSON.parse(
      readFileSync(new URL('../schema.v1.json', import.meta.url), 'utf8'),
    ) as Record<string, unknown>
    expect(committed).toEqual(buildJsonSchema())
  })

  test('the harness is exported from the package index for the extension/backend parity legs', async () => {
    const index = (await import('./index')) as { runParity?: unknown }
    expect(typeof index.runParity).toBe('function')
  })
})
