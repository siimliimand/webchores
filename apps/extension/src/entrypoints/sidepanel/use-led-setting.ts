import { useEffect, useState } from 'react'
import { loadSettings } from '../../lib/stores'

/** The development setting of the AI-led building; null until it is read. */
export function useLedSetting(): boolean | null {
  const [on, setOn] = useState<boolean | null>(null)
  useEffect(() => {
    let cancelled = false
    const read = async (): Promise<boolean> => (await loadSettings()).ledBuilding === true
    void read()
      .catch(() => false)
      .then((value) => {
        if (!cancelled) setOn(value)
      })
    return () => {
      cancelled = true
    }
  }, [])
  return on
}
