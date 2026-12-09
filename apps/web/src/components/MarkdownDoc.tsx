/**
 * Shared block renderer for the public legal pages: turns lib/markdown.ts's
 * block model into JSX. Content-only by design — the pages own the
 * `<main>`/`<article>` chrome, and the document text arrives as a prop (a
 * docs markdown `?raw` import, so the published page cannot drift from the
 * reviewed file). External links open in a new tab; same-origin links stay
 * in this one.
 */

import { Fragment, type ReactNode } from 'react'
import { parseMarkdown, type InlineSpan } from '../lib/markdown'

/** http(s) links are off-origin; everything else stays in this tab. */
function isExternal(url: string): boolean {
  return /^https?:\/\//i.test(url)
}

function renderSpans(spans: InlineSpan[]): ReactNode[] {
  return spans.map((span, index) => {
    switch (span.kind) {
      case 'text':
        return <Fragment key={index}>{span.text}</Fragment>
      case 'bold':
        return <strong key={index}>{span.text}</strong>
      case 'code':
        return <code key={index}>{span.text}</code>
      case 'link':
        return isExternal(span.url) ? (
          <a key={index} href={span.url} target="_blank" rel="noreferrer">
            {span.text}
          </a>
        ) : (
          <a key={index} href={span.url}>
            {span.text}
          </a>
        )
    }
  })
}

export function MarkdownDoc({ source }: { source: string }) {
  const blocks = parseMarkdown(source)
  return (
    <>
      {blocks.map((block, index) => {
        switch (block.kind) {
          case 'heading': {
            const Heading = `h${block.level}` as 'h1' | 'h2' | 'h3'
            return <Heading key={index}>{renderSpans(block.spans)}</Heading>
          }
          case 'paragraph':
            return <p key={index}>{renderSpans(block.spans)}</p>
          case 'bullet-list':
            return (
              <ul key={index}>
                {block.items.map((item, itemIndex) => (
                  <li key={itemIndex}>
                    {renderSpans(item.spans)}
                    {item.sub.length > 0 && (
                      <ul>
                        {item.sub.map((child, childIndex) => (
                          <li key={childIndex}>{renderSpans(child.spans)}</li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
            )
          case 'table':
            return (
              <table key={index} className="table">
                <thead>
                  <tr>
                    {block.header.map((cell, cellIndex) => (
                      <th key={cellIndex}>{renderSpans(cell)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rowIndex) => (
                    <tr key={rowIndex}>
                      {row.map((cell, cellIndex) => (
                        <td key={cellIndex}>{renderSpans(cell)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            )
        }
      })}
    </>
  )
}
