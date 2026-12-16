# Spec Delta

## ADDED Requirements

### Requirement: A caption leads to exactly one value

The interpreter MUST resolve a caption locator to the value that belongs to the one visible element whose whole text equals the caption, ignoring case and extra spaces. When several captions with that text lead to different values, the ambiguity rule of other targets MUST apply.

#### Scenario: Fields in another order

- **WHEN** "Töö tüüp" is the second field on one ad and the fourth on the next
- **THEN** the same step reads the right value on both

#### Scenario: Caption inside a sentence

- **WHEN** the text "Töö tüüp" also occurs inside a paragraph
- **THEN** the paragraph is not taken as the caption

### Requirement: A missing optional value reads as empty

When the target of an optional read is not on the loaded page, its variable MUST be set to an empty text and the run log MUST say so. If the value is missing on every item of a repeat that did at least three items, the run MUST end as a changed page.

#### Scenario: One ad without the field

- **WHEN** one of 30 ads has no "Töö tüüp"
- **THEN** that ad does not match the condition, the log says the value was missing, and the run goes on

#### Scenario: Field renamed by the site

- **WHEN** none of the 30 ads has a field called "Töö tüüp"
- **THEN** the run ends as a changed page and does not report success with no rows

### Requirement: Values of one item do not reach the next

At the start of each item of a repeat, the interpreter MUST clear every variable that steps of the repeated part set.

#### Scenario: Value missing on the second item

- **WHEN** the first ad reads "osaline tööaeg" and the second has no such field
- **THEN** the second ad does not match the condition

### Requirement: A repeat follows the result pages

After the last item of a result page, a repeat with result pages MUST open the next page and go on with its first item. It MUST end when there is no next page, and MUST end with a warning when the page limit is reached. The next page MUST be found only through a visible control on the page.

#### Scenario: Last page

- **WHEN** the run is on page 41 and the pager has no link "42"
- **THEN** the repeat ends and the log says how many pages and items were done

#### Scenario: Hidden link to the next page

- **WHEN** the page's head names a next page but the visible pager has none
- **THEN** the repeat ends

#### Scenario: Only one page

- **WHEN** the search has so few results that the first page has no pager
- **THEN** the repeat ends after that page without a warning

#### Scenario: Pager disappears

- **WHEN** the pager was on page 1 and is not on page 2 although the list is there
- **THEN** the run ends as a changed page instead of leaving pages out silently

### Requirement: Result pages are never done twice

The interpreter MUST remember the addresses of the result pages it did in a run. When the next page leads to one of them, or the address does not change, the repeat MUST end with a warning.

#### Scenario: Site returns to the first page

- **WHEN** the link after the last page leads back to page 1
- **THEN** the repeat ends and no item is opened a second time

### Requirement: A run continues on the result page it was on

The result page and the item a run is on MUST be part of its saved state.

#### Scenario: Service worker stops on page 7

- **WHEN** Chrome stops the service worker while the run does item 12 of page 7
- **THEN** the run continues with item 12 of page 7

### Requirement: Test runs stay short over result pages

A test run or trial of a repeat with result pages MUST do at most three items on a page and at most two result pages.

#### Scenario: Trial of a 41-page search

- **WHEN** the user starts a trial
- **THEN** at most six ads are opened, some of them from page 2

## MODIFIED Requirements

### Requirement: Interrupted runs restart a bounded number of times

A run interrupted by a Chrome restart, a closed automation tab or a lost page MUST be restarted from its first step at most twice without progress. A third interruption without progress MUST end the run as `failed-and-notified`. Every finished item of a repeat counts as progress and starts the count again.

#### Scenario: User closes the automation window

- **WHEN** the user closes the automation window during a run
- **THEN** the run restarts from its first step in a new automation window

#### Scenario: Crash loop ends

- **WHEN** the same run is interrupted a third time without having finished an item in between
- **THEN** it ends as `failed-and-notified` and is not restarted again

#### Scenario: Long job over several days

- **WHEN** the computer is switched off every evening and the job does 300 items each day
- **THEN** the run is not ended because of the number of restarts
