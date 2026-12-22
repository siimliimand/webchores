/**
 * A click on the toolbar icon (decision 058). The extension opens the panel itself, because Chrome gives the
 * page in front to the extension (`activeTab`) only when the click reaches `action.onClicked`, not when Chrome
 * opens the panel by itself. A second click closes the panel, unless it gave access to a page the panel could
 * not see before. Pure: the browser calls are passed in.
 */

export const ICON_CLICKED = 'icon-clicked'

export interface IconClicked {
  type: typeof ICON_CLICKED
  windowId: number
  tabId: number
  /** When the click was: a panel that loaded later was opened by it. Chrome does not say which window a panel is in. */
  at: number
}

export function isIconClicked(raw: unknown): raw is IconClicked {
  return typeof raw === 'object' && raw !== null && (raw as { type?: unknown }).type === ICON_CLICKED
}

export interface IconClickDeps {
  openPanel(windowId: number): Promise<unknown>
  /** Reaches every open panel; rejects when there is none. */
  tellPanels(message: IconClicked): Promise<unknown>
}

export async function handleIconClick(tab: { id?: number; windowId: number }, at: number, deps: IconClickDeps): Promise<void> {
  // First and not after an await: Chrome opens a panel only while the click is being handled.
  await deps.openPanel(tab.windowId)
  if (tab.id !== undefined) await deps.tellPanels({ type: ICON_CLICKED, windowId: tab.windowId, tabId: tab.id, at }).catch(() => undefined)
}

/** What the panel does on a further click: `before` is what it last knew about the tab in front. */
export function staysOpenAfterClick(before: { tabId: number; readable: boolean } | null, now: { tabId: number; readable: boolean }): boolean {
  return now.readable && !(before !== null && before.tabId === now.tabId && before.readable)
}
