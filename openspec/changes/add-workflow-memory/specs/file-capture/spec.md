# Spec Delta

## ADDED Requirements

### Requirement: Collected data is saved as a CSV file

Collected data MUST be saved as UTF-8 CSV with one header line, in a form that keeps commas, quotes, line breaks and letters such as "õ" intact when opened in a spreadsheet program. The workflow MAY choose a comma (default) or a semicolon as the separator.

#### Scenario: Special characters

- **WHEN** a cell holds `Tõll, "suur"` followed by a line break and more text
- **THEN** a CSV reader gets back exactly the same text in one cell

### Requirement: Page text cannot become a spreadsheet formula

A cell that begins with `=`, `+`, `-`, `@`, a tab or a carriage return and is not a plain number MUST be written so that a spreadsheet program shows it as text.

#### Scenario: Formula in a product name

- **WHEN** a page's product name is `=HYPERLINK("http://example.com")`
- **THEN** the spreadsheet shows the text and no formula runs

#### Scenario: Negative number

- **WHEN** a cell holds `-12.50`
- **THEN** it is written unchanged
