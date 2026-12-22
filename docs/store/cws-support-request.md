# Chrome Web Store developer support request (draft — sending is manual)

Task 2.2. Sent in parallel with the submission, per the Final Plan's store-risk section
and design decision 10's premise that a reviewer decides, so we ask for guidance at the
same time. Keep it short and factual; the reviewer notes carry the depth.

`TODO(submission):` send from the developer account's support channel with the item ID
once it exists; link the reviewer notes at the published URL (see B8 in
`docs/store/claims-audit.md`).

---

**Subject:** Policy guidance request — scheduled execution of user-authored workflow documents (item to be submitted, Unlisted)

Hello,

We are about to submit an extension ("WebChores: Browser Workflow Automation") and would like
guidance on one design question, in parallel with the review.

**What the product is.** The extension runs short, read-only browser jobs on a schedule —
on the user's own computer, only while it and Chrome are on, in a separate window, and
never on our servers. A "workflow" is a JSON data document the user authors or imports
from a local file via an explicit file pick. The interpreter is a fixed step vocabulary
(16 named step types, no script step, no expression language) that ships inside the
package; documents using anything outside it fail validation, write steps are refused
outright, and validation errors are shown to the user before anything is stored.

**How documents arrive.** Exactly two ways, and neither is a fetch initiated by us:

1. A local file the user picks (no URL import exists in the build).
2. The user's own paired backup on our server, fetched only when the user clicks "Restore
   from backup". A restored document is validated on the device and imported as an
   **unapproved draft**: the server's approval metadata is ignored, no schedule is
   created, and the document runs nothing until the user approves it on the device —
   inside Chrome's permission prompt, which also asks per-site access and, if the
   workflow saves files, the optional downloads permission.

**Permissions.** Required set is storage, alarms, sidePanel, scripting, power, offscreen, activeTab
(no install warnings). Site access and downloads are optional and requested per workflow
inside the approval gesture. No `background`, `debugger`, `notifications`, `tabs`,
`tabGroups` or `webNavigation`. Zero install-time host permissions.

**Our question.** The rejection guide names "building an interpreter to run complex
commands fetched from a remote source, even if those commands are fetched as data". In
this build no logic, code or workflow document is fetched from a remote source by the
extension itself; the only server-delivered documents are the user's own backups, which
arrive as unapproved drafts requiring on-device approval. Does this design fall under that
rejection reason, or is the approval-gated local-document model acceptable? If you see a
specific gap, we would appreciate knowing which part of the design to address.

**Materials.** Reviewer notes with a policy mapping and two walkthroughs (import/edit/run
the bundled sample; pair/restore/approve a backup with a provided test account):
`TODO(submission):` reviewer-notes URL. The item is submitted as Unlisted:
`TODO(submission):` item ID after upload.

Thank you.
