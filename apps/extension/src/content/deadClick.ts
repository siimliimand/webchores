/**
 * Repeats a RUN's click that did nothing. Many sites show their buttons
 * before the page's script has attached to them; a person clicks again, a
 * run would wait for a result that never comes.
 *
 * Only a click with NO sign of life is repeated: the page did not handle the
 * event's default, changed nothing on the page, started no request, opened
 * nothing and is not leaving. One sign ends the watch for good, so a click
 * the page reacted to is never sent twice. Fields, links that navigate and
 * downloads by link are never repeated (their effect may be invisible here).
 */
import { PAGE_ACTIVE_EVENT } from './openInTab'

/**
 * A page draws its reaction to a click at once; a later change is the page
 * still starting up, which must not pass for one (requests count all along).
 */
const REACTION_MS = 100
/** Pause before a dead click is repeated. */
const REPEAT_MS = 1_000
/** Repeats per click: about ten seconds, inside the step's own wait. */
const MAX_REPEATS = 10

export interface DeadClickDeps {
  doc: Document
  /** The element as it is NOW (a starting page may replace it); null when gone. */
  find(): Element | null
  /** False: the click was refused, so it is not tried again. */
  click(element: Element): boolean | void
  delay?(ms: number): Promise<void>
}

function repeatable(element: Element): boolean {
  return element.closest('input, select, textarea, label, option, summary, a[href]') === null && element.getRootNode() === element.ownerDocument
}

/** Clicks, and repeats the click while the page shows no sign of it. Resolves with the number of clicks. */
export async function clickUntilAlive(deps: DeadClickDeps, first: Element): Promise<number> {
  const { doc } = deps
  const view = doc.defaultView
  const delay = deps.delay ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  if (view === null || !repeatable(first)) {
    deps.click(first)
    return 1
  }
  let alive = false
  const markAlive = (): void => {
    alive = true
  }
  const onClick = (event: Event): void => {
    if (event.defaultPrevented) alive = true
  }
  const observer = new view.MutationObserver(markAlive)
  view.addEventListener('click', onClick)
  view.addEventListener('pagehide', markAlive)
  view.addEventListener('beforeunload', markAlive)
  doc.addEventListener('submit', markAlive, true)
  doc.addEventListener(PAGE_ACTIVE_EVENT, markAlive)
  let clicks = 0
  try {
    let element: Element | null = first
    while (element !== null) {
      observer.observe(doc, { subtree: true, childList: true, attributes: true, characterData: true })
      const refused = deps.click(element) === false
      clicks += 1
      if (refused) break
      await delay(REACTION_MS)
      observer.disconnect()
      if (alive || clicks > MAX_REPEATS) break
      await delay(REPEAT_MS - REACTION_MS)
      if (alive) break
      element = deps.find()
    }
  } finally {
    observer.disconnect()
    view.removeEventListener('click', onClick)
    view.removeEventListener('pagehide', markAlive)
    view.removeEventListener('beforeunload', markAlive)
    doc.removeEventListener('submit', markAlive, true)
    doc.removeEventListener(PAGE_ACTIVE_EVENT, markAlive)
  }
  return clicks
}
