import { expect, test } from 'vitest'
import { placeholder } from './index'

test('package scaffold resolves', () => {
  expect(placeholder).toBe('workflow-schema')
})
