/**
 * @bwa/interpreter — the pure workflow-interpreter core.
 *
 * The core knows nothing about `chrome.*`, the DOM or real time sources: the
 * extension supplies a `PageAdapter` (task 4.7) and drives the machine from
 * events (page messages, alarms). Everything is JSON-serialisable so the
 * host can persist it in `chrome.storage.local` (design.md decision 4).
 *
 * Modules:
 * - `runState` — the status model and the resumable `RunState` shape.
 * - `adapter` — the `PageAdapter` port (design decision 2).
 * - `fakeAdapter` — in-memory adapter + `FakeClock` for tests.
 * - `machine` — the state machine, the step-executor registry and the
 *   bundled executors (every v1 step type; `download` rides the
 *   `downloads` hooks, `save_page` the adapter's page capture, `compare`
 *   the adapter's `seenItems` store).
 * - `downloadChecks` — the download step's MIME/size assertion helpers.
 * - `locators` — the DOM-side locator library (task 3.4; used by the real
 *   adapter, never by the engine).
 * - `precheck` — pre-run refusals and the idempotency gate (task 3.8).
 * - `boundary` — the site boundary at run time (task 3.9).
 * - `transforms` — the four bundled transform functions.
 */
export * from './runState'
export * from './adapter'
export * from './fakeAdapter'
export * from './machine'
export * from './downloadChecks'
export * from './locators'
export * from './precheck'
export * from './boundary'
export * from './transforms'

/**
 * Scaffold-compat export kept for packages/interpreter/src/smoke.test.ts,
 * which asserts the workspace link resolves. Remove together with that test.
 */
export const placeholder = 'interpreter' as const
