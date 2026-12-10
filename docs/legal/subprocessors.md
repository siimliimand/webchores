# Subprocessors — Browser Workflow Automation

A subprocessor is a third party that helps us run the service and therefore handles
your data. This page names every party that stores account data for the paired
(optional) server side of Browser Workflow Automation, terminates TLS for it, or takes
your subscription payments — in plain terms, everyone besides us that can see server or
payment data, what they do, what they can see, and where. We add a party to this list
before it handles any data, and the list is reviewed before each addition. See also the
[privacy policy](https://bwa.pagepocket.app/legal/privacy).

## Contabo (virtual private server hosting)

Contabo provides the virtual private server, in a European Union data centre, that
runs the whole service: the web server, the API and the PostgreSQL database.

- **Purpose**: hosts the VPS that runs the service (web server, API, PostgreSQL database).
- **Data seen**: all data the service stores on the server — your account email, your
  backed-up workflow documents, schedule metadata and run history — at the storage layer.
- **Location**: European Union.
- **Since**: 2026-12-09 (production launch).
- **Status**: Active.

## Cloudflare (CDN and TLS proxy)

Cloudflare sits in front of `bwa.pagepocket.app`. TLS for the site terminates at
Cloudflare's edge, and Cloudflare forwards each request to our server, so Cloudflare
sees every request it proxies.

- **Purpose**: proxies and protects `bwa.pagepocket.app`; terminates TLS at its edge
  and forwards requests to our server.
- **Data seen**: every request that goes through the proxy — the addresses and URLs
  contacted, IP addresses and timestamps, and request and response contents in
  transit. This includes your run statuses and results, and the traffic carrying
  your workflow backups while they move between your device and the server.
- **Location**: Cloudflare's global edge network.
- **Since**: 2026-12-09 (production launch).
- **Status**: Active.

## Postmark (transactional email)

Postmark (Activecampaign, LLC) delivers the service's own emails. It is listed here
in advance, before it carries any data, so the list is complete before any pilot
user's data lands.

- **Purpose**: delivers the service's own emails — address verification, sign-in
  links, run notices and missed-run notices.
- **Data seen**: your email address and the content of those notices.
- **Location**: Postmark's email platform (Activecampaign, LLC).
- **Since**: takes effect the day transactional email goes live.
- **Status**: Not yet active.

## Paddle (merchant of record for payments)

Paddle (Paddle.com Market Ltd and its related entities) is the merchant of record for
paid plans: as our authorised reseller it sells the plan to you, collects the payment,
issues your invoice, and calculates and remits the VAT/sales tax your jurisdiction
requires. It is listed here with its data handling fixed in advance of its first
production checkout (decision 014 in our decision log).

- **Purpose**: merchant of record — sells subscriptions on our behalf, collects
  payments, issues invoices, handles global VAT/sales tax, and runs the checkout and
  customer portal (card changes and cancellation).
- **Data seen**: your name, email address, billing address and payment details. Card
  details are entered in Paddle's own checkout and held by Paddle — they never reach our
  servers, which stores only the Paddle customer and subscription ids for your account.
  Paddle keeps your subscription and invoice records.
- **Location**: Paddle's platform runs on Amazon Web Services, listed by Paddle in the
  United States in its own
  [subprocessor list](https://trust.paddle.com/subprocessors); Paddle's contracting
  entities are in the UK, US, Ireland and Canada, and transfers out of the UK/EEA are
  covered by the Standard Contractual Clauses in Paddle's
  [data processing addendum](https://www.paddle.com/legal/data-processing-addendum).
- **Since**: 2026-12-10 (decision 014; takes effect at the first production checkout).
- **Status**: Active.

## OpenRouter (AI gateway for hosted drafting)

OpenRouter (OpenRouter, Inc.) is the AI gateway behind the paid plan's hosted
drafting ("Draft with AI — Hosted AI"). When you draft or repair a workflow with
hosted AI, the masked recording (placeholders, never the values behind them)
and your notes travel from your browser through our server to OpenRouter's
EU endpoint, which routes the request to the underlying model provider's
European endpoint and returns the draft. Your conversation is never stored on
our server — only usage metadata (token counts and the computed cost).

- **Purpose**: generates workflow drafts and repairs for the hosted AI route.
  Every request is sent with zero-data-retention routing and providers that
  store or train on inputs excluded, so prompts and completions are not
  retained after processing and are never used for model training.
- **Data seen**: the masked recording (placeholders, never recorded values),
  your optional notes, your answers to the model's questions, and the draft
  answers — for the duration of the request. Your account email is not sent.
- **Location**: prompts and completions are processed in Europe — the EU/EEA,
  the UK and Switzerland (requests to OpenRouter's `eu.openrouter.ai` endpoint
  are decrypted in the EU and fail closed rather than leave the region).
  OpenRouter's own account and security records about us may be stored in the
  US; they carry no conversation content.
- **Retention**: zero-data-retention routing on every request; the underlying
  model provider sees the request only for processing. One narrow exception
  OpenRouter applies to all traffic: automated in-flight screening for child
  sexual abuse material, where flagged content may be retained by OpenRouter
  for human review and legal reporting. See also their published
  [data processing addendum](https://openrouter.ai/assets/data-processing-agreement.pdf)
  (Standard Contractual Clauses and an EU-processing addendum for API payloads).
- **Since**: takes effect the day the hosted route is switched on in
  production (`AI_VENDOR` set). Until then the route is off and no data
  flows.
- **Status**: Not yet active.

## Changes to this list

We review this list before any new subprocessor is added, and a new party never
handles data before it appears here. Last reviewed: 2026-12-10 (OpenRouter named
in advance of the hosted AI route — decision 017).
