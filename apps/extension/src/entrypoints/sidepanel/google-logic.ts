/**
 * The words of the Google parts of the panel (tasks 6.6 and 7.6 of add-condition-paths-tabs-and-google-files).
 * Pure: strings in, strings out.
 */

import type { GoogleChoice } from '../../google/choice'
import type { GoogleStepInfo, GoogleUse } from '../../google/panel'

export const CONNECT_EXPLAINER =
  'WebChores can add rows to a Google Sheet or Doc. It asks Google only for the files it creates and the ones you choose, and never for the rest of your Drive. Google asks you next.'

/** When rows are added: the card of the saving step and the approval say this. */
export const WHEN_ROWS_ARE_ADDED =
  'A Google Sheet is filled while the run goes on: each value goes into the row of its item soon after it is read, also when the run fails or is stopped later. A cell that already holds something is kept, unless you allowed that column to be replaced. A Google Doc gets its lines after a run has succeeded. Nothing is written while you build the workflow or in a test. If Google cannot be reached, the values wait on this computer and are sent later.'

export const APPROVAL_GOOGLE_LINE = 'Adds rows to the Google file named below, after you approve. The file was chosen while the workflow was made, and it is kept on this computer only. This is the only thing it changes outside the websites it reads.'

export function kindName(kind: GoogleStepInfo['kind']): string {
  return kind === 'google_sheet' ? 'Google Sheet' : 'Google Doc'
}

export function choiceLine(step: GoogleStepInfo, choice: GoogleChoice | undefined, waiting: number): string {
  if (choice === undefined) return `No ${kindName(step.kind)} is chosen yet. Rows wait on this computer until you choose one.`
  const sheet = choice.sheetTitle !== undefined ? `, sheet “${choice.sheetTitle}”` : ''
  const wait = waiting > 0 ? ` ${waiting} row${waiting === 1 ? '' : 's'} wait${waiting === 1 ? 's' : ''} to be added.` : ''
  return `Rows go to “${choice.name}”${sheet}.${wait}`
}

export function disconnectLine(uses: readonly GoogleUse[]): string {
  const names = uses.map((use) => `“${use.name}”`).join(', ')
  return `${uses.length === 1 ? 'This workflow adds' : 'These workflows add'} rows to a Google file: ${names}. After you disconnect, ${uses.length === 1 ? 'its' : 'their'} next rows wait on this computer. Your files and the waiting rows stay.`
}

/** The steps of a document that have no file chosen on this device. */
export function unchosenSteps(steps: ReadonlyArray<{ choice?: GoogleChoice }>): number {
  return steps.filter((step) => step.choice === undefined).length
}
