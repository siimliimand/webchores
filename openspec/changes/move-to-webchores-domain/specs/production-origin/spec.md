## ADDED Requirements

### Requirement: The product serves one origin at webchores.com

The production origin MUST be `https://webchores.com`: the API at `/api/*`, the web app for every other path, under the existing one-origin serving contract. Every product-generated URL (email links, legal pages, the connector endpoint, uninstall confirmation) MUST derive from that origin.

#### Scenario: Health and SPA through the new origin

- **WHEN** a client requests `https://webchores.com/api/v1/health` and then `https://webchores.com/devices`
- **THEN** the first returns the health JSON and the second returns the SPA index

#### Scenario: www redirects to the apex

- **WHEN** a visitor opens `https://www.webchores.com/billing`
- **THEN** they land on the same page at `https://webchores.com/billing`

### Requirement: Cloudflare is the edge with strict origin TLS

The webchores.com zone MUST proxy through Cloudflare with SSL/TLS in Full (strict) mode against a valid origin certificate, and `/api/*` responses MUST NOT be served from the edge cache.

#### Scenario: API responses bypass the edge cache

- **WHEN** the same client requests `https://webchores.com/api/v1/health` twice in a row
- **THEN** neither response reports an edge cache HIT

#### Scenario: The edge validates the origin certificate

- **WHEN** the zone's SSL mode is inspected while a request is proxied
- **THEN** the mode is Full (strict) and the request succeeds against the origin certificate

### Requirement: The client IP keeps crossing the proxy chain

After the move, the real-client-IP chain (Cloudflare real-IP header → nginx → the backend's trusted-proxy setting) MUST keep working, so per-client limits still key on the client address, not on a Cloudflare edge address.

#### Scenario: Per-IP limit still keys on the client

- **WHEN** one external client exceeds the pairing-failure limit through the proxied new origin
- **THEN** that client receives 429 with a `retry-after` header while a different client is not throttled

### Requirement: The previous origin serves until retirement closes

During the migration, the previous origin (`bwa.pagepocket.app`) MUST keep answering API and web requests without a redirect, until every retirement criterion in this change's tasks holds. After retirement it MUST stop serving the product and its DNS record MUST be removed.

#### Scenario: A paired device on the old origin keeps working

- **WHEN** a device whose settings name `https://bwa.pagepocket.app` ingests a run result during the grace period
- **THEN** the ingest succeeds

#### Scenario: The old origin stops answering after retirement

- **WHEN** the retirement checklist is closed and a client calls the old origin
- **THEN** the request no longer reaches the backend
