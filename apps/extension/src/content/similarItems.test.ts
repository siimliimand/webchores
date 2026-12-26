// @vitest-environment jsdom
import { describe, expect, test } from 'vitest'
import { resolveLocatorCandidates } from '@bwa/interpreter'
import { allLinked, findGroup, findListAgain, isGeneratedClass, itemAddress } from './similarItems'

function pick(html: string, selector: string) {
  document.body.innerHTML = html
  return findGroup(document, { include: [document.querySelector(selector) as Element] })
}

describe('findGroup', () => {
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

function el(selector: string): Element {
  return document.querySelector(selector) as Element
}
function many(selector: string): Element[] {
  return [...document.querySelectorAll(selector)]
}

describe('findGroup with several clicks', () => {
  const ads = (n: number, cls: string) => Array.from({ length: n }, (_, i) => `<div class="${cls}"><a id="${cls}${i}" href="/ad/${i}">Ad ${i}</a></div>`).join('')

  test('an item added from a second section widens the group to both sections', () => {
    document.body.innerHTML = `<main><section id="top">${ads(3, 'a')}</section><section id="more">${ads(2, 'b')}</section></main>`
    const first = findGroup(document, { include: [el('#a0')] })
    expect(first?.count).toBe(3)
    const both = findGroup(document, { include: [el('#a0'), el('#b0')], previous: first?.elements })
    expect(both?.count).toBe(5)
    expect(resolveLocatorCandidates(both?.locator ?? '', document)).toHaveLength(5)
  })

  test('a banner built like the ads is told apart by a class', () => {
    document.body.innerHTML = `<ul>${[0, 1, 2].map((i) => `<li class="ad"><a id="x${i}" href="/${i}">Ad ${i}</a></li>`).join('')}<li class="banner"><a id="ban" href="/b">Sponsored</a></li></ul>`
    const unfiltered = findGroup(document, { include: [el('#x0')] })
    expect(unfiltered?.count).toBe(4)
    const corrected = findGroup(document, { include: [el('#x0')], exclude: [el('#ban')], previous: unfiltered?.elements })
    expect(corrected?.count).toBe(3)
    expect(corrected?.locator).toContain('.ad')
    expect(corrected?.elements).not.toContain(el('#ban'))
  })

  test('a class that looks generated is not used', () => {
    document.body.innerHTML = `<ul>${[0, 1].map((i) => `<li class="css-1x2y3z"><a id="x${i}" href="/${i}">Ad ${i}</a></li>`).join('')}<li class="css-9q8w7e"><a id="ban" href="/b">Sponsored</a></li></ul>`
    expect(findGroup(document, { include: [el('#x0')], exclude: [el('#ban')] })).toBeNull()
    expect(isGeneratedClass('css-1x2y3z')).toBe(true)
    expect(isGeneratedClass('sc-bdnxRM')).toBe(true)
    expect(isGeneratedClass('ad-card')).toBe(false)
    expect(isGeneratedClass('col-md-6')).toBe(false)
  })

  test('says so when no rule fits all clicks', () => {
    document.body.innerHTML = '<div><p><a id="a" href="/a">A</a></p></div><footer><span><b><a id="z" href="/z">Z</a></b></span></footer>'
    expect(findGroup(document, { include: [el('#a'), el('#z')] })).toBeNull()
  })

  test('removing an element the group took in leaves the rest', () => {
    document.body.innerHTML = `<ul>${[0, 1, 2, 3].map((i) => `<li class="${i === 3 ? 'old' : 'ad'}"><a id="x${i}" href="/${i}">Ad ${i}</a></li>`).join('')}</ul>`
    const group = findGroup(document, { include: [el('#x0')], exclude: [el('#x3')] })
    expect(group?.count).toBe(3)
  })

  test('a group of several clicks keeps its rule after a reload with new ids and other items', () => {
    const load = (hash: string, n: number) =>
      `<main><section id="list_${hash}_Container">${Array.from({ length: n }, (_, i) => `<article class="job"><a id="job_${hash}${i}_Url" href="/job-${hash}-${i}">Job ${i}</a></article>`).join('')}<article class="promo"><a id="p_${hash}" href="/p">Promo</a></article></section></main>`
    document.body.innerHTML = load('6b2247b0d6229', 4)
    const group = findGroup(document, { include: [el('article.job a')], exclude: [el('article.promo a')] })
    expect(group?.count).toBe(4)
    document.body.innerHTML = load('6b2247b17ec5d', 7)
    const again = resolveLocatorCandidates(group?.locator ?? '', document)
    expect(again).toHaveLength(7)
    expect(again.every((element) => element.closest('article')?.className === 'job')).toBe(true)
    expect(group?.locator).not.toContain('6b2247b0d6229')
  })

  test('answers fast on a page with 2,000 rows', () => {
    document.body.innerHTML = `<main><table><tbody>${Array.from({ length: 2000 }, (_, i) => `<tr class="${i % 50 === 49 ? 'ad' : 'row'}"><td>${i}</td><td><a href="/r/${i}">Row ${i}</a></td></tr>`).join('')}</tbody></table></main>`
    const started = performance.now()
    const group = findGroup(document, { include: [many('tr.row a')[0] as Element], exclude: [many('tr.ad a')[0] as Element] }, () => 0)
    const took = performance.now() - started
    expect(group?.count).toBe(1960)
    // The 200 ms budget is switched off here (the clock stands still) to measure the whole search in jsdom, which is slower than Chrome.
    expect(took).toBeLessThan(5000)
  })
})

describe('itemAddress and allLinked', () => {
  const all = (html: string): Element[] => {
    document.body.innerHTML = html
    return [...document.querySelectorAll('li')]
  }

  test('the link around the element or the element itself; only web addresses', () => {
    all('<a href="https://x.example/around"><span id="a">in</span></a><a id="self" href="/relative">s</a><a href="mailto:a@x.example"><span id="mail">m</span></a>')
    expect(itemAddress(document.getElementById('a') as Element)).toBe('https://x.example/around')
    expect(itemAddress(document.getElementById('self') as Element)).toBe(new URL('/relative', document.baseURI).href)
    expect(itemAddress(document.getElementById('mail') as Element)).toBeNull()
  })

  test('all linked: every item has its own address, none of them the open page', () => {
    const items = all('<ul><li><a href="https://x.example/1">1</a></li><li><a href="https://x.example/2">2</a></li></ul>')
    expect(allLinked(items, 'https://x.example/list')).toBe(true)
    expect(allLinked(items, 'https://x.example/2#top')).toBe(false)
    expect(allLinked(all('<ul><li><a href="https://x.example/1">1</a></li><li>2</li></ul>'), 'https://x.example/list')).toBe(false)
    expect(allLinked([], 'https://x.example/list')).toBe(false)
  })

  test('a long list may hold a "view all" entry and an item shown twice', () => {
    const jobs = Array.from({ length: 40 }, (_, n) => `https://x.example/job/${n}`)
    const rows = (addresses: string[]): Element[] => all(`<ul>${addresses.map((address) => `<li><a href="${address}">a</a></li>`).join('')}</ul>`)
    expect(allLinked(rows([...jobs, jobs[0] as string, 'https://x.example/list']), 'https://x.example/list')).toBe(true)
    // Rows whose links are all the same ("Apply") tell no items apart.
    expect(allLinked(rows(jobs.map(() => 'https://x.example/apply')), 'https://x.example/list')).toBe(false)
    expect(allLinked(rows(jobs.map((_, n) => `https://x.example/list#${n}`)), 'https://x.example/list')).toBe(false)
  })
})

describe('a list with an advert among its items', () => {
  const pick = (html: string, selector: string) => {
    document.body.innerHTML = html
    return findGroup(document, { include: [document.querySelector(selector) as Element], skipOdd: true })
  }
  const origin = window.location.origin
  const list = (hrefs: string[]): string => `<ul id="jobs">${hrefs.map((href, n) => `<li><a href="${href}">Item ${n}</a></li>`).join('')}</ul>`
  const jobs = Array.from({ length: 30 }, (_, n) => `/remote-jobs/job-${n}`)

  test('the entry whose link leads elsewhere is left out of the rule', () => {
    const group = pick(list([...jobs.slice(0, 2), '/listing_ads/13/click', ...jobs.slice(2)]), 'a[href="/remote-jobs/job-0"]')
    expect(group?.locator).toContain('[href^="/remote-jobs/"]')
    expect(group?.count).toBe(30)
    expect(group?.elements.map((element) => element.getAttribute('href'))).toEqual(jobs)
  })

  test('links written with the site in front are read the same way', () => {
    const full = jobs.map((href) => `${origin}${href}`)
    expect(pick(list([...full, `${origin}/apply`]), 'a')?.count).toBe(30)
  })

  test.each([
    ['links that lead all over the site', jobs.map((_, n) => `/section-${n % 3}/page-${n}`)],
    ['a short list', [...jobs.slice(0, 10), '/listing_ads/13/click']],
    ['several other entries', [...jobs, '/a/1', '/b/2', '/c/3']],
  ])('%s are all kept', (_name, hrefs) => {
    expect(pick(list(hrefs), 'a')?.count).toBe(hrefs.length)
  })

  test('the entry the user chose is never left out', () => {
    expect(pick(list([...jobs, '/listing_ads/13/click']), 'a[href="/listing_ads/13/click"]')?.count).toBe(31)
  })
  test('a list the user points at is left as it is', () => {
    document.body.innerHTML = list([...jobs, '/listing_ads/13/click'])
    expect(findGroup(document, { include: [document.querySelector('a') as Element] })?.count).toBe(31)
  })
})
