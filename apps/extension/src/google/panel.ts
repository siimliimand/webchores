import type { WorkflowDocument } from '@bwa/workflow-schema'
import { getStorageDriver } from '../lib/storage'
import { loadWorkflows } from '../lib/stores'
import type { IdentityDep } from './auth'
import { GOOGLE_SCOPE, chromeGoogleAuth } from './auth'
import { loadGoogleChoice, saveGoogleChoice, clearGoogleChoice, type GoogleChoice } from './choice'
import { revokeToken, type GoogleDeps } from './client'
import { addHeaderNames, createDoc, createSheet, describeSheet, readHeader } from './files'
import { dropPendingPicks, startPick } from './pick'
import { loadWaitingRows } from './waiting'

/**
 * What the panel does with Google (tasks 6.6 and 7.6 of add-condition-paths-tabs-and-google-files): connect only
 * when the user asks, say which workflows use it, disconnect, and choose or create the file of a step. Everything
 * is injected, so tests run it on the fake Google server.
 */

export interface GooglePanelDeps {
  identity: IdentityDep
  fetch: typeof fetch
  extensionId: string
  webOrigin: string
  openTab(url: string): Promise<void>
  now(): number
  /** Asks Chrome for the optional `identity` permission; must be the first call in the user's click. */
  requestIdentity?(): Promise<boolean>
  /** Clears the `google-send:` retry alarms. */
  clearSendAlarms?(): Promise<void>
}

const asGoogle = (deps: GooglePanelDeps, interactive: boolean): GoogleDeps => ({ fetch: deps.fetch, auth: chromeGoogleAuth(deps.identity, interactive) })

/** True when Chrome holds access for the extension; asks nothing of the person. */
const DISCONNECTED_KEY = 'googleDisconnected'

/** True from "Disconnect Google" until the user connects again: sending waits. */
export async function isDisconnected(): Promise<boolean> {
  return (await getStorageDriver().get<boolean>(DISCONNECTED_KEY)) === true
}

export async function isConnected(deps: GooglePanelDeps): Promise<boolean> {
  try {
    await chromeGoogleAuth(deps.identity, false).token()
    return true
  } catch {
    return false
  }
}

/**
 * Opens Google's own consent after the user's click. A closed or refused consent leaves everything as it was.
 * `permission` is the answer to the permission prompt when the caller already asked it in the live click: Chrome
 * refuses a second prompt once the click is over, even for a permission already granted.
 */
export async function connect(deps: GooglePanelDeps, permission?: Promise<boolean>): Promise<{ ok: true } | { ok: false; error: string }> {
  const refused = 'Google was not connected. Nothing was changed.'
  // The permission prompt first: it needs the live click.
  if ((await (permission ?? deps.requestIdentity?.() ?? Promise.resolve(true))) === false) return { ok: false, error: refused }
  try {
    await chromeGoogleAuth(deps.identity, true).token()
    await getStorageDriver().remove(DISCONNECTED_KEY)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: `${refused}${chromeReason(error)}` }
  }
}

/** Chrome's own words for a failed sign-in, unless the person only closed or refused it. */
function chromeReason(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  if (message === '' || /did not approve|not approve access|canceled|cancelled|Google access is not connected/i.test(message)) return ''
  return ` Chrome said: “${message.replace(/\.$/, '')}”.`
}

export interface GoogleStepInfo {
  stepId: string
  kind: 'google_sheet' | 'google_doc'
  saveAs: string
}

/** The steps of a document that add rows to a Google file. */
export function googleStepsOf(doc: WorkflowDocument): GoogleStepInfo[] {
  return doc.steps.flatMap((step) => (step.type === 'collect' && (step.to === 'google_sheet' || step.to === 'google_doc') ? [{ stepId: step.id, kind: step.to, saveAs: step.saveAs }] : []))
}

export interface GoogleUse {
  workflowId: string
  name: string
  steps: GoogleStepInfo[]
}

/** The workflows whose active version adds rows to a Google file. */
export async function workflowsUsingGoogle(): Promise<GoogleUse[]> {
  const store = await loadWorkflows()
  const uses: GoogleUse[] = []
  for (const record of Object.values(store)) {
    const version = record.activeVersion ?? Math.max(...Object.keys(record.versions).map(Number))
    const doc = record.versions[version]?.doc
    const steps = doc === undefined ? [] : googleStepsOf(doc)
    if (steps.length > 0) uses.push({ workflowId: record.id, name: record.name, steps })
  }
  return uses
}

/**
 * Withdraws the extension's access at Google and drops what the device keeps for it: Chrome's cached token and
 * the choices still waiting for the file page. The chosen files and the waiting rows stay.
 */
export async function disconnect(deps: GooglePanelDeps): Promise<{ revoked: boolean }> {
  let revoked = true
  // Recorded first: even when Google cannot be reached, nothing is sent after this.
  await getStorageDriver().set(DISCONNECTED_KEY, true)
  try {
    const token = await chromeGoogleAuth(deps.identity, false).token()
    revoked = await revokeToken(deps.fetch, token)
    await deps.identity.removeCachedAuthToken({ token })
  } catch {
    // No access to withdraw.
  }
  await dropPendingPicks()
  await deps.clearSendAlarms?.()
  return { revoked }
}

