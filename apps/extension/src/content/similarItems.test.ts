// @vitest-environment jsdom
import { describe, expect, test } from 'vitest'
import { resolveLocatorCandidates } from '@bwa/interpreter'
import { findListAgain, findSimilarItems } from './similarItems'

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

  test('finds the list again after a reload that gives it a new id', () => {
    const page = (load: string) =>
      `<main><section id="jobs_list_${load}_Container">${[1, 2, 3].map((n) => `<article id="jobad_${load}${n}_Container"><a id="jobad_${load}${n}_Url" href="/job-${n}">Job ${n}</a></article>`).join('')}</section></main>`
    const similar = pick(page('6b2247b0d6229'), 'article a')
    expect(similar?.count).toBe(3)
    document.body.innerHTML = page('6b2247b17ec5d')
    expect(resolveLocatorCandidates(similar?.locator ?? '', document)).toHaveLength(3)
  })

  test('an element that stands alone has no list', () => {
    expect(pick('<main><a id="only" href="/a">Only</a></main>', '#only')).toBeNull()
  })
})

describe('findListAgain', () => {
  const page = (load: string, jobs: number[]) =>
    `<nav><ul><li><a href="/a">A</a></li><li><a href="/b">B</a></li></ul></nav><main><section id="jobs_list_${load}_Container">${jobs.map((n) => `<article><a id="jobad_${load}${n}_Url" href="/job-${n}">Job ${n}</a></article>`).join('')}</section></main>`
  const recorded = ['role=link[name=Job 1]', 'attr:id=jobad_6b226d0af0c021_Url', 'attr:href=/job-1', 'css=#jobad_6b226d0af0c021_Url', 'pos=10,10']

  test('finds the list from the item that was opened, whose own id has changed', () => {
    document.body.innerHTML = page('6b2247b17ec5d', [3, 1, 2])
    expect(resolveLocatorCandidates('css=#jobs_list_6b226d0af0c02_Container > article > a', document)).toHaveLength(0)
    const list = findListAgain(document, recorded)
    expect(list?.names).toEqual(['Job 3', 'Job 1', 'Job 2'])
    expect(list?.locator).not.toContain('6b2247b17ec5d')
  })

  test('does not take another list when the item is not on the page', () => {
    document.body.innerHTML = page('6b2247b17ec5d', [7, 8])
    expect(findListAgain(document, [...recorded, 'css=li:nth-of-type(1) > a'])).toBeNull()
  })
})
