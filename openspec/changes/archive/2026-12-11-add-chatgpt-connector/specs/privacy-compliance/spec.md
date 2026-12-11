## ADDED Requirements

### Requirement: The consent screen names the vendor from its callback

The connector consent screen and the list of connected apps MUST name the chat vendor from the allowlisted callback the client's redirect matched, never from the name the client registered for itself. The registered name MAY be shown only as secondary text.

#### Scenario: Look-alike client name

- **WHEN** a client registered with the name "ChatGPT" requests consent with the Claude callback
- **THEN** the consent screen names Claude as the vendor and shows "ChatGPT" only as the registered name

#### Scenario: ChatGPT client

- **WHEN** a client requests consent with ChatGPT's allowlisted callback
- **THEN** the consent screen names ChatGPT as the vendor

### Requirement: Chat vendors are switched on one at a time

A chat vendor's callbacks MUST be accepted only when that vendor is switched on in the server's configuration, and an authorization request with a switched-off vendor's callback MUST be refused before any code is issued.

#### Scenario: ChatGPT switched off

- **WHEN** only Claude is switched on and a client requests authorization with ChatGPT's callback
- **THEN** the request is refused and no authorization code is issued

### Requirement: Authorization responses identify the issuer

Every authorization response the connector's server sends MUST carry the issuer identifier, including denials and errors.

#### Scenario: User denies consent

- **WHEN** the user denies a connector's consent
- **THEN** the redirect back to the chat app carries the error and the server's issuer
