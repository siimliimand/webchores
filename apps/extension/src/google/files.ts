import { callGoogle, ensureOk, DOCS_API, SHEETS_API, type GoogleDeps } from './client'
import { GoogleWriteError } from './errors'

/**
 * Creating a file, and looking at a picked one before taking it (task 6.4 of
 * add-condition-paths-tabs-and-google-files). The extension opens the file with
 * its OWN access first, so a wrong account or file type shows up here, not in a run.
 */
export interface SheetInfo {
  fileId: string
  name: string
  tabs: Array<{ sheetId: number; title: string }>
}

/** Creates a new Sheet with the given name; the app may use it because it created it. */
export async function createSheet(deps: GoogleDeps, name: string): Promise<{ fileId: string }> {
  const answer = await callGoogle<{ spreadsheetId?: string }>(deps, 'POST', SHEETS_API, { properties: { title: name } })
  ensureOk(answer, 'creating the Sheet')
  if (answer.body?.spreadsheetId === undefined) throw new GoogleWriteError('retry-later', 'Google created no Sheet.')
  return { fileId: answer.body.spreadsheetId }
}

export async function createDoc(deps: GoogleDeps, name: string): Promise<{ fileId: string }> {
  const answer = await callGoogle<{ documentId?: string }>(deps, 'POST', DOCS_API, { title: name })
  ensureOk(answer, 'creating the Doc')
  if (answer.body?.documentId === undefined) throw new GoogleWriteError('retry-later', 'Google created no Doc.')
  return { fileId: answer.body.documentId }
}

/** The name and sheets (tabs) of a Sheet the extension can open; a 404/403 means it cannot use that file. */
export async function describeSheet(deps: GoogleDeps, fileId: string): Promise<SheetInfo> {
  const answer = await callGoogle<{ properties?: { title?: string }; sheets?: Array<{ properties?: { sheetId?: number; title?: string } }> }>(
    deps,
    'GET',
    `${SHEETS_API}/${fileId}?fields=properties.title,sheets.properties`,
  )
  ensureOk(answer, 'opening the Sheet')
  return {
    fileId,
    name: answer.body?.properties?.title ?? '',
    tabs: (answer.body?.sheets ?? []).flatMap((sheet) =>
      sheet.properties?.sheetId !== undefined && sheet.properties.title !== undefined ? [{ sheetId: sheet.properties.sheetId, title: sheet.properties.title }] : [],
    ),
  }
}

/** The first row of a sheet: the column names the panel offers. */
export async function readHeader(deps: GoogleDeps, fileId: string, sheetTitle: string): Promise<string[]> {
  const range = encodeURIComponent(`'${sheetTitle.replace(/'/g, "''")}'!1:1`)
  const answer = await callGoogle<{ values?: string[][] }>(deps, 'GET', `${SHEETS_API}/${fileId}/values/${range}`)
  ensureOk(answer, 'reading the first row')
  return (answer.body?.values?.[0] ?? []).map(String)
}

/** Opens a Doc to prove the extension can use it; returns nothing from it. */
export async function checkDoc(deps: GoogleDeps, fileId: string): Promise<void> {
  const answer = await callGoogle(deps, 'GET', `${DOCS_API}/${fileId}?fields=documentId`)
  ensureOk(answer, 'opening the Doc')
}
