import { callGoogle, ensureOk, DOCS_API, type GoogleDeps } from './client'
import { GoogleWriteError } from './errors'

export interface DocTarget {
  fileId: string
}

export interface DocBatch {
  batchId: string
  /** `webchores:<workflow>:<step>`: every named range of the step starts with it. */
  rangePrefix: string
  lines: string[]
}

export type DocAddResult = { added: number; alreadyThere: boolean }

interface DocumentBody {
  revisionId?: string
  body?: { content?: Array<{ endIndex?: number }> }
  namedRanges?: Record<string, { namedRanges?: Array<{ name?: string }> }>
}

const MAX_EDIT_CONFLICTS = 3

async function readDocument(deps: GoogleDeps, fileId: string): Promise<DocumentBody> {
  const answer = await callGoogle<DocumentBody>(deps, 'GET', `${DOCS_API}/${fileId}`)
  ensureOk(answer, 'reading the document')
  return answer.body ?? {}
}

function rangesOf(document: DocumentBody, prefix: string): string[] {
  return Object.keys(document.namedRanges ?? {}).filter((name) => name.startsWith(`${prefix}:`))
}

/**
 * Adds lines at the end of a Doc, once. The batch's marker is a named range
 * `<prefix>:<batchId>` over the added lines; the earlier one is removed (not its
 * text) in the same call. `requiredRevisionId` makes the call fail when the text
 * changed in between; the document is then read again and the call repeated.
 */
export async function addLinesToDoc(deps: GoogleDeps, target: DocTarget, batch: DocBatch): Promise<DocAddResult> {
  const marker = `${batch.rangePrefix}:${batch.batchId}`
  for (let attempt = 0; attempt < MAX_EDIT_CONFLICTS; attempt++) {
    const document = await readDocument(deps, target.fileId)
    const ranges = rangesOf(document, batch.rangePrefix)
    if (ranges.includes(marker)) return { added: 0, alreadyThere: true }
    const end = document.body?.content?.at(-1)?.endIndex
    if (end === undefined) throw new GoogleWriteError('choose-another-file', 'The document has no body to add to.')
    // The last position of a Doc is its final newline: insert just before it.
    const at = Math.max(1, end - 1)
    const empty = end <= 2
    const text = `${empty ? '' : '\n'}${batch.lines.join('\n')}`
    const start = at + (empty ? 0 : 1)
    const requests = [
      ...ranges.map((name) => ({ deleteNamedRange: { name } })),
      { insertText: { location: { index: at }, text } },
      { createNamedRange: { name: marker, range: { startIndex: start, endIndex: start + text.length - (empty ? 0 : 1) } } },
    ]
    const answer = await callGoogle<{ error?: { status?: string } }>(deps, 'POST', `${DOCS_API}/${target.fileId}:batchUpdate`, {
      requests,
      ...(document.revisionId !== undefined ? { writeControl: { requiredRevisionId: document.revisionId } } : {}),
    })
    if (answer.status === 400 && answer.body?.error?.status === 'FAILED_PRECONDITION') continue // the text changed in between
    ensureOk(answer, 'adding the lines')
    return { added: batch.lines.length, alreadyThere: false }
  }
  throw new GoogleWriteError('retry-later', 'The document kept changing; trying again later.')
}
