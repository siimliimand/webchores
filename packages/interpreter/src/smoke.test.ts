import { expect, test } from 'vitest'
import { placeholder as schemaPlaceholder } from '@bwa/workflow-schema'
import { placeholder } from './index'

test('interpreter sees the schema package through the workspace link', () => {
  expect(placeholder).toBe('interpreter')
  expect(schemaPlaceholder).toBe('workflow-schema')
})
