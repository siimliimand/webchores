/**
 * Whether pressing an element would press a clear payment button
 * (add-ai-judged-steps, design decisions 2 and 4). Only the page knows the
 * name a button has at this moment, so the check for a run lives here, next
 * to the click. Pure DOM functions; the phrases are in `lib/paymentNames.ts`.
 *
 * Everything walks the COMPOSED tree: a library's button keeps its words in
 * the page and its real `<button>` in a shadow root.
 *
 * Known limits, left to the AI's judgement and the user's approval: words
 * drawn by the style sheet or inside a picture, closed shadow roots, and a
 * plain element whose script only listens on an element around it.
 */

/// <reference lib="dom" />

import { accessibleName } from '@bwa/interpreter'
import { isClearPaymentName, type NameCarrier } from '../lib/paymentNames'

/** What a click on something inside it really activates. */
const CONTROL = 'a, area, button, input, select, textarea, summary, label, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="radio"], [role="checkbox"], [role="switch"], [role="option"]'
/** Something to choose or fill in: it does not pay by itself. */
const CHOICE = 'summary, select, textarea, option, [role="tab"], [role="radio"], [role="checkbox"], [role="switch"], [role="option"]'
const BUTTON_INPUTS = ['submit', 'button', 'image', 'reset']
const CLICK_HANDLER = '[onclick]'

const tagOf = (element: Element): string => element.tagName.toLowerCase()
const isButtonInput = (element: Element): boolean => tagOf(element) === 'input' && BUTTON_INPUTS.includes((element.getAttribute('type') ?? '').toLowerCase())

/** The element around this one as the page is drawn: through slots and out of shadow roots. */
function parentOf(element: Element): Element | null {
  if (element.assignedSlot !== null && element.assignedSlot !== undefined) return element.assignedSlot
  if (element.parentElement !== null) return element.parentElement
  const root = element.getRootNode()
  return 'host' in root ? (root as ShadowRoot).host : null
}

function closest(element: Element, selector: string): Element | null {
  for (let node: Element | null = element; node !== null; node = parentOf(node)) if (node.matches(selector)) return node
  return null
}

/**
 * The control a click on this element activates: the element itself, the
 * nearest one around it, or the button a label belongs to. Without any, an
 * element around it with a click handler of its own.
 */
function controlOf(element: Element): Element {
  const control = closest(element, CONTROL)
  if (control === null) return closest(element, CLICK_HANDLER) ?? element
  const labelled = tagOf(control) === 'label' ? (control as HTMLLabelElement).control : null
  return labelled ?? control
}

function carrierOf(control: Element): NameCarrier {
  if (control.matches(CHOICE) || tagOf(control) === 'label' || (tagOf(control) === 'input' && !isButtonInput(control))) return 'choice'
  return control.matches(CONTROL) ? 'button' : 'plain'
}

/**
 * True for a link that leads to a web address, or to a view of a page that
 * keeps its address behind `#/`. A link without one (`#…`, `javascript:`, an
 * address of this very page) runs the page's own code, like a button does.
 */
