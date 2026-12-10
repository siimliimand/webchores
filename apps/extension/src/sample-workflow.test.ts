import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  STEP_TYPES,
  renderWorkflow,
  validateWorkflow,
  type WorkflowDocument,
} from '@bwa/workflow-schema'
import { MemoryDriver, setStorageDriver } from './lib/storage'
import { importWorkflow, loadWorkflowRecord, loadWorkflows } from './lib/stores'

/**
 * The Web Store build ships this sample as a package file (src/public is
 * copied verbatim to the output root). The reviewer imports it through the
 * normal import path — nothing in the build is pre-approved — so the file
 * itself must clear the same strict validation and render the same approval
 * view as any user-authored document.
 *
 * Tasks 1.1/1.2 of add-store-thin-build; the spec requirement is
 * privacy-compliance "The submitted build demonstrates its own design": the
 * sample arrives through the SAME import → validate → approve path as any
 * user-made workflow, validation refuses corrupted copies with named errors,
 * and the steps it asks the interpreter to run come only from the fixed
 * vocabulary shipped inside the package.
 */
const sample = JSON.parse(readFileSync(new URL('./public/sample-workflow.json', import.meta.url), 'utf8')) as unknown

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/** The raw document as an object, for the tampering tests below. */
const rawSample = sample as Record<string, unknown>

/** The sample's steps as raw objects (validation passes first in tests that need the parsed doc). */
const rawSteps = rawSample.steps as Array<Record<string, unknown>>

/** Validate and return the parsed document, or fail loudly listing the errors. */
function expectValidDoc(input: unknown): WorkflowDocument {
  const result = validateWorkflow(input)
  if (!result.ok) {
    expect(result.errors.map((error) => `${error.code} at ${error.path}: ${error.message}`)).toEqual([])
  }
  expect(result.ok).toBe(true)
  return (result as { ok: true; doc: WorkflowDocument }).doc
}

/** The named validation error codes a corrupted document produces (empty is a failure). */
function codesOf(input: unknown): string[] {
  const result = validateWorkflow(input)
  expect(result.ok).toBe(false)
  return result.ok ? [] : result.errors.map((error) => error.code)
}

/**
 * Every http(s) URL anywhere in the raw document — deliberately field-
 * agnostic: if any value anywhere grew a URL, the site-boundary test below
 * would catch it, not just the known `navigate` field.
 */
function collectUrls(value: unknown): string[] {
  const urls: string[] = []
  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      if (/^https?:\/\//.test(node)) urls.push(node)
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    if (node !== null && typeof node === 'object') {
      for (const item of Object.values(node)) walk(item)
    }
  }
  walk(value)
  return urls
}

