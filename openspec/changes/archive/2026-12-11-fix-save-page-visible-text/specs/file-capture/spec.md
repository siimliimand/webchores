## ADDED Requirements

### Requirement: A text page copy holds only the visible text

A `save_page` step of kind text MUST save the page title and the page's rendered text with line breaks between blocks. It MUST leave out script, style and template contents and elements that are not rendered, and MUST include open shadow roots and same-origin frames in document order.

#### Scenario: Page with an inline state script

- **WHEN** a text copy is saved of a page whose body holds a 200 KB inline state script and three visible paragraphs
- **THEN** the file holds the title and the three paragraphs on separate lines and none of the script text

#### Scenario: Hidden element

- **WHEN** the page contains an element with display none whose text is "internal id 42"
- **THEN** the saved text copy does not contain "internal id 42"

#### Scenario: Shadow DOM content

- **WHEN** a visible price is rendered inside an open shadow root
- **THEN** the price appears in the text copy at its place in the document

### Requirement: A text copy reports what it left out

The step log of a text save MUST report how many script and style elements, hidden elements and cross-origin frames were left out.

#### Scenario: Excluded counts in the log

- **WHEN** a text copy leaves out four scripts and one cross-origin frame
- **THEN** the step log for that step shows four scripts removed and one frame skipped
