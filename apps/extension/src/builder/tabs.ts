/**
 * Tabs in the builder (add-condition-paths-tabs-and-google-files, group 5). The tab a step is made in is not a
 * field of the step: it is the one the last `tab` step before it named, `main` before any. Pure: the log in,
 * plain data out.
 */

import { MAIN_TAB, type RecordingStep } from '@bwa/workflow-schema'

export { MAIN_TAB }

/** The tab the step at `index` is made in (`main` when no `tab` step comes before it). */
export function tabNameAt(log: ReadonlyArray<RecordingStep>, index: number): string {
  let name = MAIN_TAB
  for (const step of log.slice(0, Math.max(0, index))) if (step.type === 'tab') name = step.name
  return name
}

/** The tab the next step is made in. */
export function currentTabName(log: ReadonlyArray<RecordingStep>): string {
  return tabNameAt(log, log.length)
}

/** The names of the tabs opened so far, `main` first. */
export function openedTabNames(log: ReadonlyArray<RecordingStep>): string[] {
  const names = [MAIN_TAB]
  for (const step of log) if (step.type === 'tab' && step.url !== undefined && !names.includes(step.name)) names.push(step.name)
  return names
}

/** The address the tab called `name` last showed, as the steps tell it; null when no step was made in it. */
export function lastAddressIn(log: ReadonlyArray<RecordingStep>, name: string): string | null {
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const step = log[index] as RecordingStep
    if (step.type === 'tab') {
      if (step.name === name) return step.url ?? step.capture.url
    } else if (tabNameAt(log, index) === name) {
      return step.type === 'navigate' ? step.url : step.capture.url
    }
  }
  return null
}

/** The log entry of a `tab` step: opens the tab (with `url`) or goes to one opened before (without). */
export function tabLogStep(input: { step: number; name: string; url?: string; pageUrl: string; path?: { condition: string; side: 'then' | 'else' } }): RecordingStep {
  return {
    id: `s${input.step}`,
    type: 'tab',
    name: input.name,
    ...(input.url !== undefined ? { url: input.url } : {}),
    expect: {},
    capture: { url: input.url ?? input.pageUrl, mainFrame: true, locators: [{ locator: 'css=body', matches: 1 }], dataSent: false, ...(input.path !== undefined ? { path: input.path } : {}) },
  } as RecordingStep
}
