import { useEffect, useState } from 'react'
import { loadSettings, updateSettings } from '../../../lib/stores'

/** The development setting of the AI-led building (add-ai-led-building): off until it has been tried. */
export function LedSwitch() {
  const [on, setOn] = useState<boolean | null>(null)
  useEffect(() => {
    let cancelled = false
    void loadSettings().then((settings) => {
      if (!cancelled) setOn(settings.ledBuilding === true)
    })
    return () => {
      cancelled = true
    }
  }, [])
  if (on === null) return null
  return (
    <label className="field">
      <input
        type="checkbox"
        data-led-switch
        checked={on}
        onChange={(event) => {
          setOn(event.target.checked)
          void updateSettings({ ledBuilding: event.target.checked })
        }}
      />{' '}
      Let the AI lead when building (in testing)
    </label>
  )
}
