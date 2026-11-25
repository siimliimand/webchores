# @bwa/interpreter

The pure workflow-interpreter core: a deterministic, resumable, event-driven
state machine that knows nothing about `chrome.*`, the DOM or real time
sources. The extension supplies a `PageAdapter` (task 4.7) and drives the
machine from events (page messages, alarms); every state is plain JSON so the
host can persist it in `chrome.storage.local` (design.md decisions 2 and 4).

## Modules

| Module | Responsibility |
| --- | --- |
| `runState` | Status vocabulary, `TRANSITIONS` + `canTransition`, the resumable `RunState` shape (task 3.1/3.3) |
| `adapter` | The `PageAdapter` port: open page, dispatch plain events, read, observer waits, captcha probe, download hooks (task 3.1) |
| `fakeAdapter` | In-memory adapter (`FakePageScript`s keyed by URL prefix) and `FakeClock` for engine tests |
| `machine` | `startRun` / `advance`, the step-executor registry, and the F1 executors `navigate` + `transform` (task 3.2) |
| `precheck` | Pre-run refusals (unsupported types, write steps, write permissions, missing inputs) and the idempotency gate; `SUPPORTED_STEP_TYPES_V1` (task 3.8) |
| `boundary` | Site boundary on resolved URLs and on the landed tab: `checkUrlAllowed`, `assertWithinSites` (task 3.9) |
| `transforms` | The four bundled transform functions: `format_date`, `parse_number`, `regex`, `table_lookup` |

## Driving the machine

One step is executed per entry-point call, to completion; the host saves the
returned state after every call:

```ts
let state = await startRun(doc, resolvedInputs, queuedState, {
  adapter, now: clock.now, succeededKeys, idempotencyKey,
})
state = await advance(state, doc, adapter, { type: 'step-completed' }, { now: clock.now })
// waiting runs (captcha, sign-in, ask_human) resume by re-running their step:
state = await advance(state, doc, adapter, { type: 'resume' }, { now: clock.now })
// interruptions: { type: 'interrupted', reason: 'worker-restart' | 'tab-gone' | 'chrome-restart' }
// watchdog: { type: 'deadline', stepId }, kill switch: { type: 'stop-request' }
```

## Extending the executors (tasks 3.5–3.7)

```ts
registerExecutor('click', clickExecutor) // StepExecutor = (ctx: StepContext) => Promise<StepOutcome>
```

`StepOutcome` is `passed` (with `setVars`), `pause` (captcha / sign-in /
question) or `failed` (named code + message). Diagnostics for the step log go
through `ctx.logger` (`check`, `warn`, `note`, `matchedLocator`) so failed
checks are reported even when the step fails. Prechecks gate on
`implementedStepTypes()`, so registering an executor automatically stops
refusing workflows that use the type. Acting-step executors reach the run's
current page via `ctx.session` (the machine fills it from
`adapter.currentSession()`); `navigate` opens its own page.

## Host responsibilities (NOT the engine's)

- **Persistence** — save the returned state after every event
  (`chrome.storage.local`), reload it on the next event.
- **Watchdogs** — arm a `chrome.alarms` deadline per step (step time limit
  plus margin) and deliver `{ type: 'deadline', stepId }` when it fires
  (design.md decision 6). The engine sets no timers.
- **Queue** — one active run per device; waiting runs (`sign-in-requested`,
  `ask-human`) do NOT count as active (delta requirement).
- **Tab liveness** — after a `worker-restart`, check the tab and deliver
  `resume` (alive) or `interrupted: tab-gone` (gone). Restart budget: at most
  two restarts; the third interruption ends the run.
- **Permissions** — verified before `startRun` (decision 8); the engine
  assumes host access is granted.
- **Time/DST** — occurrence identity and cron/timezone math live in
  `@bwa/workflow-schema` (task 2.4); the engine only formats calendar dates.
- **Notification/outbox** — terminal and waiting states are reported by the
  host (task 8.2); the engine only records `failure` / `waiting` on the state.
