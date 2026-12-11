# File Capture Specification

## Purpose

Define how the `download` and `save_page` steps get files and page copies out of websites and onto the user's computer: three capture methods chosen per site, clear naming in a Downloads subfolder, and checks that catch the wrong file before the run reports success.

## Requirements

### Requirement: Downloads use three capture methods

The `download` step MUST support three methods and MUST record which one applied: fetching the link from the page with the user's session; catching the file as the page creates it in script; and letting Chrome download it while watching `chrome.downloads` for metadata.

#### Scenario: Plain link

- **WHEN** a download target is a plain link
- **THEN** the step fetches the file with the page session and records the fetch method

#### Scenario: Script-built file

- **WHEN** the page builds the file in script as a blob
- **THEN** the step catches the bytes as the page creates them and records the blob method

#### Scenario: Form post or opaque download

- **WHEN** the file cannot be captured as bytes
- **THEN** Chrome downloads it and the step records name, size and type from `chrome.downloads` as the watch method

### Requirement: Files land in a named subfolder with a clear name

The default result MUST be the file saved under a workflow-defined name, such as `Statements/supplier-2026-10.pdf`, in a subfolder of the user's Downloads folder, with inputs interpolated into the name.

#### Scenario: Interpolated name

- **WHEN** a download step's `saveAs` contains an input placeholder
- **THEN** the saved file uses the resolved value, for example the selected month

### Requirement: Files are checked before the run reports success

A `download` step MUST verify the captured file against its declared checks (for example MIME type and minimum size) before the step can succeed. A failed check MUST stop the run and report which check failed.

#### Scenario: Error page saved as PDF

- **WHEN** a site returns an HTML error page where a PDF was expected
- **THEN** the MIME check fails, the step fails, and the run stops with a report instead of filing the wrong file

### Requirement: Email attachments require file bytes

Attaching a downloaded file to an email MUST be offered only where the fetch or blob method captured the bytes. A file obtained through the `chrome.downloads` watch method MUST NOT be attached, because its contents are not available to the extension.

#### Scenario: No attachment from the watch method

- **WHEN** a workflow with email delivery uses the watch method on a site
- **THEN** the notice goes out without the file attached

### Requirement: Pages can be saved as copies

The `save_page` step MUST save the current page as HTML or text into the workflow's output location.

#### Scenario: Page copy saved

- **WHEN** a run reaches a `save_page` step
- **THEN** a readable HTML or text copy of the page is stored under the workflow's output location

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

### Requirement: The extension does not read files from disk

The extension MUST NOT read captured files back from the Downloads folder. File contents are available only through the fetch or blob methods at capture time.

#### Scenario: No disk reads

- **WHEN** a file was captured with the watch method
- **THEN** the extension has metadata only and cannot read the file contents

### Requirement: Attached files are held only until delivered

A file chosen for attachment MUST be uploaded once per run, kept by the extension until the backend confirms receipt, and kept by the backend only until the email is accepted by the email provider or for at most 72 hours. Files over 10 MB MUST NOT be attached.

#### Scenario: File deleted after sending

- **WHEN** the run notice with the attached file has been accepted by the email provider
- **THEN** the backend holds no copy of the file

#### Scenario: Upload while offline

- **WHEN** a run with an attachment succeeds while the backend is unreachable
- **THEN** the file is uploaded once after the connection returns and the device then deletes its copy

### Requirement: A missing attachment is explained

When a workflow asks for an attachment but the file cannot be attached, because the watch method captured it, it exceeds the size cap or the device is unpaired, the notice (or the side panel, when unpaired) MUST say why and where the file was saved.

#### Scenario: Watch method

- **WHEN** a workflow with an attachment captures its file through the `chrome.downloads` watch method
- **THEN** the notice goes out without the file and says it could not be attached on this site and names the saved file

#### Scenario: Over the cap

- **WHEN** the attached file is 12 MB
- **THEN** no upload happens and the notice says the file was too large and names the saved file
