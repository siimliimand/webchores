// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, test, vi } from 'vitest'

const sent: unknown[] = []
vi.mock('../api', () => ({
  dispatchSettingsMessage: vi.fn(async (message: unknown) => {
    sent.push(message)
    return { ok: true }
  }),
}))

const { HowOften } = await import('./HowOften')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

async function show() {
  const host = document.createElement('div')
  const root = createRoot(host)
  const onDone = vi.fn()
  await act(async () => root.render(<HowOften workflowId="wf_1" name="Invoices" onDone={onDone} />))
  const select = host.querySelector('select')!
  const choose = (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, value)
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
  const press = (name: string) => act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === name)!.click())
  return { host, onDone, choose, press }
}

describe('"How often?" after the approval (add-ai-led-building 7.1)', () => {
  test.each([
    ['never', null],
    ['day', '0 9 * * *'],
    ['week', '0 9 * * 1'],
    ['month', '0 9 1 * *'],
  ])('the choice "%s" is saved', async (every, cron) => {
    sent.length = 0
    const { host, onDone, choose, press } = await show()
    expect(host.textContent).toContain('How often?')
    await choose(every)
    await press('Save')
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ workflowId: 'wf_1', cron })
    expect(onDone).toHaveBeenCalled()
  })

  test('no choice leaves the workflow without a time', async () => {
    sent.length = 0
    const { onDone, press } = await show()
    await press('Cancel')
    expect(sent).toHaveLength(0)
    expect(onDone).toHaveBeenCalled()
  })
})
