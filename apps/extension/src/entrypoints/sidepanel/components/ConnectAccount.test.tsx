// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { MemoryDriver, setStorageDriver } from '../../../lib/storage'
import { CONNECT_OPENED_LINE, CONNECT_REFUSED_LINE, ConnectAccount } from './ConnectAccount'

const panel = vi.hoisted(() => ({
  requestBackendAccess: vi.fn<(origin: string) => Promise<boolean>>(async () => true),
  openConnectPage: vi.fn<(origin: string) => Promise<void>>(async () => undefined),
}))
vi.mock('../api', () => panel)

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('ConnectAccount', () => {
  let root: Root
  let host: HTMLElement
  const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
  const click = async () => {
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-connect-account]')!.click()
    })
    await settle()
  }

  beforeEach(async () => {
    setStorageDriver(new MemoryDriver())
    panel.requestBackendAccess.mockReset().mockResolvedValue(true)
    panel.openConnectPage.mockReset()
    host = document.createElement('div')
    root = createRoot(host)
    await act(async () => root.render(<ConnectAccount />))
    await settle()
  })
  afterEach(() => act(() => root.unmount()))

  test('asks for our site and then opens the connect page', async () => {
    await click()
    expect(panel.requestBackendAccess).toHaveBeenCalledWith('https://webchores.com')
    expect(panel.openConnectPage).toHaveBeenCalledWith('https://webchores.com')
    expect(host.textContent).toContain(CONNECT_OPENED_LINE)
  })

  test('opens nothing when the permission is refused', async () => {
    panel.requestBackendAccess.mockResolvedValue(false)
    await click()
    expect(panel.openConnectPage).not.toHaveBeenCalled()
    expect(host.textContent).toContain(CONNECT_REFUSED_LINE)
  })
})
