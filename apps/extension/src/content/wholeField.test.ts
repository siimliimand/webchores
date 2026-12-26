// @vitest-environment jsdom
import { describe, expect, test } from 'vitest'
import { wholeFieldOf } from './wholeField'

function whole(html: string, selector: string): Element {
  document.body.innerHTML = html
  return wholeFieldOf(document.querySelector(selector) as Element)
}

const description = 'We build web applications for our clients. '.repeat(8)

describe('wholeFieldOf', () => {
  test('a section heading stands for its section, past the box that holds the heading alone', () => {
    const html = `<main><section id="about"><div><h2>About the job</h2></div><div><p>${description}We use React.</p></div></section><section>Related jobs</section></main>`
    expect(whole(html, 'h2').id).toBe('about')
  })

  test('a section is never widened to the whole page', () => {
    expect(whole('<main><h2 id="h">Short</h2></main>', 'h2').id).toBe('h')
  })

  test('one link of a list stands for the list, side by side or one in each list item', () => {
    expect(whole('<div id="countries"><a>Andorra</a><a id="ee">Estonia</a><a>Spain</a></div>', '#ee').id).toBe('countries')
    expect(whole('<ul id="skills"><li><a>PHP</a></li><li><a id="ts">TypeScript</a></li><li><a>SQL</a></li></ul>', '#ts').id).toBe('skills')
  })

  test.each([
    ['the page title', '<h1 id="x">Senior developer</h1>'],
    ['a link among two', '<div><a id="x">Apply</a><a>Save</a></div>'],
    ['a plain value', '<div><span id="x">Full-time</span></div>'],
  ])('%s is read as it is', (_name, html) => {
    expect(whole(html, '#x').id).toBe('x')
  })
})
