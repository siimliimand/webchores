# Workflow Interpreter Specification

## Purpose

Define how the extension executes a workflow: a deterministic, resumable, event-driven state machine that acts only in windows the extension opened, checks every step's expected result, honours each step's failure policy, and uses no AI at run time.

## Requirements

### Requirement: Runs are resumable state machines

A run MUST be represented as saved state plus the next step. The extension MUST save the state after every step and start each step from an event (a message from the page or an alarm), never from a busy timer loop. If the service worker stops while the run's tab stays open, the run MUST continue from the saved step. If Chrome restarted or the tab is gone, the run MUST restart from the first step, which is safe because version 1 runs are read-only, or stop with a report.

#### Scenario: Service worker dies mid-run

- **WHEN** Chrome stops the service worker while a run is between steps and the run's tab stays open
- **THEN** the run's saved state is reloaded on the next event and the run continues from the saved step

#### Scenario: Chrome restarts mid-run

- **WHEN** Chrome restarts and finds an interrupted run
- **THEN** the run restarts from the first step or stops with a report

### Requirement: The interpreter acts only in its own windows

Runs MUST open their tabs in a separate automation window in the user's normal Chrome profile. The interpreter MUST NOT act in tabs it did not open. The automation window MUST NOT be brought to the front, except as the window-state fallback for a page that draws content only when visible, which the run log MUST record.

#### Scenario: User tabs untouched

- **WHEN** a run executes while the user works in other tabs
- **THEN** the interpreter clicks and reads only inside tabs it opened itself

#### Scenario: Window-state fallback is recorded

- **WHEN** a step needs a page that renders only when visible
- **THEN** the interpreter may bring the automation window forward for that step and the run log records that it did

### Requirement: One run at a time per device

The extension MUST execute at most one run at a time per device. Additional triggered runs MUST queue in arrival order.

#### Scenario: Second run queues

- **WHEN** a second workflow becomes due while a run is active
- **THEN** it waits in the queue and starts after the current run ends

### Requirement: Locators resolve in ranked order with warnings

The interpreter MUST try a target's locators in their declared order and MUST log which locator matched. When a fallback locator matches instead of the primary one, the run log MUST record a warning before the workflow can fail.

#### Scenario: Primary locator drifts

- **WHEN** the primary locator matches nothing and a fallback locator matches
- **THEN** the step succeeds and the run log records a warning naming the locator that was used

#### Scenario: All locators fail

- **WHEN** no locator of a target matches
- **THEN** the run stops at that step and reports the failure for repair instead of guessing

### Requirement: Every step's expected result is checked

Each step that opens, reads or acts on a page MUST declare an expected result, and the interpreter MUST verify it after acting. A mismatch MUST stop the run at that step with a report naming the failed check. Steps that only compute or deliver (`transform`, `branch`, `loop`, `output`) MUST stop the run the same way when they fail. Retries MUST be attempted only on read-only steps and only within the workflow's retry policy.

#### Scenario: Page step without an expected result is rejected

- **WHEN** a workflow contains a page step that declares no expected result
- **THEN** validation fails and names the step

#### Scenario: Unexpected result stops the run

- **WHEN** a step completes but its expected result does not hold within its time limit
- **THEN** the run stops at that step and reports which check failed

#### Scenario: Retry on a read-only step

- **WHEN** a read-only step fails and the workflow's policy allows a retry
- **THEN** the interpreter retries the step once and then reports the failure

### Requirement: No AI at run time

Execution MUST NOT call any AI model or remote decision service. Every decision during a run MUST come from the workflow document, its inputs and the page itself.

#### Scenario: Runs work without the AI vendor

- **WHEN** the AI vendor is unreachable
- **THEN** normal runs still start, execute and report

### Requirement: Plain page events only in version 1

The interpreter MUST act through ordinary DOM events and MUST NOT use `chrome.debugger` or any other trusted-input channel. A site that ignores plain events MUST surface as a failed expected-result check on the affected step, never as a step that silently continues.

#### Scenario: Trusted-input site fails visibly

- **WHEN** a control reacts only to trusted input, so a step's expected result never holds
- **THEN** the run stops at that step and reports the failed check

#### Scenario: No debugger in the build

- **WHEN** the packaged extension's manifest and code are inspected
- **THEN** neither the `debugger` permission nor a `chrome.debugger` call is present

### Requirement: Waiting happens in the page with a time limit

A `wait_for` step MUST wait in the page using observers with a declared time limit, not by polling from the service worker. A wait that exceeds its limit MUST fail the step and follow the step's failure policy.

