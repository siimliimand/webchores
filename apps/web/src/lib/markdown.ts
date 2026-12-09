/**
 * A tiny dependency-free markdown → block-model parser for the public legal
 * pages (`/legal/privacy`, `/legal/subprocessors`). Vite inlines the
 * checked-in documents from `docs/` as text via its built-in `?raw` suffix;
 * this module turns that text into typed blocks the pages render.
 *
 * It supports EXACTLY what those documents use — nothing more, so every
 * rule is pinned by markdown.test.ts:
 * - headings `#` / `##` / `###`
 * - paragraphs: consecutive non-blank lines joined with a single space
 * - bullet lists `- ` with ONE nesting level (a line indented two or more
 *   spaces starting with `- ` nests under the previous item; other indented
 *   lines continue the most recently opened item, joined with one space)
 * - pipe tables: a `|`-delimited line whose NEXT line is a `| --- | :--- |`
 *   separator (alignment ignored), then `|`-delimited body rows — otherwise
 *   the line is just paragraph text
 * - inline `**bold**`, `` `code` ``, `[text](url)`, parsed bold → code →
 *   link; the text inside a matched span is NEVER re-parsed
 * - HTML comments `<!-- … -->` (possibly multi-line): skipped entirely,
 *   the documents carry internal notes in them
 *
 * Pure module: no React, no imports, deterministic output — import-safe in
 * plain Node so vitest can pin every rule (same pattern as bringForward.ts).
 */

/* ------------------------------------------------------------------ */
/* The block model                                                     */
/* ------------------------------------------------------------------ */

/** Inline text pieces, in source order. */
export type InlineSpan =
  | { kind: 'text'; text: string }
  | { kind: 'bold'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'link'; text: string; url: string }

/** One top-level bullet; `sub` holds the (single) nesting level under it. */
export interface BulletListItem {
  spans: InlineSpan[]
  sub: Array<{ spans: InlineSpan[] }>
}

/** What a document parses into: a flat list of blocks, in source order. */
export type MarkdownBlock =
  /** `#`, `##`, `###`. */
  | { kind: 'heading'; level: 1 | 2 | 3; spans: InlineSpan[] }
  /** Consecutive non-blank lines joined with a single space. */
  | { kind: 'paragraph'; spans: InlineSpan[] }
  /** `- ` bullets; indented `- ` lines nest one level under an item. */
  | { kind: 'bullet-list'; items: BulletListItem[] }
  /** Header row, `---` separator row (alignment ignored), then body rows. */
  | { kind: 'table'; header: InlineSpan[][]; rows: InlineSpan[][][] }

/* ------------------------------------------------------------------ */
/* Inline spans                                                        */
/* ------------------------------------------------------------------ */

// Sticky (`y`) patterns so every match attempt is anchored exactly at the
// scan index — no global-state `lastIndex` surprises between calls.
const BOLD_PATTERN = /\*\*(.+?)\*\*/y
const CODE_PATTERN = /`([^`]+)`/y
const LINK_PATTERN = /\[([^\]]+)\]\(([^)]+)\)/y

function matchAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at
  return pattern.exec(text)
}

/**
 * Parses one text fragment (a line or joined lines) into spans. At each
 * index the earliest of bold → code → link wins; its captured text is taken
 * literally and never re-parsed, so `` `**x**` `` stays code and
 * `**has \`x\` inside**` stays bold — the flat-span contract the documents
 * rely on. Lone markers without their pair stay plain text.
 */
function parseInline(text: string): InlineSpan[] {
  const spans: InlineSpan[] = []
  let plain = ''
  let i = 0
  while (i < text.length) {
    const bold = matchAt(BOLD_PATTERN, text, i)
    const code = matchAt(CODE_PATTERN, text, i)
    const link = matchAt(LINK_PATTERN, text, i)
    const matched = bold ?? code ?? link
    if (matched === null) {
      plain += text.charAt(i)
      i += 1
      continue
    }
    if (plain !== '') {
      spans.push({ kind: 'text', text: plain })
      plain = ''
    }
    if (bold !== null) spans.push({ kind: 'bold', text: bold[1]! })
    else if (code !== null) spans.push({ kind: 'code', text: code[1]! })
    else spans.push({ kind: 'link', text: link![1]!, url: link![2]! })
    i += matched[0]!.length
  }
  if (plain !== '') spans.push({ kind: 'text', text: plain })
  return spans
}

/* ------------------------------------------------------------------ */
/* Block parsing                                                       */
/* ------------------------------------------------------------------ */

/** Splits a trimmed `| a | b |` row into trimmed cells (no escaped pipes). */
function splitTableRow(line: string): string[] {
  const body = line.endsWith('|') ? line.slice(1, -1) : line.slice(1)
  return body.split('|').map((cell) => cell.trim())
}

/** True for a `| --- | :--- |` separator row; alignment colons are ignored. */
function isTableSeparator(trimmed: string): boolean {
  if (!trimmed.startsWith('|')) return false
  const cells = splitTableRow(trimmed)
  return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell))
}

