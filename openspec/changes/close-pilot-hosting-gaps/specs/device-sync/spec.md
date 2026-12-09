## ADDED Requirements

### Requirement: Per-client limits use the real client address

Behind configured trusted proxies, the backend MUST key per-client limits, such as repeated bad pairing codes, on the client address the trusted proxy forwarded. A forwarded address from an untrusted peer MUST be ignored.

#### Scenario: Two clients behind one edge node

- **WHEN** two clients reach the backend through the same proxy edge address and one of them sends repeated bad pairing codes
- **THEN** only that client is throttled

#### Scenario: Spoofed header from an untrusted peer

- **WHEN** a request from a peer that is not a trusted proxy carries a forwarded-for header
- **THEN** the limit is keyed on the peer's own address

### Requirement: Production alerts always reach a person

The production backend MUST NOT start without at least one alert channel that reaches a person (webhook or email). Repeated alerts of one kind MUST be rate limited so that a stuck job cannot flood the channel.

#### Scenario: Missing alert channel

- **WHEN** the backend starts in production with no alert channel configured
- **THEN** startup fails with an error naming the missing setting

#### Scenario: Repeated alert

- **WHEN** the same alert kind fires ten times within fifteen minutes with the email channel configured
- **THEN** one alert email is sent for that kind in that period
