# Spec Delta

## ADDED Requirements

### Requirement: Pick mode shows the elements like the selected one

After the user clicks an element in pick mode, the page MUST show that element and all elements like it as two different highlights, and the panel MUST show their number. The number MUST be what a run would find with the same rule. Pick mode MUST stay on until the user goes on with the step or stops pointing.

#### Scenario: One ad of thirty

- **WHEN** the user clicks the title of one job ad on a page with 30 ads
- **THEN** that title is marked as selected, the other 29 as similar, and the panel says 30

#### Scenario: Element that stands alone

- **WHEN** the user clicks the page's only "Export" button
- **THEN** only that button is highlighted and no group is offered

### Requirement: A group is corrected by clicking

While a group is chosen, a click on an element outside it MUST add that element, and a click on one inside it MUST remove it. The extension MUST then show a group whose rule includes every added and the first element and excludes every removed one. Nothing clicked MUST reach the page.

#### Scenario: Add a missed item

- **WHEN** the group covers 5 VIP ads and the user clicks an ordinary ad in the same list
- **THEN** the group covers all ads of the list

#### Scenario: Remove a wrong element

- **WHEN** the group covers 30 ads and 2 banners built like ads, and the user clicks a banner
- **THEN** a group without that banner is shown, with its number

#### Scenario: No single rule fits

- **WHEN** no rule includes every added element and excludes every removed one
- **THEN** the last click is undone, the earlier group stays, and the panel says that these elements cannot be told apart by one rule

### Requirement: A group is saved as a rule

A group MUST be saved as a rule that finds its elements again, never as a list of the elements shown. The rule MUST NOT contain the name, address, text or id of a single item.

#### Scenario: New items the next day

- **WHEN** a group of 30 ads was chosen and the page later shows 28 ads, 10 of them new
- **THEN** the same rule finds all 28

## MODIFIED Requirements

### Requirement: Elements are highlighted in the extension's own layer

Highlights MUST be drawn in an overlay the extension owns that never changes the page's own elements or layout. It MUST show four distinct states: the pick-mode hover with role and name, the AI's proposed target with its step label, several matches numbered with their count, and a picked element with the elements like it.

#### Scenario: Hover label

- **WHEN** the user in pick mode hovers a button named "Reports"
- **THEN** the button is outlined in the hover state with the label "button Reports"

#### Scenario: Page layout unchanged

- **WHEN** a target is highlighted on a page
- **THEN** the computed style and position of every page element are the same as before

#### Scenario: Picked element in a group

- **WHEN** the user picks one of 12 rows
- **THEN** the picked row has a solid outline, the other 11 a dashed one, and the page's layout is unchanged
