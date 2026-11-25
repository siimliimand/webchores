import { writeFileSync } from 'node:fs'
import { buildJsonSchema } from '../src/jsonSchema'

// Generates packages/workflow-schema/schema.v1.json from the zod source.
// Run: pnpm --filter @bwa/workflow-schema generate
const target = new URL('../schema.v1.json', import.meta.url)
writeFileSync(target, `${JSON.stringify(buildJsonSchema(), null, 2)}\n`, 'utf8')
console.log(`Wrote ${target.pathname}`)
