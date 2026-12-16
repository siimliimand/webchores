# Spec Delta

## ADDED Requirements

### Requirement: Only a file that fits can be chosen for rows

A file chosen for rows MUST be accepted only when it is empty, or is UTF-8 CSV text of at most 2 MB with a comma or semicolon separator and the step's columns in its header line. The extension MUST follow the separator and column order of the file.

#### Scenario: Excel file

- **WHEN** the user chooses `ads.xlsx`
- **THEN** the panel says that only CSV files can be used and leaves the file unchanged

#### Scenario: Semicolon file

- **WHEN** the chosen file has the header `URL;Title` and the step saves "Title" and "URL"
- **THEN** new rows are written as address, semicolon, title

## MODIFIED Requirements

### Requirement: The extension does not read files from disk

The extension MUST NOT read captured files back from the Downloads folder. File contents are available only through the fetch or blob methods at capture time. The one exception is a file the user chose in the browser's file dialog for collected rows: the extension MAY read it, only to check its columns and find rows already there.

#### Scenario: No disk reads

- **WHEN** a file was captured with the watch method
- **THEN** the extension has metadata only and cannot read the file contents

#### Scenario: Chosen file for rows

- **WHEN** a run adds rows to a file the user chose
- **THEN** the extension reads that file only and no other file in its folder
