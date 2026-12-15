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
  /**
   * Match patterns, a per-scheme pair per approved domain
   * (`http://*.domain/*` + `https://*.domain/*`; `*.` covers the bare
   * domain and every subdomain). Declaration order is kept: `origins[0]`
   * names the first declared domain — the primary-site rule (view-model.ts).
   */
  origins: string[]
  /** Optional permissions to request alongside site access. */
  optionalPermissions: string[]
}

/** Steps that produce or save a file, so the `downloads` permission is needed. */
const FILE_STEP_TYPES = new Set(['download', 'save_page', 'collect'])

export function computeApprovalRequest(doc: WorkflowDocument): ApprovalRequest {
  // Per-scheme pairs, not `*://` (soak finding, CfT 158.0.8127.107): Chrome
  // rejects a request pattern unless ONE declared optional pattern contains
  // it — optional_host_permissions declares http and https separately.
  const origins = [
    ...new Set(doc.permissions.domains.flatMap((domain) => [`http://*.${domain}/*`, `https://*.${domain}/*`])),
  ]
  const needsDownloads = doc.steps.some((step) => FILE_STEP_TYPES.has(step.type))
  return {
    origins,
    optionalPermissions: needsDownloads ? ['downloads'] : [],
  }
}
