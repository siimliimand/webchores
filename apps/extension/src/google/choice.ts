import { getStorageDriver } from '../lib/storage'

/**
 * The Google file the user chose for one collecting step of one workflow (task
 * 6.5 of add-condition-paths-tabs-and-google-files, design decision 12). It is
 * kept on THIS device only, under workflow and step id: a document can ask for a
 * Google destination but never say which file, so a pushed or repaired version
 * is harmless. Never in a backup, an export, a run result or a log.
 */
export interface GoogleChoice {
  kind: 'google_sheet' | 'google_doc'
  fileId: string
  /** The file's name, for the panel. */
  name: string
  /** A Sheet's chosen sheet. */
  sheetId?: number
  sheetTitle?: string
  /**
   * The user's matching of the step's column names to the Sheet's. Only on the device: the document keeps its own
   * names, so the Sheet's names never leave it. Without a map (an older choice) the names are used as they are.
   */
  columns?: Record<string, string>
}

export const GOOGLE_FILE_KEY_PREFIX = 'googleFile:'

export function googleFileKey(workflowId: string, stepId: string): string {
  return `${GOOGLE_FILE_KEY_PREFIX}${workflowId}:${stepId}`
}

export async function loadGoogleChoice(workflowId: string, stepId: string): Promise<GoogleChoice | undefined> {
  return getStorageDriver().get<GoogleChoice>(googleFileKey(workflowId, stepId))
}

export async function saveGoogleChoice(workflowId: string, stepId: string, choice: GoogleChoice): Promise<void> {
  await getStorageDriver().set(googleFileKey(workflowId, stepId), choice)
}

export async function clearGoogleChoice(workflowId: string, stepId: string): Promise<void> {
  await getStorageDriver().remove(googleFileKey(workflowId, stepId))
}

/**
 * The slot of a session's choice (simplify-saving-data, design decision 1). While a workflow is built its steps are
 * renumbered and the draft gets its ids at the end, so the choice waits under a name that never changes. A
 * workflow has at most one saving step, so one slot is enough.
 */
export const DRAFT_CHOICE_STEP = 'draft'

export async function loadDraftChoice(workflowId: string): Promise<GoogleChoice | undefined> {
  return loadGoogleChoice(workflowId, DRAFT_CHOICE_STEP)
}

export async function saveDraftChoice(workflowId: string, choice: GoogleChoice): Promise<void> {
  await saveGoogleChoice(workflowId, DRAFT_CHOICE_STEP, choice)
}

export async function clearDraftChoice(workflowId: string): Promise<void> {
  await clearGoogleChoice(workflowId, DRAFT_CHOICE_STEP)
}

/**
 * When the draft is stored: the slot's choice goes to the id of the draft's saving step, and the slot is emptied.
 * Nothing happens without a slot. A slot of another kind than the step's (a Sheet for a Doc step) is dropped.
 */
export async function moveDraftChoice(workflowId: string, doc: { steps: ReadonlyArray<{ id: string; type: string; to?: string }> }): Promise<void> {
  const choice = await loadDraftChoice(workflowId)
  if (choice === undefined) return
  const step = doc.steps.find((candidate) => candidate.type === 'collect' && (candidate.to === 'google_sheet' || candidate.to === 'google_doc'))
  if (step !== undefined && step.to === choice.kind) await saveGoogleChoice(workflowId, step.id, choice)
  await clearDraftChoice(workflowId)
}
