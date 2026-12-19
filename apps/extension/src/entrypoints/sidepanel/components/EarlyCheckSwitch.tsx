import { useEffect, useState } from 'react'
import { isEarlyCheckOff, setEarlyCheckOff } from '../../../lib/stores'

/** The early sign-in check, on unless switched off here (add-ai-led-building 3.6). */
export function EarlyCheckSwitch({ workflowId }: { workflowId: string }) {
  const [off, setOff] = useState<boolean | null>(null)
  useEffect(() => {
    let cancelled = false
    void isEarlyCheckOff(workflowId).then((stored) => {
      if (!cancelled) setOff(stored)
    })
    return () => {
      cancelled = true
    }
  }, [workflowId])
  return (
    <label className="drafting-option">
      <input
        type="checkbox"
        role="switch"
        className="switch"
        data-early-check
        checked={off === false}
        disabled={off === null}
        onChange={(event) => {
          const next = !event.target.checked
          setOff(next)
          void setEarlyCheckOff(workflowId, next)
        }}
      />
      <span>Check before a run that I am still signed in</span>
    </label>
  )
}
