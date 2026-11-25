# Billing Specification

## Purpose

Define what the customer pays for and how the product stays honest about it: plan limits enforced where the user works, local runs never metered, deposits credited at the price the visitor saw, payment data never on our servers, and no workflow that moves money.

## Requirements

### Requirement: Plan limits are enforced where the user works

The product MUST enforce plan limits, such as the free plan's two-workflow cap, when the user creates or schedules a workflow, and MUST offer the upgrade path at that moment. Limits MUST hold on the device even while the backend is unreachable.

#### Scenario: Free plan capped

- **WHEN** a third workflow is created on the free plan
- **THEN** creation or scheduling is blocked and the upgrade path is offered

#### Scenario: Limits hold offline

- **WHEN** the backend is unreachable
- **THEN** the device still enforces the plan's limits

### Requirement: Local runs are never metered

Running read-only workflows locally MUST NOT be metered, throttled by a usage quota or charged by usage. Plans MAY limit features, such as the number of workflows, email delivery or repair, but never the act of running.

#### Scenario: Heavy local use

- **WHEN** a customer runs many local workflows in a month
- **THEN** no usage charge or throttle applies

### Requirement: Deposits are credited at the price the visitor saw

A paid pilot deposit MUST be credited against the customer's first invoice, at the monthly price shown to that visitor when they paid the deposit.

#### Scenario: Deposit credited

- **WHEN** a visitor who saw the 39 USD price converts
- **THEN** their invoice shows the deposit credited against 39 USD a month

### Requirement: Payments run through a provider and store no card data

Charges MUST run through a payment provider. Card numbers and card credentials MUST NOT reach or be stored on the product's backend, and each charge MUST produce an invoice or receipt.

#### Scenario: No card data on the backend

- **WHEN** the backend's storage and logs are inspected
- **THEN** no card number or card credential is present

### Requirement: Cancelling stops future charges

Cancelling a subscription MUST stop all future charges and keep the customer's access until the paid period ends. Deletion on request MUST remain available afterwards.

#### Scenario: Customer cancels

- **WHEN** the customer cancels
- **THEN** no further charge is made and access lasts until the period ends

### Requirement: Workflows never move money

No workflow, in any version of the product, MAY initiate a payment, transfer or purchase on a website. The step vocabulary MUST NOT contain a payment step, and validation MUST reject a document that declares one.

#### Scenario: Payment step rejected

- **WHEN** a workflow declares a payment step
- **THEN** validation rejects it
