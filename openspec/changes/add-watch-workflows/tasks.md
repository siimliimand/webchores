## 1. Schema

- [x] 1.1 `kind: "watch"`; `compareStepSchema` fields (`source`, `key`, `report`, `allowEmpty`); `includeChanges` on `email_notice`
- [x] 1.2 Validator: exactly one `compare` in Watch and none in Fetch; `source` names an earlier list/table `extract`; `key` fields exist in table mode; no `idempotencyKey` and no `catchUp: each` on Watch; remove the `compare` STEP_TYPE_REJECTED rule
- [x] 1.3 Renderer and diff sentences (what is watched, how items are identified, "next check starts a new baseline", "changed lines pass through our server"); regenerate `schema.v1.json`; parity corpus entries

## 2. Interpreter

- [x] 2.1 `seenItems` adapter port (`lookup(keys) → seen set`, fingerprint read); fake adapter for tests
- [x] 2.2 `compare` executor: normalise, hash, classify added/removed, write the `changes` variable; baseline when the store is empty or the fingerprint differs
- [x] 2.3 `broken-page` failure reason: container missing, or empty list without `allowEmpty`; unit tests for every branch

## 3. Extension

- [x] 3.1 `host/watchStore.ts`: per-workflow keys, saved copy, fingerprint; 5,000-key cap with eviction rule; commit in the same storage write as the `succeeded` terminal record
- [x] 3.2 Runner: pause the schedule on `broken-page` regardless of `onFailure.then`; notice decision (changes always, baseline and no-change under the default limit); `changeCount`/`changeLines` in the outbox entry, capped at 50 lines / 10 KB
- [x] 3.3 Approval screen: Watch summary, baseline-reset line, `includeChanges` disclosure
- [x] 3.4 Side panel Watch row: baseline date, last check, latest new items from device storage
- [x] 3.5 Tests: crash after `compare` before commit (re-reported once), restart after commit (not re-reported), fingerprint change resets the baseline, eviction never drops a present item

## 4. Backend

- [x] 4.1 Migration `run_change_lines` (account-scoped, `expires_at`); ingest schema accepts `changeCount` and `changeLines`
- [x] 4.2 Compose: count-only and with-lines notices, baseline notice; delete lines after provider acceptance; expiry sweep; account deletion and export include the table
- [x] 4.3 Integration tests: lines never land in `runs`/`step_logs`; send-then-delete; expiry

## 5. Fixtures and end-to-end

- [x] 5.1 Fixture "notices" page with a list grown by a query parameter or a test hook
- [x] 5.2 Playwright: baseline, one new item reported once, restart in between, list removed (broken page, schedule paused), `allowEmpty` empty inbox succeeds
- [x] 5.3 Author one real Watch workflow on a team-used site in `workflows/soak/` and add it to the soak drill list
