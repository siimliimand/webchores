/**
 * Runner-host seams the service worker entrypoint wires (tasks 4.5–4.11).
 *
 * The entrypoint constructs the Host over chrome-backed dependency fakes —
 * the adapter swap point is the single `createNullAdapter()` call there —
 * and wires message/alarm/tab listeners onto it. Unit tests build the same
 * Host over FakePageAdapter + MemoryDriver + hand-rolled fakes; everything
 * in here is free of direct `chrome.*` access.
 */

export { createHost } from './runner'
export type { Host, HostDeps, MaybeStartReason, OnDemandResult, RepairRestartResult, AlarmsDep, PermissionsDep, WindowsDep, TabsDep } from './types'
export { createNullAdapter } from './nullAdapter'
export { createWindowManager, type AutomationWindowManager, type RegisteredTab, type PersistedWindow } from './windowManager'
export { stepAlarmName, parseStepAlarmName, pauseAlarmName, parsePauseAlarmName, armStepDeadline, clearStepDeadline, WATCHDOG_MARGIN_MS } from './watchdog'
export { buildStatusSnapshot, lastRunPerWorkflow } from './status'
export { makeQueueEntry, queuedRunState, resolveIdempotencyKey, originToDomain, describeMissingPermission } from './queue'
export { newRunId, dueRef, newOutboxId } from './ids'
export { recoverRunsFlow } from './resume'
export { runWorkerRecovery, type WorkerRecoveryDeps, type WorkerRecoveryResult } from './recovery'
export { engageKillSwitchFlow, releaseKillSwitchFlow } from './killSwitch'
export {
  createScheduler,
  pauseWorkflowScheduleNow,
  pauseForRepairExhausted,
  rearmScheduleAlarmFromStores,
  workflowAlarmName,
  parseWorkflowAlarmName,
  ALARM_EARLY_SKEW_MS,
  type Scheduler,
  type SchedulerDeps,
  type SchedulerHostSlice,
} from './scheduler'
export {
  createSignInManager,
  siteKeyFor,
  signInExpireAlarmName,
  parseSignInExpireAlarmName,
  earlyCheckAlarmName,
  parseEarlyCheckAlarmName,
  armSignInExpiry,
  clearSignInExpiry,
  scheduleGroupedEmailSoon,
  GROUPED_EMAIL_ALARM,
  EARLY_CHECK_EMAIL_DEBOUNCE_MS,
  type SignInManager,
  type SignInManagerDeps,
} from './signIn'
export { EARLY_CHECK_HOUR_LOCAL, earlyCheckInstantFor, localDateKeyInTz, wallClockInTzToInstant } from './localTime'
export { createKeepAwake, type PowerDep, type KeepAwake } from './keepAwake'
export { isSiteAtCap, primarySiteOf, SITE_RUNS_PER_HOUR, SITE_CAP_WINDOW_MS } from './siteCap'
export { buildRunResultEntry, recordRunOutcome, runStartedAt, type RecordOutcomeOptions } from './reporting'
export {
  startReplayRun,
  buildReplayDoc,
  refuseNonReadOnly,
  replayRefusalMessage,
  placeholderNamesInSteps,
  loadReplayDoc,
  type ReplayStartResult,
  type ReplayDeps,
  type RecordingReader,
  type MappingEntries,
  type MappingValue,
  type ReadOnlyRefusal,
  type BuildReplayDocResult,
} from './replay'
export {
  startSelfTestRun,
  recordedBaselineFrom,
  recordedInputValues,
  recordedStepLabel,
  collectSelfTestObservations,
  evaluateSelfTest,
  recordSelfTestOutcome,
  type SelfTestDeps,
  type SelfTestStartResult,
  type SelfTestStepBaseline,
  type SelfTestObservation,
  type SelfTestObservations,
  type SelfTestEvaluation,
} from './selfTest'
export {
  firstExtractedValues,
  recordTrialOutcome,
  setTrialConfirmation,
  TRIAL_EXTRACTED_LIMIT,
} from './trialRuns'
export {
  createDelivery,
  OUTBOX_FLUSH_ALARM,
  OUTBOX_FLUSH_DEBOUNCE_ALARM,
  OUTBOX_FLUSH_INTERVAL_MS,
  OUTBOX_FLUSH_DEBOUNCE_MS,
  OUTBOX_FLUSH_BATCH_SIZE,
  type Delivery,
  type DeliveryDeps,
  type FlushOutcome,
} from './delivery'
export {
  createScheduleSync,
  buildSchedulesPayload,
  SCHEDULES_SYNC_ALARM,
  SCHEDULES_SYNC_SOON_ALARM,
  SCHEDULES_SYNC_INTERVAL_MS,
  SCHEDULES_SYNC_DEBOUNCE_MS,
  type ScheduleSync,
  type ScheduleSyncDeps,
  type ScheduleSyncOutcome,
} from './schedule-sync'
export {
  createBackupSync,
  buildBackupPayload,
  BACKUP_SYNC_ALARM,
  BACKUP_SYNC_SOON_ALARM,
  BACKUP_SYNC_INTERVAL_MS,
  BACKUP_SYNC_DEBOUNCE_MS,
  type BackupSync,
  type BackupSyncDeps,
  type BackupSyncOutcome,
} from './backup-sync'
export {
  createHeartbeat,
  buildHeartbeatNextDue,
  HEARTBEAT_ALARM,
  HEARTBEAT_INTERVAL_MINUTES,
  type Heartbeat,
  type HeartbeatDeps,
  type HeartbeatOutcome,
} from './heartbeat'
