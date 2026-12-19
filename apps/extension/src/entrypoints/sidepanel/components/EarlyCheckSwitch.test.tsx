// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, test } from 'vitest'
import { MemoryDriver, setStorageDriver } from '../../../lib/storage'
import { isEarlyCheckOff } from '../../../lib/stores'
import { EarlyCheckSwitch } from './EarlyCheckSwitch'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('the early-check switch on the approval (add-ai-led-building 3.6)', () => {
  test('is on until switched off, and switching it off is stored', async () => {
    setStorageDriver(new MemoryDriver())
    const host = document.createElement('div')
    const root = createRoot(host)
    const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
    await act(async () => root.render(<EarlyCheckSwitch workflowId="wf_1" />))
    await settle()
    const box = host.querySelector<HTMLInputElement>('[data-early-check]')!
    expect(box.checked).toBe(true)
    await act(async () => box.click())
    await settle()
    expect(box.checked).toBe(false)
    expect(await isEarlyCheckOff('wf_1')).toBe(true)
    act(() => root.unmount())
  })
})
