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
// Guided builder (add-guided-builder tasks 1.2-1.3): additive exports.
export {
  EDIT_ANSWER_CONTRACT,
  GUIDED_ANSWER_CONTRACT,
  OUTLINE_ID_PATTERN,
  buildUnknownIdTurn,
  parseEditAnswer,
  parseGuidedAnswer,
  GUIDED_STEP_KINDS,
  type EditAnswer,
  type GuidedAction,
  type GuidedAnswer,
  type GuidedCondition,
  type GuidedExpect,
  type GuidedNextPages,
  type GuidedRow,
  type GuidedRowColumn,
  type GuidedOutlineRequest,
  type ParsedEditAnswer,
  type ParsedGuidedAnswer,
} from './guided'
export {
  buildConditionResultTurn,
  buildEditSessionStart,
  buildGuidedSessionStart,
  buildNextPagesResultTurn,
  buildProposalRefusedTurn,
  buildRowResultTurn,
  buildNextInstructionTurn,
  buildOutlineTurn,
  buildQuestionAnswersTurn,
  buildScreenshotOutcomeTurn,
  buildStepResultTurn,
  buildWentBackTurn,
  type EditSessionStartInput,
  type GuidedSessionStartInput,
  type NextInstructionInput,
  type PickedGroupChoice,
  type OutlineEntry,
  type PageOutline,
  type QuestionAnswer,
  type ScreenshotOutcome,
  type StepResultInput,
} from './guidedPrompt'
// AI-led building (add-ai-led-building tasks 1.3, 1.4): next to the user-led contract.
export {
  LED_ANSWER_CONTRACT,
  LED_FILE_KINDS,
  parseLedAnswer,
  type LedAnswer,
  type LedFileKind,
  type LedLook,
  type LedOnlyWhen,
  type LedSave,
  type ParsedLedAnswer,
} from './led'
export {
  buildLedTurn,
  LED_NO_GOOGLE,
  type LedConfirmedStep,
  type LedCorrection,
  type LedOutline,
  type LedOutlineEntry,
  type LedRefusedStep,
  type LedTurnInput,
} from './ledPrompt'
