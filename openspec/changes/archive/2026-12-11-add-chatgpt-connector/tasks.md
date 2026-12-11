## 1. Verify before building (phase 3 outline, route C second vendor)

- [x] 1.1 Re-check decision 018's ChatGPT facts (callback hosts, RFC 9207 rule, DCR vs CIMD, `offline_access`, plan gating, EU availability for workspaces and individuals) against OpenAI's current docs; write the next free decision-log entry; update this design first if anything changed

## 2. Server

- [x] 2.1 Allowlist vendor ids, `vendorForRedirectUri`, enablement from `CONNECTOR_VENDORS` (env validated at boot, default `claude`); tests: switched-off vendor refused at authorize with no code issued, Claude unchanged
- [x] 2.2 `iss` on every authorization response: tests for success, denial and invalid request; after-hook only if a case fails
- [x] 2.3 Tool annotations in `src/connector/mcp.ts`; test the tools/list output
- [x] 2.4 Vendor lookup for the consent page and the connected-apps list (`src/connector/settings.ts`)
- [x] 2.5 e2e: DCR registration with the ChatGPT callback, authorize with PKCE, consent, token, refresh rotation, `submit_draft`, device import as an unapproved draft; the existing Claude e2e passes unchanged

## 3. Web and extension

- [x] 3.1 Consent page and Settings list lead with the vendor from the lookup; registered name as secondary text; tests for the look-alike scenario
- [x] 3.2 Route picker copy: route C names Claude and ChatGPT (Business, Enterprise, Edu)

## 4. Docs and owner hand-off

- [x] 4.1 `docs/connector/chatgpt-setup.md` for workspace admins and members; privacy policy and claims-audit rows; owner-tasks §6 entry: set `CONNECTOR_VENDORS=claude,chatgpt`, run the manual check from a real ChatGPT workspace, record the result in the decision log
- [ ] 4.2 Manual production check from a real ChatGPT Business workspace (owner step, tracked in owner-tasks)