#### Scenario: Element never appears

- **WHEN** a `wait_for` step's condition does not hold within its time limit
- **THEN** the step fails and the run follows the step's `onFail` policy

### Requirement: Captchas pause the run

When the interpreter detects a captcha, the run MUST pause and ask the user to solve it by hand. The extension MUST NOT attempt to solve captchas.

#### Scenario: Captcha found

- **WHEN** a page during a run presents a captcha
- **THEN** the run pauses and the user is asked to solve it before the run continues

### Requirement: Step failure policies are honoured

Each step MAY declare an `onFail` policy of `request_sign_in`, `ask_human` or `stop`, and the interpreter MUST follow it. `request_sign_in` MUST hand the run over to the sign-in flow instead of failing it; `ask_human` MUST pause the run and ask the user in the side panel.

#### Scenario: Sign-in page becomes a request

- **WHEN** a navigate step lands on a sign-in page with `onFail: request_sign_in`
- **THEN** the run pauses into the sign-in flow instead of failing

#### Scenario: Ask the user instead of guessing

- **WHEN** an acting step has `onFail: ask_human` and fails
- **THEN** the run pauses and asks the user in the side panel

### Requirement: An ambiguous locator fails the step

A target that must identify one element (acting steps, single-value `extract` and `assert`) MUST resolve to exactly one visible element. A locator that matches more than one MUST end the step with a report naming the locator and the number of matches, and the interpreter MUST NOT fall through to later locators.

#### Scenario: Download link in every row

- **WHEN** a `download` step's only locator is `role=link[name=Download PDF]` and the page shows that link in three table rows
- **THEN** the step fails with an ambiguity report naming the locator and three matches, and no file is saved

#### Scenario: No fall-through to structural locators

- **WHEN** the first locator matches two elements and a later CSS-path locator matches one
- **THEN** the step fails with an ambiguity report instead of using the CSS-path locator

### Requirement: Scoped targets resolve inside one container

When a target declares `within`, the interpreter MUST first find exactly one visible container with the given role whose text contains the interpolated text, then resolve the target's locators only inside it. No container or several containers MUST fail the step with a report.

#### Scenario: Row of the requested month

- **WHEN** a step scoped to the row containing "October 2026" runs on a table with a "Download PDF" link in every row
- **THEN** the link in the October 2026 row is used

#### Scenario: Month not listed

- **WHEN** no row contains the interpolated month label
- **THEN** the step fails with a not-found report naming the scope

### Requirement: The item step follows the standing answers

When the step named by `cases.item`, or its container scope, finds nothing, the interpreter MUST apply `nothingFound`; when it finds several elements, it MUST apply `several`. `succeed_empty` MUST end the run `succeeded` with a nothing-found note, no file and no idempotency record. Other steps MUST keep their failure behaviour.

#### Scenario: Month not listed yet

- **WHEN** the item step's row scope finds no row for the requested month and `nothingFound` is `succeed_empty`
- **THEN** the run succeeds with "Nothing to fetch this time", saves no file, and a later run for that month can still fetch it

#### Scenario: Several matches, ask

- **WHEN** the item step matches three links and `several` is `ask`
- **THEN** the run pauses as `ask-human` with a question naming three matches

#### Scenario: Other step unaffected

- **WHEN** a step that is not the item step finds nothing and `nothingFound` is `succeed_empty`
- **THEN** the step fails as before

### Requirement: Page-changed failures are classified

The interpreter MUST mark a failed step as page-changed, with kind not-found, ambiguous or list-missing, when its target is not found, its target is ambiguous, or a Watch list is missing. It MUST NOT call any AI or change the document while doing so.

#### Scenario: Ambiguous target

- **WHEN** a download locator matches three links
- **THEN** the step result is page-changed with kind ambiguous, and nothing is downloaded

#### Scenario: Assertion fails

- **WHEN** a step's target is found but its expected text never appears
- **THEN** the step result is an ordinary failure, not page-changed

### Requirement: The workflow failure policy is applied

After a step's `onFail` and the workflow's retries are exhausted, the run MUST end as `failed-and-notified`. With `onFailure.then: pause_and_notify` the workflow's schedule MUST also be paused until the user resumes it; with `stop` or no value the schedule MUST continue.

#### Scenario: Pause after failure

- **WHEN** a run of a workflow with `then: pause_and_notify` fails
- **THEN** the run ends as `failed-and-notified` and no further occurrence runs until the user resumes the schedule
