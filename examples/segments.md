# Segments

A segment is a named audience defined once and reused by any flag rule: `beta-testers`, `eu-customers`, `internal-staff`. It holds match-only rules in the targeting grammar (`userIds`, `emails`, `attrs`; no values); a context is in the segment when **any** of its rules fits. Segments are not per environment: one definition serves `dev`, `staging` and `prod` alike.

## Creating

```bash
fcurl -X POST $FLAGS/v1/segments -d '{
  "key": "beta-testers",
  "description": "Internal staff and customers on the beta plan",
  "rules": [
    { "id": "staff", "match": { "emails": ["ada@example.com", "grace@example.com"] } },
    { "id": "plan",  "match": { "attrs": { "plan": ["beta"] } } }
  ]
}'
```

```json
{ "segment": { "key": "beta-testers", "description": "…", "rules": [ … ], "version": 1, "usedBy": [], "createdBy": "console/ada", "createdAt": "…", "updatedBy": "console/ada", "updatedAt": "…" } }
```

`201` with `Location: /v1/segments/beta-testers`. Keys follow the flag-key grammar; a rule with a `value` or a nested `segment` is refused (`400 INVALID_RULE`), so is an empty match. Writing a segment needs an **unscoped** key with `write` access: a key scoped to one environment gets `403 FORBIDDEN`, because a segment changes every environment at once.

## Using a segment in a flag rule

```bash
fcurl -X PATCH $FLAGS/v1/flags/search.new/envs/prod -d '{
  "enabled": true, "percentage": 0,
  "rules": [
    { "id": "beta",     "segment": "beta-testers", "value": true },
    { "id": "beta-pro", "segment": "beta-testers", "match": { "attrs": { "plan": ["pro"] } }, "value": true }
  ]
}'
```

A rule names a segment with `segment: <key>` instead of, or next to, its own `match`; when both are present both must hold. The segment must exist (`400 INVALID_RULE` otherwise). The flag stays at `percentage: 0`, so only the segment sees it.

Evaluation reports the rule as usual:

```bash
fcurl "$FLAGS/v1/evaluate?env=prod&email=ada@example.com&keys=search.new&details=true"
# { "flags": { "search.new": { "value": true, "reason": "rule", "ruleId": "beta" } } }
```

## Editing

```bash
fcurl -X PATCH $FLAGS/v1/segments/beta-testers -d '{ "rules": [ { "id": "staff", "match": { "emails": ["ada@example.com"] } } ] }'
```

`rules` replaces the whole list. A rule change bumps every environment's version counter, so evaluation caches and snapshot ETags move at once and every flag that references the segment follows. The response (and `GET /v1/segments/:key`, and every list item) carries `usedBy`: the flags whose rules reference the segment in any environment.

## Under PROTECTED_ENVS

A segment's rules decide who every referencing rule targets, protected environments included, so with `PROTECTED_ENVS` set a `rules` change to a segment that any flag rule references (`usedBy` non-empty) is not applied; it becomes a change request of kind `segment` (`202`), listed with the other requests under the first protected environment:

```json
{ "change": { "id": "chg_…", "kind": "segment", "key": "beta-testers", "env": "prod", "payload": { "rules": [ … ] }, "status": "pending", "requestedBy": "console/ada", "expiresAt": "…" } }
```

A second person with `APPROVER_ROLE` approves it (`POST /v1/changes/:id/approve`, `state` is `null` in the answer); any edit of the segment in between makes the request stale. A body that mixes `description` into such a change is refused (`400`): send the description on its own, it applies at once. Segments nobody references change at once too (a pending request whose rules name the segment is then stale: `409 CHANGE_STALE`, request it again), and `POST /v1/segments` is never reviewed (a new segment targets nothing until a rule names it, and that rule is the reviewed change). Everything is in history (`GET /v1/history`, keys `segment:<key>`, actions `segment.create|update|delete`, `change.requested|rejected|expired`) and in the audit log (`atc-flags.segment.*`).

## Deleting

```bash
fcurl -X DELETE $FLAGS/v1/segments/beta-testers
```

`409 SEGMENT_IN_USE` with `details.flags` while any flag rule references the segment; remove the rules first, then `204`.

## Listing

```bash
fcurl "$FLAGS/v1/segments?q=beta&limit=50"
```

Key order, `{ items, nextCursor }`; `q` filters key and description.

## Snapshots and local evaluation

`GET /v1/snapshot/:env` includes `segments: { "<key>": { rules } }`, so a client that evaluates locally resolves `segment` rules the same way the server does: in the segment when any segment rule's match fits. [snapshots.md](snapshots.md) shows the client.

## Pitfalls

- A segment with no rules matches nobody; a rule that only names an empty segment never fires.
- Lower-case e-mails on write; matching is case-insensitive either way.
- Deleting a flag never deletes a segment; the segment just loses that entry in `usedBy`.
