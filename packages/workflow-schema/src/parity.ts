import { readFileSync } from 'node:fs'
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { validateWorkflow } from './validate'

/**
 * Parity harness (task 2.6): compares `validateWorkflow` against Ajv compiled
 * from the generated `schema.v1.json`.
 *
 * Ajv does runtime code generation, which extension pages forbid (CSP) — this
 * module is for tests, CI and the backend parity legs only. It must never be
 * imported into an extension bundle.
 */

export interface ParityDocResult {
  /** Position in the input array. */
  index: number
  validatorAccepted: boolean
  /** ValidationIssue codes when the validator rejected. */
  validatorCodes: string[]
  jsonSchemaAccepted: boolean
  /** Ajv error texts when the JSON Schema rejected. */
  jsonSchemaErrors: string[]
}

export interface ParityReport {
  total: number
  /** Validator and JSON Schema reached the same decision. */
  agreed: number
  /** JSON Schema accepted, validator rejected — allowed for semantic-only rules. */
  jsonSchemaOnlyAccepted: ParityDocResult[]
  /** Validator accepted, JSON Schema rejected — a parity violation; must stay empty. */
  violations: ParityDocResult[]
  results: ParityDocResult[]
}

const schemaV1Url = new URL('../schema.v1.json', import.meta.url)

/** Reads the committed JSON Schema artifact; run `pnpm generate` if it is missing. */
export function loadSchemaV1Json(): Record<string, unknown> {
  return JSON.parse(readFileSync(schemaV1Url, 'utf8')) as Record<string, unknown>
}

/** Compiles the artifact with Ajv + ajv-formats. */
export function compileJsonSchema(schema: Record<string, unknown> = loadSchemaV1Json()): ValidateFunction {
  const ajv = new Ajv2020({ allErrors: true, strict: false })
  addFormats(ajv as Parameters<typeof addFormats>[0])
  return ajv.compile(schema)
}

/**
 * Runs every document through both validators. Invariant: JSON Schema accepts
 * ⊇ validator accepts — `violations` must be empty for every corpus.
 */
export function runParity(
  docs: unknown[],
  options: { jsonSchema?: Record<string, unknown> } = {},
): ParityReport {
  const isJsonSchemaValid = compileJsonSchema(options.jsonSchema)
  const results: ParityDocResult[] = []

  docs.forEach((doc, index) => {
    const validatorResult = validateWorkflow(doc)
    const jsonSchemaErrors: string[] = []
    const jsonSchemaAccepted = isJsonSchemaValid(doc) === true
    if (!jsonSchemaAccepted) {
      jsonSchemaErrors.push(
        ...(isJsonSchemaValid.errors ?? []).map((error) => `${error.instancePath} ${error.message ?? ''}`.trim()),
      )
    }
    results.push({
      index,
      validatorAccepted: validatorResult.ok,
      validatorCodes: validatorResult.ok ? [] : validatorResult.errors.map((issue) => issue.code),
      jsonSchemaAccepted,
      jsonSchemaErrors,
    })
  })

  const jsonSchemaOnlyAccepted = results.filter((result) => result.jsonSchemaAccepted && !result.validatorAccepted)
  const violations = results.filter((result) => result.validatorAccepted && !result.jsonSchemaAccepted)
  const agreed = results.filter((result) => result.validatorAccepted === result.jsonSchemaAccepted).length
  return { total: results.length, agreed, jsonSchemaOnlyAccepted, violations, results }
}
