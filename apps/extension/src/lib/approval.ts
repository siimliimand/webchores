/**
 * What approving a workflow version must request (design.md decision 8):
 * site access as match patterns derived from the approved site list, plus the
 * optional `downloads` permission when any step captures or saves a file.
 *
 * Pure logic, no `chrome.*` — the side panel calls `browser.permissions.request`
 * with this inside the approve click handler; the background records the
 * requested grants with the approval (task 4.3).
 */

import type { WorkflowDocument } from '@bwa/workflow-schema'

export interface ApprovalRequest {
  /** Match patterns, one per approved domain (`*://*.domain/*`). */
  origins: string[]
  /** Optional permissions to request alongside site access. */
  optionalPermissions: string[]
}

/** Steps that produce or save a file, so the `downloads` permission is needed. */
const FILE_STEP_TYPES = new Set(['download', 'save_page'])

export function computeApprovalRequest(doc: WorkflowDocument): ApprovalRequest {
  // `*.` in a Chrome match pattern covers the bare domain and every subdomain.
  const origins = [...new Set(doc.permissions.domains.map((domain) => `*://*.${domain}/*`))]
  const needsDownloads = doc.steps.some((step) => FILE_STEP_TYPES.has(step.type))
  return {
    origins,
    optionalPermissions: needsDownloads ? ['downloads'] : [],
  }
}
