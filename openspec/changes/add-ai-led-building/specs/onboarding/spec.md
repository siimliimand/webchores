# Spec Delta

## MODIFIED Requirements

### Requirement: A first-run guide explains the product's limits

On first opening the side panel after install, the extension MUST show one skippable card saying in at most 40 words what the product does, that it never sees passwords, and that it works only while the computer and Chrome are on. Everything else about limits, Chrome profiles and site access MUST be in Help. The card and Help MUST send nothing off the device.

#### Scenario: Fresh install

- **WHEN** the user opens the side panel for the first time
- **THEN** one card with one button is shown, the button leads to the start screen, and no network request is made by the card

#### Scenario: Skipped and reopened

- **WHEN** the user later chooses Help
- **THEN** the full explanation is shown, including what version 1 can do

### Requirement: Profile advice names the costs of a dedicated profile

Help MUST recommend the normal profile by default and MUST offer a dedicated profile to users who share the computer or work by hand in the same portal during runs, naming its costs: installing again, signing in to every site again, keeping a window of that profile open, and single-session sites ending the user's own session.

#### Scenario: Shared computer

- **WHEN** the user opens the part of Help about shared computers
- **THEN** the dedicated-profile advice with all four costs is shown
