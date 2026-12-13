# Stale flags

Flags accumulate: an experiment ends, a rollout reaches 100 % and stays there, a feature is removed from the code but its flag lives on. The service marks the candidates.

A flag is **stale** when it is active (not archived), older than `STALE_AFTER_DAYS` (default 30), and either

- nobody evaluated it since then: no `GET/POST /v1/evaluate` that included it and no `GET /v1/snapshot/:env` in any environment, or
- it has been enabled at `percentage: 100` in **every** environment since before then: it is just "on" and the code path behind it can lose the flag.

```bash
fcurl "$FLAGS/v1/flags?stale=true"
```

```json
{ "items": [ { "key": "checkout.legacy-banner", "stale": true, "archived": false, "environments": { … } } ], "nextCursor": null }
```

Every flag object carries `stale`, `GET /v1/stats` has `flags.stale`, and `/metrics` exposes `flags_stale_total` (alert when it grows). A new flag is never stale before `STALE_AFTER_DAYS` have passed since its creation.

## How evaluations are tracked

Each evaluation and snapshot records the time per flag in memory and writes it to the `flag_evals` table every 10 seconds (with the evaluation counters) and at shutdown, so a restart keeps the knowledge and a crash loses at most 10 seconds. Snapshot clients count as evaluating every flag of the environment, because they evaluate locally.

## Acting on it

Archive (`PATCH /v1/flags/:key { "archived": true }`) once the code no longer reads the flag; delete when its history is no longer needed. A stale flag that other flags depend on is refused until the dependency goes ([prerequisites.md](prerequisites.md)).

## Pitfalls

- A flag read only through a long-lived snapshot client that never refetches looks unused; the snapshot ETag flow (`If-None-Match`) refetches on every change and keeps the flag fresh.
- `stale=false` is not a filter (`400 VALIDATION_FAILED`); omit the parameter for every flag.
- `STALE_AFTER_DAYS` is global; tune it to the longest gap between deploys.
