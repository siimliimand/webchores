## 1. Host

- [x] 1.1 `stopRun(runId)` for waiting, queued and held runs: terminal `stopped-by-user`, step-log entry, outbox delivery, alarms cleared, removed from the queue
- [x] 1.2 Recompute sign-in request membership and badge after a stop
- [x] 1.3 Background message handler for the panel's stop request
- [x] 1.4 Tests: on-demand sign-in wait stopped after 3 fake days (state reported, no alarm fires); stopped queued occurrence not caught up after restart; last-run and shared-site sign-in request cases; resume racing a stop is ignored

## 2. Side panel

- [x] 2.1 Stop with inline confirm on waiting, queued and held rows and on each run inside a sign-in request
- [x] 2.2 Component tests for the confirm and the row disappearing after the stop
