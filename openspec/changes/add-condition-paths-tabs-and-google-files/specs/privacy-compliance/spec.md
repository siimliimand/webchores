# Spec Delta

## ADDED Requirements

### Requirement: Adding to a Google file is the only change a run makes

A workflow MUST be able to change something outside the device only by adding its collected rows to a Google file the user chose on that device. Steps on websites MUST stay read-only. A workflow document, a server message, the AI or a repair MUST NOT be able to choose or change the file.

#### Scenario: Harmful version

- **WHEN** a version pushed through a stolen account declares a Google destination
- **THEN** it runs only after approval on the device, and adds nothing until the user picks a file there

#### Scenario: Write step on a website

- **WHEN** a workflow with a Google destination also contains a step with `effect: write`
- **THEN** the interpreter refuses to run it and names the step

### Requirement: Access to Google is limited to chosen files

The extension MUST ask Google only for access to files the user picks or the extension creates. It MUST NOT be able to list or open other files in the user's Drive. From a chosen file it MUST read only what adding needs, and MUST NOT keep that content.

#### Scenario: Requested access

- **WHEN** Google's consent opens
- **THEN** it asks only for the files used with WebChores, not for the whole Drive

### Requirement: Rows and Google access do not pass our server

Rows MUST go from the device to Google directly. Our server MUST NOT receive a Google token, a file's name or id, or a row. Nothing from a chosen Google file MUST be sent to an AI.

#### Scenario: Run with a Google destination

- **WHEN** a run adds 50 rows to a Sheet
- **THEN** the result sent to our server holds status, timings and counts only

### Requirement: The exception to read-only is disclosed

The store listing, the privacy policy, the terms and the first-run guide MUST say that a workflow can add rows to a Google file the user picks, what is sent, and how to disconnect, before a release offers it. They MUST keep saying that websites are only read.

#### Scenario: Release check

- **WHEN** a build that offers Google files is prepared for release
- **THEN** the claims audit finds no text that calls the whole product read-only without the exception

### Requirement: The Google permission is optional

The permission for signing in to Google MUST be optional and requested at the user's first connection. A build without Google settings, such as the store thin build, MUST NOT offer Google files.

#### Scenario: Installing the extension

- **WHEN** a user installs the extension and never uses a Google file
- **THEN** the extension never asks for or holds that permission
