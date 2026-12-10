/**
 * The public terms-of-service page: renders the checked-in
 * docs/legal/terms-of-service.md verbatim (`?raw` import — the same
 * reviewed-file pattern as the privacy policy, so the published text
 * cannot drift). Public for anonymous visitors; the extension's
 * restricted-site warnings link here ("our terms").
 */

import termsSource from '../../../../docs/legal/terms-of-service.md?raw'
import { MarkdownDoc } from '../components/MarkdownDoc'

export function LegalTermsPage() {
  return (
    <main className="page page--wide">
      <article className="doc">
        <MarkdownDoc source={termsSource} />
      </article>
    </main>
  )
}
