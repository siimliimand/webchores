import { z } from 'zod'
import { workflowDocumentSchema } from './schema'

/**
 * The JSON Schema artifact, generated from the structural zod schema only.
 * It is a superset of `validateWorkflow`: the semantic rules (locator order,
 * effects, expect presence, loop cap, step references, site boundary,
 * placeholders, unique ids) cannot be expressed here, so JSON Schema accepts
 * documents the validator rejects — never the reverse.
 *
 * Consumers: documentation, AI output constraint (phase 3) and the parity
 * harness (`parity.ts`).
 */
export function buildJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(workflowDocumentSchema, {
    target: 'draft-2020-12',
    cycles: 'ref',
    reused: 'ref',
  }) as unknown as Record<string, unknown>
}
