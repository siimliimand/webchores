/**
 * @bwa/drafting — the drafting core (add-own-ai-drafting, design.md decision 1).
 *
 * One pure package: prompt builder, generated schema guide, answer parser,
 * turn state and attempt budget. A provider only moves text; the core never
 * sees raw values (the caller masks), never touches the network and never
 * stores anything — an invalid draft is never a version.
 */
export { ANSWER_FORMAT_CONTRACT } from './answerFormat'
export { SCHEMA_GUIDE } from './schema-guide.generated'
export { buildSchemaGuide, CODE_MEANINGS } from './guide'
export {
  buildDraftingRequest,
  type DraftingRequestInput,
  type MarkedInput,
  type StandingAnswers,
} from './prompt'
export { MAX_QUESTIONS, parseDraftingAnswer, type ParsedDraftingAnswer } from './parse'
export {
  startSession,
  processAnswer,
  buildSelfTestFeedback,
  createAttemptBudget,
  DAY_MS,
  formatIssue,
  type AttemptBudget,
  type AttemptBudgetOptions,
  type DraftingTurn,
  type ProcessAnswerResult,
  type SelfTestFailureReport,
} from './turn'
export {
  MAX_REPAIR_SNAPSHOT_BYTES,
  buildRepairTurns,
  checkRepairAnswer,
  canSelfApply,
  type CanSelfApplyParams,
  type RepairAnswerCheck,
  type RepairLivePage,
  type RepairRequestInput,
} from './repair'
export { ScriptedDraftingProvider, type DraftingProvider, type ScriptedAnswer } from './provider'
export { TESTED_ANTHROPIC_MODELS, TESTED_GOOGLE_MODELS, isTestedModel, type DraftingProviderId } from './models'
