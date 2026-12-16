import type { WorkflowDocument, WorkflowStep } from './schema'

/**
 * Where a run goes after a path (tasks 2.4 and 2.5 of
 * add-condition-paths-tabs-and-google-files, design decision 3). Everything is
 * computed from the document, so nothing about paths needs to be kept in the
 * run state and a resumed run needs no extra code. Pure.
 */

type BranchStep = Extract<WorkflowStep, { type: 'branch' }>

export interface PathBlocks {
  /** Index of the branch in `doc.steps`. */
  branchIndex: number
  /** Flat index of the first and the last step of each block; `undefined` for an empty block. */
  thenRange: [number, number]
  elseRange: [number, number] | undefined
  /** Flat index of the first step behind both blocks (may equal `doc.steps.length`). */
  exit: number
}

/** The blocks of a branch that has `paths`, or `undefined` when the lists do not match the document. */
export function pathBlocks(doc: WorkflowDocument, branchIndex: number): PathBlocks | undefined {
  const step = doc.steps[branchIndex]
  if (step?.type !== 'branch' || step.paths === undefined) return undefined
  const thenIds = step.paths.then
  const elseIds = step.paths.else ?? []
  const start = branchIndex + 1
  const matches = (ids: string[], from: number): boolean => ids.every((id, i) => doc.steps[from + i]?.id === id)
  if (!matches(thenIds, start) || !matches(elseIds, start + thenIds.length)) return undefined
  const thenEnd = start + thenIds.length - 1
  const elseStart = thenEnd + 1
  const elseEnd = elseStart + elseIds.length - 1
  return {
    branchIndex,
    thenRange: [start, thenEnd],
    elseRange: elseIds.length > 0 ? [elseStart, elseEnd] : undefined,
    exit: thenEnd + 1 + elseIds.length,
  }
}

/** Every branch of the document that has well-formed paths. */
export function allPathBlocks(doc: WorkflowDocument): PathBlocks[] {
  const found: PathBlocks[] = []
  doc.steps.forEach((step, index) => {
    if (step.type !== 'branch' || step.paths === undefined) return
    const blocks = pathBlocks(doc, index)
    if (blocks !== undefined) found.push(blocks)
  })
  return found
}

/**
 * Corrects the step after `fromIndex`. `nextIndex` is where the flat list would
 * go. Two cases leave the flat order: a branch whose condition was not met and
 * has no other path (it falls through into the first path), and the last step of
 * the first path (it would fall into the other one). Both go on behind both
 * blocks, which is the end of the loop body or workflow when nothing follows.
 */
export function stepAfterPath(doc: WorkflowDocument, fromIndex: number, nextIndex: number): number {
  for (const blocks of allPathBlocks(doc)) {
    if (fromIndex === blocks.branchIndex && nextIndex === blocks.thenRange[0]) return blocks.exit
    if (
      blocks.elseRange !== undefined &&
      fromIndex >= blocks.thenRange[0] &&
      fromIndex <= blocks.thenRange[1] &&
      nextIndex === blocks.elseRange[0]
    ) {
      return blocks.exit
    }
  }
  return nextIndex
}

export type { BranchStep }
