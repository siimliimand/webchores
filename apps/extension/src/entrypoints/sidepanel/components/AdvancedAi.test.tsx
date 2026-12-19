// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { MemoryDriver, setStorageDriver } from '../../../lib/storage'
import { loadSettings } from '../../../lib/stores'
import { AdvancedAi } from './AdvancedAi'

const panel = vi.hoisted(() => ({
  readDraftingKeys: vi.fn(),
  requestProviderOriginPermission: vi.fn(async () => true),
  draftingConfigureKey: vi.fn(),
  draftingRemoveKey: vi.fn(),
  draftingTestKey: vi.fn(),
}))
vi.mock('../api', () => panel)

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('Settings, Advanced', () => {
  let root: Root
  let host: HTMLElement
  const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
  const radio = (value: string) => host.querySelector<HTMLInputElement>(`input[value="${value}"]`)!
  const open = async () => {
    await act(async () => root.render(<AdvancedAi />))
    await settle()
  }

  beforeEach(() => {
    setStorageDriver(new MemoryDriver())
    panel.readDraftingKeys.mockResolvedValue({})
    host = document.createElement('div')
    root = createRoot(host)
  })
  afterEach(() => act(() => root.unmount()))

  test('ours is chosen for a new user, and a provider without a key cannot be chosen', async () => {
    await open()
    expect(radio('hosted').checked).toBe(true)
    expect(radio('anthropic').disabled).toBe(true)
  })

  test('an existing key user keeps the key as the choice, and can change it', async () => {
    panel.readDraftingKeys.mockResolvedValue({ anthropic: { apiKey: 'k', model: 'm', addedAt: 'x' } })
    await open()
    expect(radio('anthropic').checked).toBe(true)
    await act(async () => radio('hosted').click())
    await settle()
    expect((await loadSettings()).aiChoice).toBe('hosted')
    expect(radio('hosted').checked).toBe(true)
  })

  async function testKey(): Promise<void> {
    await open()
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Model"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'claude-sonnet-5-5')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => host.querySelector<HTMLButtonElement>('[data-check-model]')!.click())
    await settle()
  }

  test('"Test the key" calls the background and renders the verdict and the tested-model note', async () => {
    panel.draftingTestKey.mockResolvedValue({ type: 'drafting-test-key-result', ok: true, model: 'claude-sonnet-5-5' })
    await testKey()
    expect(panel.draftingTestKey).toHaveBeenCalledWith('anthropic', 'claude-sonnet-5-5')
    expect(host.querySelector('[data-key-test]')?.textContent).toContain('The stored key works')
    expect(host.querySelector('[data-key-test]')?.textContent).toContain('tested list')
  })

  test('a refused test renders the background’s honest error', async () => {
    panel.draftingTestKey.mockResolvedValue({ type: 'drafting-test-key-result', ok: false, error: 'No key is stored for anthropic — save one first.' })
    await testKey()
    expect(host.querySelector('[data-key-test]')?.textContent).toContain('No key is stored for anthropic')
  })
})
