/**
 * The public subprocessor list page: renders the checked-in
 * docs/legal/subprocessors.md verbatim (same `?raw` import pattern as the
 * privacy page — the published list cannot drift from the reviewed file).
 * THIN renderer — the parsing lives in lib/markdown.ts and the block→JSX
 * mapping in components/MarkdownDoc. No session logic: this route is public
 * for anonymous visitors.
 */

import subprocessorsSource from '../../../../docs/legal/subprocessors.md?raw'
import { MarkdownDoc } from '../components/MarkdownDoc'

export function LegalSubprocessorsPage() {
  return (
    <main className="page page--wide">
      <article className="doc">
        <MarkdownDoc source={subprocessorsSource} />
      </article>
    </main>
  )
}
