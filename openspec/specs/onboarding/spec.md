# Onboarding Specification

## Purpose

Make the facts that cost pilot support time self-service: a new user learns what the product does and does not do, when it runs, which Chrome profile fits, and how to allow the first site — each at the moment it matters, without a call. The guide is local and static: nothing on it is fetched and nothing on it is sent anywhere.

## Requirements

### Requirement: A first-run guide explains the product's limits

On first opening the side panel after install, the extension MUST show a skippable guide covering what version 1 does and does not do, that runs happen only while the computer and Chrome are on and catch up later, which Chrome profile to use, and allowing the first site. The guide MUST be reopenable and MUST send nothing off the device.

#### Scenario: Fresh install

- **WHEN** the user opens the side panel for the first time
- **THEN** the first guide card is shown, and no network request is made by the guide

#### Scenario: Skipped and reopened

- **WHEN** the user skips the guide and later chooses Help
- **THEN** the guide is shown again from its first card

### Requirement: Profile advice names the costs of a dedicated profile

The guide MUST recommend the normal profile by default and MUST offer a dedicated profile to users who share the computer or work by hand in the same portal during runs, naming its costs: installing again, signing in to every site again, keeping a window of that profile open, and single-session sites ending the user's own session.

#### Scenario: Shared computer

- **WHEN** the user answers that they share this computer
- **THEN** the dedicated-profile advice with all four costs is shown

### Requirement: Scheduling states how often sign-in will be asked

When a schedule is set, the panel MUST show the sign-in expectation for the trigger's frequency and MUST state that short-session sites such as banks ask every time.

#### Scenario: Monthly schedule

- **WHEN** the user schedules a workflow to run monthly
- **THEN** the panel says to expect one sign-in, then automatic runs, and that banks ask every time

### Requirement: Approval warns about the early check on single-session sites

When a workflow with the early sign-in check on is approved for the first time, the approval screen MUST say that the check can end the user's session in another tab on single-session sites, next to the switch that turns it off.

#### Scenario: First approval with early check

- **WHEN** a workflow whose early check is on is approved for the first time on this device
- **THEN** the note and the switch are shown together, and the note is not shown again for that workflow

### Requirement: Refusals explain what version 1 can do

When the extension refuses a workflow or a recorded action because it would change something on a site, the message MUST link to an explanation of what version 1 can do.

#### Scenario: Recorded payment click

- **WHEN** a recorded "Pay" click stays a write step and the draft is refused
- **THEN** the refusal links to the explanation that version 1 only reads and downloads
