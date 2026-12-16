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
