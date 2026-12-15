// @vitest-environment jsdom
import { describe, expect, test } from 'vitest'
import { resolveLocatorCandidates } from '@bwa/interpreter'
import { findSimilarItems } from './similarItems'

function pick(html: string, selector: string) {
  document.body.innerHTML = html
  return findSimilarItems(document, document.querySelector(selector) as Element)
}

describe('findSimilarItems', () => {
  test('finds the title link of every card although each has its own name, address and id', () => {
    const similar = pick(
      '<nav><a href="/x">Home</a></nav><ul id="list">' +
        ['Oak', 'Pine', 'Birch'].map((name, i) => `<li id="item-${i}"><h3><a id="t${i}" href="/i/${i}" target="_blank">${name}</a></h3><a href="#">Save</a></li>`).join('') +
        '</ul>',
      '#t1',
    )
    expect(similar).toMatchObject({ count: 3, names: ['Oak', 'Pine', 'Birch'] })
    expect(resolveLocatorCandidates(similar?.locator ?? '', document).map((el) => el.id)).toEqual(['t0', 't1', 't2'])
  })

  test('takes the same link of every row, not the links next to each other in one cell', () => {
    const rows = [1, 2, 3, 4].map((n) => `<tr><td>Row ${n}</td><td><a class="v" href="/v/${n}">View ${n}</a> <a href="/d/${n}">Download ${n}</a></td></tr>`).join('')
    const similar = pick(`<table><thead><tr><th>Name</th><th></th></tr></thead><tbody>${rows}</tbody></table>`, 'tr:nth-of-type(2) a.v')
    expect(similar?.names).toEqual(['View 1', 'View 2', 'View 3', 'View 4'])
  })

  test('uses the shared name when every item has the same one', () => {
    const similar = pick('<div><p><button>View invoice</button></p><p><button id="b">View invoice</button></p></div>', '#b')
    expect(similar).toMatchObject({ count: 2, locator: 'role=button[name=View invoice]' })
  })

  test('an element that stands alone has no list', () => {
    expect(pick('<main><a id="only" href="/a">Only</a></main>', '#only')).toBeNull()
  })
})
