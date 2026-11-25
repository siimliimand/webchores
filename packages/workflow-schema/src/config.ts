/**
 * zod 4 compiles schemas to JavaScript at runtime (JIT) and probes for
 * `Function` while doing it. Extension pages run with a Content-Security-Policy
 * that forbids `eval` / `new Function`, so that probe would log a policy
 * violation (see openspec/changes/add-core-runner/design.md, decision 3).
 *
 * This module must be imported BEFORE any zod schema is built; `index.ts`
 * keeps it as its first import.
 */
import { config } from 'zod/v4/core'

config({ jitless: true })
