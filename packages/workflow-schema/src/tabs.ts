import { MAIN_TAB, PAGE_STEP_TYPES, type WorkflowDocument } from './schema'

/**
 * Does a step that can still run need the tab `name`? (task 4.4 of
 * add-condition-paths-tabs-and-google-files, design decision 8.) A tab that is
 * closed while no later step uses it only gets a note in the log; one a later
 * step can still reach interrupts the run. Conservative: both paths of a
 * condition count, and so does a whole repeat body (the next item runs it again).
 *
 * A step needs the tab when it switches to it without an address, or acts on a
 * page while it is the active one. A `tab` step with an address opens it anew.
 */
export function tabNeededLater(
  doc: WorkflowDocument,
  fromIndex: number,
  activeTab: string | undefined,
  name: string,
  repeatBodyIds: readonly string[] = [],
): boolean {
  const scan = (indexes: number[], startActive: string): boolean => {
    let active = startActive
    for (const index of indexes) {
      const step = doc.steps[index]
      if (step === undefined) continue
      if (step.type === 'tab') {
        if (step.url === undefined && step.name === name) return true
        // Opened again with an address: from here on the tab is a new one, not the closed one.
        if (step.url !== undefined && step.name === name) return false
        active = step.name
      } else if ((PAGE_STEP_TYPES as readonly string[]).includes(step.type) && active === name) {
        return true
      }
    }
    return false
  }
  const ahead = doc.steps.map((_, index) => index).filter((index) => index >= fromIndex)
  if (scan(ahead, activeTab ?? MAIN_TAB)) return true
  if (repeatBodyIds.length > 0) {
    // The next item starts in the tab the repeat began in; approximate it with the tab now active.
    const body = doc.steps.map((step, index) => (repeatBodyIds.includes(step.id) ? index : -1)).filter((index) => index >= 0)
    return scan(body, activeTab ?? MAIN_TAB)
  }
  return false
}
