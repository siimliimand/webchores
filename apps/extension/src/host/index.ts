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
export type { Host, HostDeps, MaybeStartReason, OnDemandResult, AlarmsDep, PermissionsDep, WindowsDep, TabsDep } from './types'
export { createNullAdapter } from './nullAdapter'
export { createWindowManager, type AutomationWindowManager, type RegisteredTab, type PersistedWindow } from './windowManager'
export { stepAlarmName, parseStepAlarmName, armStepDeadline, clearStepDeadline, WATCHDOG_MARGIN_MS } from './watchdog'
export { buildStatusSnapshot, lastRunPerWorkflow } from './status'
export { makeQueueEntry, queuedRunState, resolveIdempotencyKey, originToDomain, describeMissingPermission } from './queue'
export { newRunId, dueRef, newOutboxId } from './ids'
export { recoverRunsFlow } from './resume'
export { engageKillSwitchFlow, releaseKillSwitchFlow } from './killSwitch'
export { rebuildSchedules } from './schedules'
