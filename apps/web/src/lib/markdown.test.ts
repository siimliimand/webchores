/**
 * Parser tests for lib/markdown.ts: the exact feature set the public legal
 * documents (docs/store/privacy-policy.md, docs/legal/subprocessors.md) use
 * — headings, joined paragraphs, one nested bullet level, pipe tables,
 * inline bold/code/link, and skipped HTML comments. Plain Node: the parser
 * is pure, so every rule is pinned without a browser or React.
 */

import { describe, expect, test } from 'vitest'
import { parseMarkdown, type MarkdownBlock } from './markdown'

/** The kind of every block, for shape assertions. */
const kindsOf = (blocks: MarkdownBlock[]): string[] => blocks.map((block) => block.kind)

/** The visible text of a paragraph/heading block (span kinds ignored). */
function spansText(block: MarkdownBlock | undefined): string {
  if (block === undefined || (block.kind !== 'paragraph' && block.kind !== 'heading')) {
    throw new Error(`expected a paragraph or heading, got: ${String(block?.kind)}`)
  }
  return block.spans.map((span) => span.text).join('')
}

describe('headings', () => {
  test('levels 1 to 3 carry their text as a single span', () => {
    const blocks = parseMarkdown('# One\n## Two\n### Three')
    expect(kindsOf(blocks)).toEqual(['heading', 'heading', 'heading'])
    expect(blocks[0]).toEqual({ kind: 'heading', level: 1, spans: [{ kind: 'text', text: 'One' }] })
    expect(blocks[1]).toEqual({ kind: 'heading', level: 2, spans: [{ kind: 'text', text: 'Two' }] })
    expect(blocks[2]).toEqual({ kind: 'heading', level: 3, spans: [{ kind: 'text', text: 'Three' }] })
  })

  test('four hashes are not a heading — the text degrades to a paragraph', () => {
    expect(parseMarkdown('#### Four')).toEqual([
      { kind: 'paragraph', spans: [{ kind: 'text', text: '#### Four' }] },
    ])
  })
})

describe('paragraphs', () => {
  test('consecutive non-blank lines join with a single space', () => {
    const blocks = parseMarkdown('first line\nsecond line\nthird\n\nsecond paragraph')
    expect(kindsOf(blocks)).toEqual(['paragraph', 'paragraph'])
    expect(spansText(blocks[0])).toBe('first line second line third')
    expect(spansText(blocks[1])).toBe('second paragraph')
  })

  test('windows line endings join the same way', () => {
    expect(spansText(parseMarkdown('over\r\ntwo lines')[0])).toBe('over two lines')
  })
})

describe('inline spans', () => {
  test('bold, code and link in one paragraph', () => {
    const blocks = parseMarkdown('a **bold** bit, a `code` bit and a [link](https://example.com/x)')
    expect(blocks).toEqual([
      {
        kind: 'paragraph',
        spans: [
          { kind: 'text', text: 'a ' },
          { kind: 'bold', text: 'bold' },
          { kind: 'text', text: ' bit, a ' },
          { kind: 'code', text: 'code' },
          { kind: 'text', text: ' bit and a ' },
          { kind: 'link', text: 'link', url: 'https://example.com/x' },
        ],
      },
    ])
  })

  test('code span text is literal — bold markers inside stay code text', () => {
    const blocks = parseMarkdown('run `npm run **never-bold**` now')
    expect(blocks).toEqual([
      {
        kind: 'paragraph',
        spans: [
          { kind: 'text', text: 'run ' },
          { kind: 'code', text: 'npm run **never-bold**' },
          { kind: 'text', text: ' now' },
        ],
      },
    ])
  })

  test('bold span text is literal too — a code tick inside stays bold text', () => {
    expect(parseMarkdown('**has `code` inside**')).toEqual([
      { kind: 'paragraph', spans: [{ kind: 'bold', text: 'has `code` inside' }] },
    ])
  })

  test('lone markers without their pair stay plain text', () => {
    expect(parseMarkdown('a ** lonely * and a ` tick')).toEqual([
      { kind: 'paragraph', spans: [{ kind: 'text', text: 'a ** lonely * and a ` tick' }] },
    ])
  })

  test('spans work inside a bullet, including links', () => {
    const blocks = parseMarkdown('- see [the docs](https://example.com/a) and `bwa` for **more**')
    expect(blocks).toEqual([
      {
        kind: 'bullet-list',
        items: [
          {
            spans: [
              { kind: 'text', text: 'see ' },
              { kind: 'link', text: 'the docs', url: 'https://example.com/a' },
              { kind: 'text', text: ' and ' },
              { kind: 'code', text: 'bwa' },
              { kind: 'text', text: ' for ' },
              { kind: 'bold', text: 'more' },
            ],
            sub: [],
          },
        ],
      },
    ])
  })
})

