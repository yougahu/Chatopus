# First-round polling optimization verification

Measured on 2026-11-29, Apple M4 / macOS arm64 / Node v26.12.1. Baseline is `bd8619401d11cce3d1663db58bd8d36587812bfb` (v0.2.0); candidate is the integrated four-MR stack. These are local synthetic results, not production observations or latency guarantees.

## Method and results

Run `npx tsx scripts/benchmark-polling.ts /path/to/baseline` and then `npx tsx scripts/benchmark-polling.ts` with the same Node and dependencies. The script creates disposable databases, neutral messages/plans and managed files, uses a fake publisher, and removes its state. It never loads deployment credentials or connects to a real transport/model.

Each size has the indicated number of routed messages, sent outbox entries and completed runs; ended plan count is half that size. Current work stays fixed: one future plan, zero outstanding runs, and 15 independently queued sends for the dispatch sample. Startup indexing and one warm-up are excluded. Query samples use 20 repetitions; host validation and sweeps use three, so their p95 is effectively the largest sample. Returned/decoded row counts and query plans are asserted in tests, rather than using wall-clock limits in CI.

Times below are **median / p95 milliseconds**, baseline → candidate.

| Operation | 2,000 history / 1,000 ended plans | 20,000 history / 10,000 ended plans |
| --- | --- | --- |
| Single delivery lookup | 1.311 / 1.429 → 0.005 / 0.009 | 18.284 / 21.416 → 0.004 / 0.005 |
| Unchanged memory latestSeq | 1.881 / 1.957 → 0.011 / 0.014 | 22.834 / 23.209 → 0.011 / 0.012 |
| Outstanding runs | 1.846 / 1.936 → 0.013 / 0.017 | 20.403 / 20.919 → 0.011 / 0.013 |
| 100-plan management page | 33.950 / 37.714 → 3.785 / 5.877 | 324.907 / 328.860 → 3.411 / 4.813 |
| One host validation pass | 351.501 / 351.728 → 0.029 / 0.035 | 33643.390 / 33687.369 → 0.030 / 0.035 |
| Sweep 50 retained files | 139.096 / 139.428 → 0.538 / 0.577 | 1801.268 / 1804.235 → 0.524 / 0.536 |
| Sweep 200 retained files | 549.777 / 550.411 → 2.430 / 2.643 | 7241.752 / 7272.249 → 2.421 / 2.886 |

The lifecycle sample calls the actual Coordinator at its retained 100 ms cadence, plus one memory latestSeq read each tick. Idle and dispatch windows are each 1.5 seconds. CPU is process user+system time divided by elapsed time (100% = one core); event-loop delay uses Node's 10 ms resolution histogram. Each send is queued 30 ms into its tick and all 15 sends complete. These short samples are diagnostic and noisy; no real LLM latency or external platform latency is included.

| Lifecycle metric | 2,000 history: baseline → candidate | 20,000 history: baseline → candidate |
| --- | --- | --- |
| Idle CPU (%) | 12.36 → 1.48 | 47.16 → 1.05 |
| Idle event-loop p95 (ms) | 16.58 → 12.08 | 54.07 → 12.06 |
| Dispatch CPU (%) | 20.17 → 6.51 | 66.46 → 4.68 |
| Dispatch event-loop p95 (ms) | 26.49 → 14.08 | 78.84 → 12.58 |
| Queue-to-send median (ms) | 87.31 → 73.98 | 98.98 → 72.57 |
| Queue-to-send p95 (ms) | 90.71 → 79.63 | 145.20 → 74.71 |

The candidate's steady-state queries remain similar when ended history grows tenfold. Candidate attachment protection is collected once per 32 eligible files, only from active references; 50 files require two collections instead of 50 full-history collections. Increasing files to 200 increases batch work without multiplying by archived outbox size.

## Validation

- `npm run check:release`: type checking, **101 test files / 1,325 tests**, **28 Python tests**, notices matching the 399-package inventory, and public-file checks passed.
- `npm run smoke:defaults`: default doctor, admin startup, empty capability configuration and local access checks passed.
- A clean public export with its own `npm ci` passed type checking and the same default smoke test, without installed business resources.
- Schema tests cover first creation, v0.2.0-style missing indexes, repeated initialization, interrupted migration, direct SQL writes and two connections. Query plans cover delivery and expiry indexes and prevent historical-run scans caused by join reordering.
- A separate synthetic database created by the actual v0.2.0 code (2,000 messages plus a scheduled run and unknown delivery) was opened by the candidate, reopened and written by v0.2.0, then opened again by the candidate. Raw delivery rows and prior memory sequence identities were preserved; repeated old-version UPSERTs were indexed correctly; SQLite integrity checks passed. The small-fixture upgrade took 3.61 ms; this does not estimate production migration duration.

## Compatibility, rollout and remaining work

All schema changes are additive tables/indexes/triggers. Existing raw run/message/outbox schemas and `user_version=3` are retained. Index initialization occurs for both a fresh database and an upgrade. Memory backfill and run-candidate rebuilding commit durable batches of 256; memory snapshots are not exposed before required backfill completes. Triggers capture writes from other connections and older binaries. Normal reads avoid repeated history repair; explicit memory repair remains available.

Keep the four MRs ordered: delivery queries → memory indexing → schedule candidates → attachment batching. After review/merge, stop bot/admin writers, capture a consistent SQLite backup plus private configuration, and validate the actual deployment copy in isolation before restarting the chosen main revision. The synthetic rollback test establishes compatibility for exercised paths, not an unconditional production rollback guarantee. Roll back code with writers stopped; preserve post-backup messages and receipt facts if database restore is needed. These MRs do not deploy or merge themselves.

Attachments keep the existing retention and unknown-delivery policy. Final reference checks and at most 32 unlinks run synchronously under a short SQLite write transaction, with an event-loop yield between batches and durable deletion intent in the manifest. This closes the asynchronous check/delete gap; unusually slow local storage can still extend one batch and should be checked at rollout. One service continues to own the manifest.

The 100 ms Coordinator loop remains. Actual schedule triggering still uses its configured scan interval. Global expiry maintenance runs roughly once a second, with a targeted pre-overlap expiry check for a plan actually being dispatched. Cancellation, author/room isolation, revision/epoch, pending/processing/failed correction gates and unknown/in-flight delivery facts remain enforced.

Known follow-ups: recovery of failed quoted input; full event-driven scheduling; the pre-existing case where an explicit body `deferred` receipt remains outstanding after its row expires. The last case needs a separate delivery-state correctness change. This performance work must not auto-resend unknown deliveries or claim that all previously blocked tasks are recovered. No production deployment or post-deployment health claim is included in this verification.
