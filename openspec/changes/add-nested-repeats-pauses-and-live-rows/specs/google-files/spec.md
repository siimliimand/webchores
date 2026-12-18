# Spec Delta

## ADDED Requirements

### Requirement: Values are written while the run goes on

In a real run, each value for a Sheet MUST be written to its cell within 10 seconds after it was read, and at the latest when its item is finished. A Doc MUST get an item's line when the item is finished. What was written MUST stay when the run fails or is stopped. Test runs, trials and building MUST NOT write.

#### Scenario: Sheet fills during a long run

- **WHEN** a run is at ad 40 of 300
- **THEN** the Sheet already holds the rows of ads 1 to 39 and the cells read so far for ad 40

#### Scenario: Run fails at item 18

- **WHEN** a run wrote rows for 12 ads and then fails
- **THEN** the 12 rows stay in the Sheet and the panel says that the run failed after writing them

#### Scenario: Trial

- **WHEN** the user starts a trial of the workflow
- **THEN** the Sheet is unchanged and the trial shows the rows it would have written

### Requirement: The item's row is found again

The values of one item MUST go to one row. That row MUST be the row this step started for the item, found again after rows were sorted or inserted above it; else the row whose key column holds the item's key; else a new row after the last filled row. Outside a repeat, one row MUST be started for each run.

#### Scenario: Title first, price later

- **WHEN** an item's title is read in its second step and its price in its fifth
- **THEN** both stand in the same row

#### Scenario: User sorts the Sheet during a run

- **WHEN** the user sorts the Sheet by title while the run reads an item's price
- **THEN** the price goes to the row of that item, wherever it now stands

#### Scenario: Key already in the Sheet

- **WHEN** the key column already holds the ad's address in a row the user typed
- **THEN** no new row is added, and the empty cells of that row are filled

### Requirement: Filled cells are kept

A run MUST NOT change a cell that holds a value, unless the step allows overwriting that cell's column. The run log MUST count the values that were not written because their cell was filled.

#### Scenario: User's note in a row

- **WHEN** the user wrote "called" in the title cell of an ad's row and the next run reads the title again
- **THEN** the cell still says "called" and the log says "1 value kept as it was"

#### Scenario: Price may be overwritten

- **WHEN** the step allows overwriting "price" and the price changed from 10 to 12
- **THEN** the price cell says 12 and every other cell of the row is unchanged

### Requirement: Values are sent within Google's limits

Values MUST be sent in order and grouped, so a run does not exceed Google's limits for one user. When Google asks to slow down or cannot be reached, the values MUST wait on the device and the run MUST go on with its items.

#### Scenario: Fast list

- **WHEN** a run finishes 60 items in one minute
- **THEN** all values reach the Sheet without an error from Google, possibly a little later than 10 seconds

#### Scenario: Offline for 15 minutes in the middle of a run

- **WHEN** the connection is lost for 15 minutes after an item's title was read
- **THEN** the title waits on the device and is written in that item's row when the connection returns

## MODIFIED Requirements

### Requirement: Only additions at the end

A run MUST add rows only after the last filled row of the chosen sheet, or lines at the end of the chosen Doc. It MAY write empty cells of the item's row, cells of columns the step may overwrite, and header cells the user agreed to add. It MUST NOT move or remove anything, and MUST NOT change any other cell.

#### Scenario: User's own rows

- **WHEN** the user added rows and colours by hand and the next run finds two new ads
- **THEN** the user's rows are unchanged and two rows follow

#### Scenario: Document

- **WHEN** a run collects three rows for a Doc
- **THEN** three lines follow the existing text

#### Scenario: Missing column added

- **WHEN** the user agreed to add "price" to a header "Link", "Name"
- **THEN** "price" is written to the first empty cell of row 1 and "Link" and "Name" stay

### Requirement: A row is added once

Repeating an attempt whose outcome is unknown MUST NOT add a row or a value again. An item done again after a restart MUST fill the row it started before. An item whose key is already in the Sheet or in the workflow's collection MUST NOT get a second row.

#### Scenario: Answer lost

- **WHEN** Google added a row but the connection broke before the answer arrived
- **THEN** the next attempt finds the row and adds no second one

#### Scenario: Chrome closes in the middle of an item

- **WHEN** Chrome closes after an item's title was written and before its price was read
- **THEN** the continued run writes the price in the same row

## REMOVED Requirements

### Requirement: Rows are added after the run succeeded

**Reason**: The owner wants the Sheet filled while the run goes on, so that a failed or long run still leaves what it found (2026-12-18).

**Migration**: Replaced by "Values are written while the run goes on". Rows that wait on the device from older runs are sent as before.
