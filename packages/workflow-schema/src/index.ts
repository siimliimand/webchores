/**
 * @bwa/workflow-schema — the shared workflow document contract.
 *
 * Structural rules live in zod (`schema.ts`), semantic rules a JSON Schema
 * cannot express in `validate.ts`. `runParity` guards that the generated JSON
 * Schema artifact accepts a superset of what the validator accepts.
 */
import './config'

/**
 * Scaffold-compat export kept for packages/interpreter/src/smoke.test.ts,
 * which asserts the workspace link resolves. Remove together with that test.
 */
export const placeholder = 'workflow-schema' as const

export * from './schema'
export * from './pause'
export * from './numberReader'
export * from './conditions'
export * from './paths'
export * from './tabs'
export * from './lateWindow'
export * from './interpolate'
export * from './catchUp'
export * from './validate'
export * from './render'
export * from './jsonSchema'
// CI/backend only — Ajv generates code at runtime, which extension pages forbid (CSP).
export {
  compileJsonSchema,
  loadSchemaV1Json,
  runParity,
  type ParityDocResult,
  type ParityReport,
} from './parity'

// occurrence: added by task 2.4
export * from './occurrence'

// recording document: added by task 1.1 (add-recorder)
export * from './recording'

// version diff for history + approval screen: added by task 1.2 (add-version-history-and-diff)
export * from './diff'

// watch helpers (source resolution, fingerprint): added by task 1.1 (add-watch-workflows)
export * from './watch'

// readiness gate: added by tasks 1.1-1.2 (add-readiness-check)
export * from './readiness'
