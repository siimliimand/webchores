# Spec Delta

## MODIFIED Requirements

### Requirement: A waiting repair restarts the occurrence

A run paused for repair MUST hold the ask-human waiting state until a repair is accepted or its late-run window ends. An accepted repair MUST start the same occurrence again from its first step with the new version and the same inputs, and MUST take over the saved progress of a repeat when it still fits the new version.

#### Scenario: Repair approved inside the window

- **WHEN** a monthly run pauses for repair and the user approves the repaired draft two days later inside the window
- **THEN** the occurrence runs from step one with the new version and its original month input

#### Scenario: Window ends unrepaired

- **WHEN** the late-run window ends while the run still waits for repair
- **THEN** the run ends expired-missed

#### Scenario: Repair in the middle of a long job

- **WHEN** a run paused for repair after 600 items and the user approves a repair that changes only how one element is found
- **THEN** the occurrence runs the steps before the repeat again and does not open the 600 items again
