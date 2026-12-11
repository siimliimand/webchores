## ADDED Requirements

### Requirement: The soak gate numbers come from one command

One command MUST report, for a chosen window, every expected run with its final state, the silent failures among them, and a pass line that holds only when there are none. A silent failure MUST be an expected run that is not terminal, not waiting inside its late window, and not awaiting its device.

#### Scenario: One unsettled run

- **WHEN** one expected run's late window ended two days ago and it has no result, no waiting state and no awaiting-device state
- **THEN** the report lists it by workflow and due time and the pass line says failed

#### Scenario: Device switched off

- **WHEN** an expected run is awaiting its device because the device made no contact after the due time
- **THEN** the run is not counted as a silent failure

### Requirement: Session lifetime is measured per site

The report MUST give, per site, the number of sign-in requests and the median and longest signed-in span, where a span runs from the end of one sign-in wait to the start of the next on the same site. Spans with no later request MUST be shown as open, and a wait that expired MUST NOT start a span.

#### Scenario: Two requests a week apart

- **WHEN** a sign-in wait on a site ends on day 1 and the next sign-in wait on that site starts on day 8
- **THEN** the site's table row shows one closed span of 7 days

#### Scenario: Too few spans

- **WHEN** a site has two closed spans
- **THEN** the median is printed as too few and the longest is still shown

### Requirement: Download methods and contact rates are reported

The report MUST give, per site, how many downloads used each capture method, and per device, the contacts received per day and the offline-period emails sent in the window.

#### Scenario: Mixed methods

- **WHEN** a site's downloads used fetch four times and watch once
- **THEN** the site's row shows fetch 4 and watch 1

### Requirement: A report never covers data that retention removed

The command MUST refuse a window that starts before the oldest retained run data and MUST name the retention limit in its error.

#### Scenario: Window too old

- **WHEN** the operator asks for a window starting 40 days ago with 30-day retention
- **THEN** the command exits with an error naming the 30-day limit and prints no numbers