export interface StepDestination extends GoogleStepInfo {
  choice?: GoogleChoice
  waiting: number
}

/** Each Google step of a document with the file chosen for it on this device, and the rows waiting to be added. */
export async function destinationsOf(workflowId: string, doc: WorkflowDocument): Promise<StepDestination[]> {
  const out: StepDestination[] = []
  for (const step of googleStepsOf(doc)) {
    const choice = await loadGoogleChoice(workflowId, step.stepId)
    const waiting = await loadWaitingRows(workflowId, step.stepId)
    out.push({ ...step, ...(choice !== undefined ? { choice } : {}), waiting: waiting?.batches.reduce((sum, batch) => sum + batch.rows.length, 0) ?? 0 })
  }
  return out
}

/** Creates a new Sheet or Doc under the connected account and keeps it for the step. */
export async function createFor(deps: GooglePanelDeps, workflowId: string, step: GoogleStepInfo, name: string, header?: readonly string[]): Promise<{ ok: true; choice: GoogleChoice } | { ok: false; error: string }> {
  try {
    const google = asGoogle(deps, true)
    if (step.kind === 'google_sheet') {
      const { fileId } = await createSheet(google, name, header)
      const info = await describeSheet(google, fileId)
      const first = info.tabs[0]
      const choice: GoogleChoice = { kind: 'google_sheet', fileId, name, ...(first !== undefined ? { sheetId: first.sheetId, sheetTitle: first.title } : {}) }
      await saveGoogleChoice(workflowId, step.stepId, choice)
      return { ok: true, choice }
    }
    const { fileId } = await createDoc(google, name)
    const choice: GoogleChoice = { kind: 'google_doc', fileId, name }
    await saveGoogleChoice(workflowId, step.stepId, choice)
    return { ok: true, choice }
  } catch {
    return { ok: false, error: 'The file could not be created. Connect Google again and try once more.' }
  }
}

/** Opens the file page of our web app for the step; the answer comes back through the background. */
export async function pickFor(deps: GooglePanelDeps, workflowId: string, step: GoogleStepInfo): Promise<void> {
  const { url } = await startPick({ workflowId, stepId: step.stepId, kind: step.kind, now: deps.now(), webOrigin: deps.webOrigin, extensionId: deps.extensionId })
  await deps.openTab(url)
}

/** Uses another sheet of the chosen Sheet. */
export async function chooseSheet(workflowId: string, stepId: string, sheet: { sheetId: number; sheetTitle: string }): Promise<void> {
  const choice = await loadGoogleChoice(workflowId, stepId)
  if (choice === undefined || choice.kind !== 'google_sheet') return
  await saveGoogleChoice(workflowId, stepId, { ...choice, ...sheet })
}

export { clearGoogleChoice, GOOGLE_SCOPE }

/** A chosen Sheet as the card shows it: its sheets and the column names of the chosen one. These names stay on the device. */
export interface SheetColumns {
  tabs: Array<{ sheetId: number; title: string }>
  header: string[]
}

/** Reads the sheets and the first row of the chosen Sheet with the extension's own access (never interactive). */
export async function readColumns(deps: GooglePanelDeps, choice: GoogleChoice): Promise<{ ok: true; value: SheetColumns } | { ok: false; error: string }> {
  try {
    const google = asGoogle(deps, false)
    const info = await describeSheet(google, choice.fileId)
    const title = choice.sheetTitle ?? info.tabs[0]?.title
    const header = title === undefined ? [] : await readHeader(google, choice.fileId, title)
    return { ok: true, value: { tabs: info.tabs, header } }
  } catch {
    return { ok: false, error: 'The Sheet could not be read. Connect Google again, or choose it once more.' }
  }
}

/** "Add them at the end of row 1": the step's names the Sheet lacks go after its last name. */
export async function addNamesToSheet(deps: GooglePanelDeps, choice: GoogleChoice, names: readonly string[]): Promise<{ ok: true; header: string[] } | { ok: false; error: string }> {
  if (choice.sheetId === undefined || choice.sheetTitle === undefined) return { ok: false, error: 'Choose the sheet first.' }
  try {
    return { ok: true, header: await addHeaderNames(asGoogle(deps, false), choice.fileId, choice.sheetId, choice.sheetTitle, names) }
  } catch {
    return { ok: false, error: 'The names could not be added to the Sheet. Connect Google again, or add them there yourself.' }
  }
}

/** Keeps the user's matching of a step's names to the Sheet's in the choice, on this device only. An empty map removes it. */
export async function saveMatching(workflowId: string, stepId: string, matching: Record<string, string>): Promise<void> {
  const choice = await loadGoogleChoice(workflowId, stepId)
  if (choice === undefined || choice.kind !== 'google_sheet') return
  const next: GoogleChoice = { ...choice }
  if (Object.keys(matching).length === 0) delete next.columns
  else next.columns = matching
  await saveGoogleChoice(workflowId, stepId, next)
}
