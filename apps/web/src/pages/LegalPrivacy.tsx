/**
 * The public privacy-policy page: renders the checked-in
 * docs/store/privacy-policy.md verbatim. The page imports the same reviewed
 * file the Chrome Web Store listing ships from (`?raw`), so the published
 * text cannot drift from the document. THIN renderer — the parsing lives in
 * lib/markdown.ts and the block→JSX mapping in components/MarkdownDoc. No
 * session logic: this route is public for anonymous visitors.
 */

import policySource from '../../../../docs/store/privacy-policy.md?raw'
import { MarkdownDoc } from '../components/MarkdownDoc'

export function LegalPrivacyPage() {
  return (
    <main className="page page--wide">
      <article className="doc">
        <MarkdownDoc source={policySource} />
      </article>
    </main>
  )
}