/** The validator's site-boundary rule (validate.ts DOMAIN_MISMATCH): host inside the declared domains. */
function hostInsideDomains(host: string, domains: readonly string[]): boolean {
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`))
}

/* ------------------------------------------------------------------ */
/* Structural checks (starter: validation, read-only, approval view)   */
/* ------------------------------------------------------------------ */

describe('bundled sample workflow', () => {
  it('passes strict validation', () => {
    const result = validateWorkflow(sample)
    if (!result.ok) {
      expect(result.errors.map((e) => `${e.code} at ${e.path}: ${e.message}`)).toEqual([])
    }
    expect(result.ok).toBe(true)
  })

  it('stays read-only: write effects are absent and writes:false is declared', () => {
    const result = validateWorkflow(sample)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.doc.permissions.writes).toBe(false)
      for (const step of result.doc.steps) {
        expect((step as { effect?: string }).effect).not.toBe('write')
      }
    }
  })

  it('renders an approval view that names the site and the file capture', () => {
    const result = validateWorkflow(sample)
    expect(result.ok).toBe(true)
    if (result.ok) {
      const view = renderWorkflow(result.doc)
      expect(JSON.stringify(view)).toContain('www.rfc-editor.org')
      expect(JSON.stringify(view)).toContain('rfc2324.txt')
    }
  })
})

/* ------------------------------------------------------------------ */
/* Store path (task 1.2: nothing in the build is pre-approved)         */
/* ------------------------------------------------------------------ */

describe('sample imports through the same store path as user-made workflows', () => {
  beforeEach(() => {
    setStorageDriver(new MemoryDriver())
  })

  it('arrives as an unapproved draft via importWorkflow: version upserted, no approval, no active version', async () => {
    const doc = expectValidDoc(sample)
    await importWorkflow(doc)

    const record = await loadWorkflowRecord('rfc_fetch_sample')
    expect(record).toBeDefined()
    expect(record?.id).toBe('rfc_fetch_sample')
    expect(record?.name).toBe('Sample: save a public document')

    // The version entry is upserted with the doc verbatim.
    expect(record?.versions[1]?.doc).toEqual(doc)
    expect(typeof record?.versions[1]?.importedAt).toBe('string')

    // Unapproved draft: no approvals entry, no active version, nothing may run.
    expect(record?.approvals).toEqual({})
    expect(record?.approvals[1]).toBeUndefined()
    expect(record?.activeVersion).toBeUndefined()

    // The bundled sample marks its own origin (add-readiness-check decision 6):
    // the file imports through this ordinary path, so the store recognises it
    // by id — if the file's id ever drifts from stores.ts SAMPLE_WORKFLOW_ID,
    // this is where it shows.
    expect(record?.origin).toBe('sample')

    // The change log records the import and nothing else.
    expect(record?.changeLog).toHaveLength(1)
    expect(record?.changeLog[0]?.kind).toBe('imported')
    expect(record?.changeLog[0]?.version).toBe(1)

    // It is the only workflow in the store.
    expect(Object.keys(await loadWorkflows())).toEqual(['rfc_fetch_sample'])
  })
})

/* ------------------------------------------------------------------ */
/* Validation runs first (task 1.2: strict validation, named errors)   */
/* ------------------------------------------------------------------ */

describe('a corrupted sample is refused with named errors before any import', () => {
  it('an unknown step type names STEP_TYPE_UNKNOWN', () => {
    // `call_server` is exactly the kind of step the store rejection guide
    // fears — it is not in the fixed v1 vocabulary and must never pass.
    const tampered = {
      ...rawSample,
      steps: [{ ...rawSteps[0], type: 'call_server' }],
    }
    const codes = codesOf(tampered)
    expect(codes).toContain('STEP_TYPE_UNKNOWN')
  })

  it('a write effect names EFFECT_WRITE even though the doc declares writes:false', () => {
    // The sample's own second step turned into an acting step with a write
    // effect — the interpreter refuses writes regardless of the declaration.
    const tampered = {
      ...rawSample,
      steps: [
        {
          id: 's2',
          type: 'select',
          effect: 'write',
          target: { locators: ['role=combobox[name=Coffee]'] },
          value: 'start',
          expect: { textVisible: 'Hyper Text Coffee Pot Control Protocol' },
        },
      ],
    }
    const codes = codesOf(tampered)
    expect(codes).toContain('EFFECT_WRITE')
  })

  it('flipping permissions.writes to true names WRITES_FORBIDDEN', () => {
    const tampered = {
      ...rawSample,
      permissions: { domains: ['www.rfc-editor.org'], writes: true },
    }
    const codes = codesOf(tampered)
    expect(codes).toContain('WRITES_FORBIDDEN')
  })

  it('a navigate outside the declared domain names DOMAIN_MISMATCH', () => {
    const tampered = {
      ...rawSample,
      steps: [
        {
          ...rawSteps[0],
          url: 'https://www.example.com/rfc/rfc2324.txt',
        },
      ],
    }
    const codes = codesOf(tampered)
    expect(codes).toContain('DOMAIN_MISMATCH')
  })
})

/* ------------------------------------------------------------------ */
/* Round-trip stability (task 1.2: the file survives its own transport) */
/* ------------------------------------------------------------------ */

describe('sample round-trip stability', () => {
  it('survives JSON stringify→parse unchanged and validates identically', () => {
    // Emulates the file being written to disk, attached, downloaded and
    // re-read: the bytes may be re-encoded but the document must not change.
    const roundTripped = JSON.parse(JSON.stringify(sample)) as unknown
    expect(roundTripped).toEqual(sample)

    const doc = expectValidDoc(roundTripped)
    expect(doc).toEqual(expectValidDoc(sample))
  })
})

/* ------------------------------------------------------------------ */
/* Fixed step vocabulary (design decision 2: the logic ships in the package) */
/* ------------------------------------------------------------------ */

describe('sample stays inside the fixed package vocabulary', () => {
  it('every step type of the sample is in STEP_TYPES', () => {
    const types = rawSteps.map((step) => step.type)
    expect(types.length).toBeGreaterThan(0)
    for (const type of types) {
      expect(STEP_TYPES).toContain(type)
    }
  })

  it('uses exactly the navigate + save_page pair the reviewer notes describe', () => {
    expect(rawSteps.map((step) => step.type)).toEqual(['navigate', 'save_page'])
  })
})

/* ------------------------------------------------------------------ */
/* Site boundary (task 1.1: no URL fetches outside the declared domain) */
/* ------------------------------------------------------------------ */

describe('sample requests no URL fetches beyond its declared domain', () => {
  it('declares exactly one domain and writes:false', () => {
    const permissions = rawSample.permissions as { domains: string[]; writes: boolean }
    expect(permissions.domains).toEqual(['www.rfc-editor.org'])
    expect(permissions.writes).toBe(false)
  })

  it('every URL anywhere in the document is inside permissions.domains', () => {
    const permissions = rawSample.permissions as { domains: string[] }
    const domains = permissions.domains.map((domain) => domain.toLowerCase())

    const urls = collectUrls(sample)
    // The check must not be vacuous: the sample does contain its one URL.
    expect(urls.length).toBeGreaterThan(0)
    for (const url of urls) {
      const host = new URL(url).host.toLowerCase()
      expect(hostInsideDomains(host, domains)).toBe(true)
    }
  })
})