describe('bullet lists', () => {
  test('an indented `- ` nests under the previous item; indented text continues it', () => {
    const blocks = parseMarkdown(
      '- top one\n  continued\n- top two\n  - sub a\n    sub continued\n  - sub b\n- top three',
    )
    expect(blocks).toEqual([
      {
        kind: 'bullet-list',
        items: [
          { spans: [{ kind: 'text', text: 'top one continued' }], sub: [] },
          {
            spans: [{ kind: 'text', text: 'top two' }],
            sub: [
              { spans: [{ kind: 'text', text: 'sub a sub continued' }] },
              { spans: [{ kind: 'text', text: 'sub b' }] },
            ],
          },
          { spans: [{ kind: 'text', text: 'top three' }], sub: [] },
        ],
      },
    ])
  })

  test('a blank line ends the list; so does an unindented non-bullet line', () => {
    expect(kindsOf(parseMarkdown('- a\n\nafter'))).toEqual(['bullet-list', 'paragraph'])
    expect(kindsOf(parseMarkdown('- a\nplain paragraph line'))).toEqual(['bullet-list', 'paragraph'])
  })
})

describe('tables', () => {
  test('header + separator + body rows; cells keep their bold and code', () => {
    const blocks = parseMarkdown(
      '| Name | Kind |\n| --- | :--- |\n| **Bold** row | `code` cell |\n| plain | second |',
    )
    expect(blocks).toEqual([
      {
        kind: 'table',
        header: [[{ kind: 'text', text: 'Name' }], [{ kind: 'text', text: 'Kind' }]],
        rows: [
          [
            [{ kind: 'bold', text: 'Bold' }, { kind: 'text', text: ' row' }],
            [{ kind: 'code', text: 'code' }, { kind: 'text', text: ' cell' }],
          ],
          [[{ kind: 'text', text: 'plain' }], [{ kind: 'text', text: 'second' }]],
        ],
      },
    ])
  })

  test('a `|` line whose next line is not a separator row stays a paragraph', () => {
    expect(parseMarkdown('| just text |')).toEqual([
      { kind: 'paragraph', spans: [{ kind: 'text', text: '| just text |' }] },
    ])
    expect(parseMarkdown('| a |\nnot a separator')).toEqual([
      { kind: 'paragraph', spans: [{ kind: 'text', text: '| a | not a separator' }] },
    ])
  })

  test('a `|` line at the end of the input (no next line) stays a paragraph', () => {
    expect(parseMarkdown('| dangling')).toEqual([
      { kind: 'paragraph', spans: [{ kind: 'text', text: '| dangling' }] },
    ])
  })
})

describe('HTML comments', () => {
  test('a single-line comment between paragraphs is skipped entirely', () => {
    const blocks = parseMarkdown('before\n<!-- internal note -->\nafter')
    expect(kindsOf(blocks)).toEqual(['paragraph', 'paragraph'])
    expect(spansText(blocks[0])).toBe('before')
    expect(spansText(blocks[1])).toBe('after')
  })

  test('a multi-line comment is skipped and emits no block', () => {
    const blocks = parseMarkdown('before\n\n<!--\nmulti\nline note\n-->\n\nafter')
    expect(kindsOf(blocks)).toEqual(['paragraph', 'paragraph'])
    expect(spansText(blocks[1])).toBe('after')
  })
})

describe('a realistic mini-document', () => {
  test('combines every supported construct in order', () => {
    const source = [
      '# Legal Doc',
      '',
      '<!-- draft note, not published -->',
      '',
      'Intro paragraph over',
      'two lines with `code`.',
      '',
      '- **First** bullet',
      '  - nested [link](https://example.com/a)',
      '- Second bullet',
      '',
      '## Table section',
      '',
      '| Key | Value |',
      '| :--- | --- |',
      '| `a` | **b** |',
      '',
      'Closing line.',
    ].join('\n')
    const blocks = parseMarkdown(source)
    expect(kindsOf(blocks)).toEqual(['heading', 'paragraph', 'bullet-list', 'heading', 'table', 'paragraph'])
    expect(blocks[0]).toEqual({ kind: 'heading', level: 1, spans: [{ kind: 'text', text: 'Legal Doc' }] })
    expect(spansText(blocks[1])).toBe('Intro paragraph over two lines with code.')
    expect(blocks[2]).toEqual({
      kind: 'bullet-list',
      items: [
        {
          spans: [{ kind: 'bold', text: 'First' }, { kind: 'text', text: ' bullet' }],
          sub: [
            {
              spans: [
                { kind: 'text', text: 'nested ' },
                { kind: 'link', text: 'link', url: 'https://example.com/a' },
              ],
            },
          ],
        },
        { spans: [{ kind: 'text', text: 'Second bullet' }], sub: [] },
      ],
    })
    expect(blocks[3]).toEqual({ kind: 'heading', level: 2, spans: [{ kind: 'text', text: 'Table section' }] })
    expect(blocks[4]).toEqual({
      kind: 'table',
      header: [[{ kind: 'text', text: 'Key' }], [{ kind: 'text', text: 'Value' }]],
      rows: [[[{ kind: 'code', text: 'a' }], [{ kind: 'bold', text: 'b' }]]],
    })
    expect(blocks[5]).toEqual({ kind: 'paragraph', spans: [{ kind: 'text', text: 'Closing line.' }] })
  })
})

describe('edge cases', () => {
  test('blank lines everywhere parse to no blocks', () => {
    expect(parseMarkdown('')).toEqual([])
    expect(parseMarkdown('\n\n   \n\t\n')).toEqual([])
  })
})
