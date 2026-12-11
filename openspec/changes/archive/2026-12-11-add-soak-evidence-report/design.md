## Context

`expected_runs` already tracks every scheduled occurrence with its late window and final state; reconciliation settles them. `runs` is upserted last-write-wins by (device, clientRunId), so a waiting entry is overwritten by the terminal one. `step_logs` keeps type, status, locator and checks, but no column for the download method. Devices store only `last_seen_at`. `gate-report` and `launch-report` set the pattern: definitions live in `src/pilot` as pure functions pinned by fixture tests, and the script only loads rows and renders.

## Goals / Non-Goals

**Goals:** every number the phase 1 gate and decision 007's revisit need comes from one command, with definitions fixed and tested before the soak starts.

**Non-Goals:** device telemetry, dashboards, changing how runs are reconciled or when emails are sent.

## Decisions

1. **Wait history is a side table, not a change to the run row.** `run_waits(run_id, kind, site_origin, started_at, ended_at null)`. Ingest opens a row when a run reports a waiting status and closes the open row when the same run reports any other status. A re-delivered waiting entry for an already-open wait is a no-op, so re-delivery stays idempotent. The run row keeps last-write-wins.

2. **The site is the origin of the step that waited.** The sign-in request is raised per site, and the workflow may declare several. The origin comes from the step log entry's page origin; if the wire lacks it, task 1.1 adds the origin (scheme + host only) to waiting entries. Origins are already in the backed-up workflow's declared site list, so no new kind of data reaches the server.

3. **Signed-in span** = from the end of a sign-in wait on a site to the start of the next sign-in wait on the same site, per account. A span with no later request is reported as open with its length so far. A wait that ended by expiry (the run became `expired-missed`) does not start a span. The median and the longest are reported, with the count; with fewer than three spans the median is printed as "too few".

4. **Silent failure** = an expected run in the window that is neither terminal, nor waiting with its late window still open, nor `awaiting-device` (decision-log 007), at report time. The pass line is "zero silent failures". Withdrawn occurrences are listed separately and do not count.

5. **Contact counts are daily aggregates.** `device_contact_days(device_id, day, count)` upserted per heartbeat. It answers "15 or 30 minutes" without storing contact times. Rows are pruned with the 30-day run retention.

6. **The report refuses windows it cannot see.** If `--since` is older than the oldest retained run or wait row, it exits with an error naming the retention limit, rather than printing a smaller number.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `pilot-metrics` | — (the soak numbers are deltas) | — |
| `device-sync` | Expected runs are reconciled against received results: made printable for a window | — |
| `file-capture` | Downloads use three capture methods: the recorded method now reaches the server | — |

## Risks / Trade-offs

- [Wait history only from now on] → the table starts empty; the soak starts after this lands, which is the point of instrumenting first.
- [Origin per wait adds a field to the wire] → scheme and host only, already in the declared site list; the privacy policy sentence covers it.
- [Two devices of one account share a site's session spans] → spans are per account and site, which is how sign-in is experienced; per-device spans would split one person's session.
