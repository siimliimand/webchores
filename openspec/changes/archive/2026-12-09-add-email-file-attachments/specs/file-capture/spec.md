## ADDED Requirements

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