/** A table starts at a `|` line whose NEXT line is the separator row. */
function isTableStart(lines: string[], i: number): boolean {
  const line = (lines[i] ?? '').trim()
  return line.startsWith('|') && isTableSeparator((lines[i + 1] ?? '').trim())
}

/** Skips an HTML comment that may span several lines; returns the next index. */
function skipComment(lines: string[], start: number): number {
  let i = start
  // The opening line may already carry the closing marker; an unterminated
  // comment swallows the rest of the input (it is internal anyway).
  while (i < lines.length && !(lines[i] ?? '').includes('-->')) i += 1
  return Math.min(i + 1, lines.length)
}

/**
 * Gathers one bullet list starting at `start` (its first top-level `- `
 * line). The list ends at a blank line or any unindented non-bullet line;
 * comment lines inside it are skipped.
 */
function parseBulletList(lines: string[], start: number, blocks: MarkdownBlock[]): number {
  // Draft state: raw line fragments per item, parsed inline once at the end.
  interface Draft {
    text: string[]
    sub: string[][]
  }
  const items: Draft[] = []
  let top = -1 // index of the currently open top-level item
  let sub = -1 // index into items[top].sub, or -1 while the top item itself is open
  let i = start
  while (i < lines.length) {
    const raw = lines[i]!
    const trimmed = raw.trim()
    if (trimmed === '') break
    if (trimmed.startsWith('<!--')) {
      i = skipComment(lines, i)
      continue
    }
    const indent = raw.length - raw.trimStart().length
    if (trimmed.startsWith('- ')) {
      if (indent >= 2 && items.length > 0) {
        // One nesting level: an indented `- ` nests under the previous item.
        items[top]!.sub.push([trimmed.slice(2)])
        sub = items[top]!.sub.length - 1
      } else {
        items.push({ text: [trimmed.slice(2)], sub: [] })
        top = items.length - 1
        sub = -1
      }
      i += 1
      continue
    }
    if (indent >= 2 && top >= 0) {
      // Other indented lines continue the most recently opened item.
      if (sub >= 0) items[top]!.sub[sub]!.push(trimmed)
      else items[top]!.text.push(trimmed)
      i += 1
      continue
    }
    break
  }
  blocks.push({
    kind: 'bullet-list',
    items: items.map((item) => ({
      spans: parseInline(item.text.join(' ')),
      sub: item.sub.map((subLines) => ({ spans: parseInline(subLines.join(' ')) })),
    })),
  })
  return i
}

/**
 * Gathers a paragraph from `start`: consecutive non-blank lines that are
 * not another block's start, joined with a single space.
 */
function parseParagraph(lines: string[], start: number, blocks: MarkdownBlock[]): number {
  const parts: string[] = [(lines[start] ?? '').trim()]
  let i = start + 1
  while (i < lines.length) {
    const trimmed = (lines[i] ?? '').trim()
    if (trimmed === '') break
    if (
      trimmed.startsWith('<!--') ||
      /^#{1,3}\s/.test(trimmed) ||
      (lines[i] ?? '').startsWith('- ') ||
      isTableStart(lines, i)
    ) {
      break
    }
    parts.push(trimmed)
    i += 1
  }
  blocks.push({ kind: 'paragraph', spans: parseInline(parts.join(' ')) })
  return i
}

/** Gathers a table from `start` (its header row; the separator row follows). */
function parseTable(lines: string[], start: number, blocks: MarkdownBlock[]): number {
  const header = splitTableRow((lines[start] ?? '').trim()).map((cell) => parseInline(cell))
  let i = start + 2 // past the header row and the separator row
  const rows: InlineSpan[][][] = []
  while (i < lines.length) {
    const trimmed = (lines[i] ?? '').trim()
    if (!trimmed.startsWith('|')) break
    rows.push(splitTableRow(trimmed).map((cell) => parseInline(cell)))
    i += 1
  }
  blocks.push({ kind: 'table', header, rows })
  return i
}

/**
 * Parses a whole document (a docs markdown `?raw` import) into blocks, in
 * source order. Blank lines separate blocks; unknown line shapes degrade to
 * paragraph text — the parser never throws.
 */
export function parseMarkdown(src: string): MarkdownBlock[] {
  const lines = src.split(/\r?\n/)
  const blocks: MarkdownBlock[] = []
  let i = 0
  while (i < lines.length) {
    const trimmed = (lines[i] ?? '').trim()
    if (trimmed === '') {
      i += 1
      continue
    }
    if (trimmed.startsWith('<!--')) {
      i = skipComment(lines, i)
      continue
    }
    const heading = /^(#{1,3})\s+(.+)$/.exec(trimmed)
    if (heading !== null) {
      blocks.push({
        kind: 'heading',
        // The regex pins the hash run to length 1..3, so the cast is exact.
        level: heading[1]!.length as 1 | 2 | 3,
        spans: parseInline(heading[2]!),
      })
      i += 1
      continue
    }
    if (isTableStart(lines, i)) {
      i = parseTable(lines, i, blocks)
      continue
    }
    if ((lines[i] ?? '').startsWith('- ')) {
      i = parseBulletList(lines, i, blocks)
      continue
    }
    i = parseParagraph(lines, i, blocks)
  }
  return blocks
}
