import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { VALIDATION_CODES } from '@bwa/workflow-schema'
import { ANSWER_FORMAT_CONTRACT } from './answerFormat'
import { buildSchemaGuide, CODE_MEANINGS } from './guide'
import { SCHEMA_GUIDE } from './schema-guide.generated'

const committedSchema = JSON.parse(
  readFileSync(new URL('../../workflow-schema/schema.v1.json', import.meta.url), 'utf8'),
) as unknown

describe('schema guide freshness (committed artifact ↔ generated file)', () => {
  test('the committed SCHEMA_GUIDE matches a fresh generation from schema.v1.json', () => {
    expect(SCHEMA_GUIDE).toBe(buildSchemaGuide(committedSchema))
  })

  test('every VALIDATION_CODES entry has a meaning and appears in the guide', () => {
    for (const code of Object.values(VALIDATION_CODES)) {
      expect(CODE_MEANINGS[code], `${code} has no meaning in CODE_MEANINGS`).toBeDefined()
      expect(SCHEMA_GUIDE).toContain(`${code}: `)
    }
  })
})

describe('guide content', () => {
  test('covers the envelope, the step vocabulary, enums and the answer contract', () => {
    expect(SCHEMA_GUIDE).toContain('DOCUMENT ENVELOPE')
    for (const field of ['id', 'schema', 'version', 'name', 'kind', 'permissions', 'inputs', 'steps']) {
      expect(SCHEMA_GUIDE).toContain(`- ${field} —`)
    }
    for (const stepType of ['navigate', 'click', 'type', 'extract', 'loop', 'download', 'compare', 'output', 'ask_human']) {
      expect(SCHEMA_GUIDE).toContain(`- ${stepType}:`)
    }
    expect(SCHEMA_GUIDE).toContain('"read" | "write"')
    expect(SCHEMA_GUIDE).toContain(ANSWER_FORMAT_CONTRACT)
  })

  test('passes the cases section through when the artifact declares it', () => {
    const withCases = buildSchemaGuide({
      type: 'object',
      properties: {
        id: { type: 'string' },
        cases: {
          type: 'object',
          additionalProperties: false,
          properties: {
            item: { type: 'string' },
            nothingFound: { enum: ['succeed_empty', 'stop', 'ask'] },
            several: { enum: ['stop', 'ask'] },
          },
        },
      },
      required: ['id'],
    })
    expect(withCases).toContain('- cases — object')
    expect(withCases).toContain('"succeed_empty" | "stop" | "ask"')
    expect(withCases).toContain('cases.nothingFound:')
  })

  test('omits cases gracefully when the artifact lacks it', () => {
    const withoutCases = buildSchemaGuide({
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    })
    expect(withoutCases).not.toContain('nothingFound')
    expect(withoutCases).not.toContain('cases — object')
    expect(withoutCases).toContain('- id — string')
    // The rest of the guide still renders: rules and the answer contract.
    expect(withoutCases).toContain('RULES')
    expect(withoutCases).toContain(ANSWER_FORMAT_CONTRACT)
  })
})