export function isWebLink(element: Element): boolean {
  const control = controlOf(element)
  const raw = (control.getAttribute('href') ?? '').trim()
  if (!['a', 'area'].includes(tagOf(control)) || raw === '') return false
  if (raw.startsWith('#')) return /^#!?\/./.test(raw)
  let url: URL
  try {
    url = new URL(raw, control.ownerDocument.baseURI)
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  if (url.hash === '' && !url.href.endsWith('#')) return true
  const here = control.ownerDocument.URL.replace(/#.*$/, '')
  return url.href.replace(/#.*$/, '') !== here || /^#!?\/./.test(url.hash)
}

const clean = (text: string | null | undefined): string => (text ?? '').replace(/\s+/g, ' ').trim()

/** The longest text that still reads as the name of something that is no control; also the most a message shows. */
const NAME_MAX = 80

const ICON = /(?:^|[\s_-])(?:icons?|fa|fas|far|material-symbols\w*|glyphicon)(?:$|[\s_-])/i
const READER_ONLY = /(?:^|\s)(?:sr-only|visually-?hidden|screen-reader-text)(?:$|\s)/i

function isHidden(element: Element): boolean {
  if (element.hasAttribute('hidden')) return true
  const style = element.ownerDocument.defaultView?.getComputedStyle(element)
  return style !== undefined && (style.display === 'none' || style.visibility === 'hidden')
}

/** Drawn beside the words, or said only to a screen reader. */
function isExtra(element: Element): boolean {
  const classes = element.getAttribute('class') ?? ''
  return ['img', 'svg'].includes(tagOf(element)) || element.getAttribute('aria-hidden') === 'true' || ICON.test(classes) || READER_ONLY.test(classes)
}

/**
 * The words the control shows, piece by piece. Those of other controls inside
 * it are left out unless `nested`: a clickable card is not named by the "Buy
 * now" button it holds. `extras`: also icons, pictures and screen-reader words.
 */
function piecesOf(control: Element, options: { extras: boolean; nested: boolean }): string[] {
  const pieces: string[] = []
  const walk = (node: Node): void => {
    if (node.nodeType === 3 /* text */) pieces.push(node.textContent ?? '')
    if (node.nodeType !== 1 && node.nodeType !== 11) return
    if (node.nodeType === 1 && node !== control) {
      const element = node as Element
      if (['script', 'style', 'template', 'noscript'].includes(tagOf(element)) || isHidden(element)) return
      if (!options.nested && element.matches(CONTROL)) return
      if (!options.extras && isExtra(element)) return
      const label = clean(element.getAttribute('aria-label')) || clean(element.getAttribute('alt'))
      if (label !== '') pieces.push(label)
    }
    const inside = (node as Element).shadowRoot ?? null
    const slotted = node.nodeType === 1 && tagOf(node as Element) === 'slot' ? (node as HTMLSlotElement).assignedNodes({ flatten: true }) : []
    for (const child of slotted.length > 0 ? slotted : inside !== null ? inside.childNodes : node.childNodes) walk(child)
  }
  walk(control)
  return pieces
}

/** The same words read in the ways a page may have cut them up: "Pay" + "49 €", and "P" + "ay". */
function readings(pieces: string[]): string[] {
  return [clean(pieces.join(' ')), clean(pieces.join(''))].filter((text) => text !== '')
}

function shownNames(control: Element): string[] {
  const isControl = control.matches(CONTROL)
  const read = (nested: boolean): string[] => [
    ...readings(piecesOf(control, { extras: false, nested })),
    ...readings(piecesOf(control, { extras: true, nested })),
  ]
  let names = read(false)
  // A control that is nothing but another one inside it goes by that one's words.
  if (names.length === 0 && isControl) names = read(true)
  return names.filter((text) => isControl || text.length <= NAME_MAX)
}

/**
 * The names the control itself carries: its words, its label for screen
 * readers, and what an `<input>` button shows. Never text around it: a form's
 * legend "Payment" does not name the buttons in the form.
 */
function ownNames(control: Element): string[] {
  const names = [...shownNames(control), clean(control.getAttribute('aria-label'))]
  if (control.hasAttribute('aria-labelledby')) names.push(clean(accessibleName(control, control.getRootNode() as ParentNode)))
  if (isButtonInput(control)) names.push(clean((control as HTMLInputElement).value), clean(control.getAttribute('alt')))
  const found = names.filter((name) => name !== '')
  const title = clean(control.getAttribute('title'))
  return found.length === 0 && title !== '' ? [title] : found
}

/** The name of the clear payment button a click on this element would press, or null. */
export function paymentButtonName(element: Element): string | null {
  if (isWebLink(element)) return null
  let control = controlOf(element)
  const carrier = carrierOf(control)
  let names = ownNames(control)
  // The inner button of a component without words of its own: the component around it names it.
  for (let host = hostOf(control); names.length === 0 && host !== null; host = hostOf(control)) {
    control = host
    names = ownNames(control)
  }
  const name = names.find((candidate) => isClearPaymentName(candidate, carrier))
  return name === undefined ? null : name.slice(0, NAME_MAX)
}

/** Everything the control a click here activates is called, to tell whether it still reads as it did. */
export function pressLabel(element: Element): string {
  return ownNames(controlOf(element)).join('\n').slice(0, 4 * NAME_MAX)
}

function hostOf(element: Element): Element | null {
  const root = element.getRootNode()
  return 'host' in root ? (root as ShadowRoot).host : null
}
