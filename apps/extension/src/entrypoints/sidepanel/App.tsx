/**
 * Side panel shell (task 4.1). Static placeholder + workflow list shell;
 * the real UI (workflow management, approval screen, run history) lands in
 * task 4.4. The ping proves the protocol wiring end to end while the shell
 * exists.
 */

import { browser } from '#imports'
import { useEffect, useState } from 'react'
import { isBackgroundToPanel } from '../../lib/protocol'

export function App() {
  const [connected, setConnected] = useState(false)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const reply: unknown = await browser.runtime.sendMessage({ type: 'ping' })
        if (!cancelled && isBackgroundToPanel(reply) && reply.type === 'pong') {
          setConnected(true)
        }
      } catch {
        // Background unavailable (e.g. during reload) — the shell renders anyway.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', padding: 12 }}>
      <h1 style={{ fontSize: 16, margin: 0 }}>Browser Workflow Automation</h1>
      <p style={{ color: connected ? 'green' : 'gray', fontSize: 12, margin: '4px 0 12px' }}>
        {connected ? 'Connected to background' : 'Background connecting…'}
      </p>

      <h2 style={{ fontSize: 13, margin: '0 0 4px' }}>Workflows</h2>
      {/* Workflow list shell — filled from the workflow store in task 4.4. */}
      <ul id="workflow-list" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        <li style={{ color: 'gray', fontSize: 12 }}>No workflows imported yet.</li>
      </ul>

      <p style={{ color: 'gray', fontSize: 11, marginTop: 12 }}>
        Import and approval arrive with the developer flag flow (task 4.4).
      </p>
    </main>
  )
}
