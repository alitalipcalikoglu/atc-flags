# Change history

Every write is recorded with the API key that made it, the environment (when relevant) and the state before and after.

```bash
fcurl "$FLAGS/v1/flags/checkout.new/history?limit=3"
```

```json
{
  "items": [
    { "seq": 41, "key": "checkout.new", "env": "prod", "action": "env.update", "actor": "atc-console",
      "before": { "enabled": true, "value": true, "offValue": false, "percentage": 10, "rules": [] },
      "after":  { "enabled": true, "value": true, "offValue": false, "percentage": 50, "rules": [] }, "at": "2026-09-16T12:00:00.000Z" },
    { "seq": 38, "key": "checkout.new", "env": "prod", "action": "env.copy", "actor": "atc-console", "before": { "…": "…" }, "after": { "from": "staging", "…": "…" }, "at": "…" },
    { "seq": 12, "key": "checkout.new", "env": null, "action": "flag.create", "actor": "deployer", "before": null, "after": { "kind": "boolean", "…": "…" }, "at": "…" }
  ],
  "nextCursor": "eyJzZXEiOjEyfQ"
}
```

Actions: `flag.create`, `flag.update` (description, tags, archived, reshuffle), `flag.delete`, `env.update`, `env.copy`, `env.create` (actor `system`: the flag got its first state in an environment added to `FLAGS_ENVIRONMENTS`). Paging with `cursor=<nextCursor>`; the cursor is opaque, and one this list did not issue is `400 INVALID_CURSOR`.

Across all flags, newest first:

```bash
fcurl "$FLAGS/v1/history?limit=50"
```

A key scoped to some environments gets the rows of those environments and the ones that belong to none (`env: null`), in both lists. A copy request (`change.requested` of kind `copy`) holds the source's state and is left out unless the source is in scope too.

## Answering "what changed at 12:00?"

History plus the environment version: every entry bumps the environment counter, and applications log `X-Flags-Version` with their evaluations. Match the version an application saw with the entries before it.

## Retention

`HISTORY_RETENTION_DAYS` (default 365). Flags and states are never purged.
