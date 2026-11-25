## ADDED Requirements

### Requirement: The run queue survives restarts

Queued runs MUST be persisted on the device and MUST still be queued after Chrome restarts or the extension is updated. A queued run MUST NOT disappear because the service worker stopped.

#### Scenario: Queued run survives Chrome restart

- **WHEN** a run is queued and Chrome is closed and reopened before it starts
- **THEN** the run is still queued and starts when the device is free

#### Scenario: Queued run survives extension update

- **WHEN** the extension is updated while runs are queued
- **THEN** the queued runs are preserved by the update

### Requirement: The interpreter core is testable against fixture pages

The step engine MUST separate its pure logic from browser access behind an injectable page adapter, so that locator resolution, expected-result checks and failure policies can be tested in unit tests against recorded fixture pages without launching Chrome.

#### Scenario: Fixture test without a browser

- **WHEN** the interpreter test suite runs against a fixture page
- **THEN** locator fallback, expected-result failure and `onFail` behaviour are exercised and asserted without opening Chrome
