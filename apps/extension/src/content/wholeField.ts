/**
 * What a rule about words has to read when only a part of it was named. A
 * page's outline offers headings and links, not blocks of text: a section
 * heading stands for its section ("About the job" for the description under
 * it), and one link of a list of links for the whole list (one country for
 * all of them). Read alone, the part would say the same on no other item.
 */

/// <reference lib="dom" />

/** Text a section has to hold beside its heading to be more than the heading's own box. */
const SECTION_MIN_TEXT = 200
/** This many alike links side by side are a list. */
const LIST_MIN_LINKS = 3

const textOf = (element: Element): string => (element.textContent ?? '').replace(/\s+/g, ' ').trim()

export function wholeFieldOf(element: Element): Element {
  // Not h1: the title of the page is a value of its own.
  const heading = element.closest('h2, h3, h4, h5, h6')
  if (heading !== null && textOf(heading) === textOf(element)) {
    const enough = textOf(heading).length + SECTION_MIN_TEXT
    let section: Element = heading
    while (textOf(section).length < enough) {
      const parent: Element | null = section.parentElement
      if (parent === null || /^(MAIN|BODY|HTML)$/.test(parent.tagName)) break
      section = parent
    }
    return section
  }
  const link = element.closest('a')
  if (link === null || textOf(link) !== textOf(element)) return element
  // The links stand side by side, or each alone in its own list item.
  const item = link.parentElement?.tagName === 'LI' && link.parentElement.children.length === 1 ? link.parentElement : link
  const list = item.parentElement
  if (list === null) return element
  const alike = [...list.children].filter((child) => child.tagName === item.tagName)
  return alike.length >= LIST_MIN_LINKS ? list : element
}
