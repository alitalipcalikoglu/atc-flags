# Approvals for production (two-person rule)

Set `PROTECTED_ENVS=prod` (any of `FLAGS_ENVIRONMENTS`, comma separated). From then on a change to a protected environment's state is not applied right away:

```bash
curl -s -X PATCH $FLAGS/v1/flags/checkout.new/envs/prod -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"enabled":true,"percentage":10}'
```

```json
{ "change": { "id": "chg_…", "key": "checkout.new", "env": "prod", "kind": "update", "payload": { "enabled": true, "percentage": 10 }, "status": "pending", "requestedBy": "console/ada", "requestedAt": "…", "expiresAt": "… (requestedAt + APPROVAL_TTL_HOURS)" } }
```

Status `202`. The patch is validated now (`400` for a wrong value), recorded in the flag's history as `change.requested`, and nothing changes in prod. A copy onto a protected environment (`POST /v1/flags/:key/envs/staging/copy {"to":"prod"}`) becomes a request of kind `copy` the same way, with a snapshot of the source state in its payload (`{ from, fromVersion, state }`): approving applies exactly that snapshot, never the source as it is at approval time.

## Approving

```bash
curl -s $FLAGS/v1/changes?status=pending -H "Authorization: Bearer $KEY"
curl -s -X POST $FLAGS/v1/changes/chg_…/approve -H "Authorization: Bearer $OTHER_KEY"
```

`200` with the applied state. The approver's key needs `APPROVER_ROLE` (default `admin`; `403 APPROVER_ROLE_REQUIRED` otherwise) and must be a different actor than the requester (`403 SELF_APPROVAL`). For a copy the approver needs access to both environments: a key scoped away from the source gets `403 FORBIDDEN`. Actors are API key ids; a key listed in `ACTOR_KEYS` (the admin console) must name the person in `X-Actor` on every write (`400 ACTOR_REQUIRED` otherwise) and prove it with `X-Actor-Signature: t=<ms>[,r=<role>],v1=<hex>` — HMAC-SHA256 of the lines `atc-actor`, `atc-flags`, person, key id, timestamp and role (empty when none) under the `ACTOR_SIGNING_KEY` shared with the console, accepted within five minutes (`403 ACTOR_SIGNATURE_INVALID` otherwise) — so two people using the console count as two actors (`console/ada`, `console/grace`) and one person stays one person even through two console keys. The history shows the approver and the request. Approval applies the change and records the decision in one transaction: a failure while applying leaves the request pending.

```bash
# What the console does per request (node):
#   sig = `t=${now},r=${role},v1=${hmacSha256(ACTOR_SIGNING_KEY, `atc-actor\natc-flags\n${person}\n${keyId}\n${now}\n${role}`)}`
curl -s -X POST $FLAGS/v1/changes/chg_…/approve -H "Authorization: Bearer $CONSOLE_KEY" -H "X-Actor: grace" -H "X-Actor-Signature: t=1760000000000,r=admin,v1=9f2c…"
```

The `r=<role>` part is optional (without it the last signed line is empty). When it is present, approving needs that role to satisfy `APPROVER_ROLE` as well as the key's role: the console signs its admins as `admin` and its viewers as `viewer`, so a viewer cannot approve through the console's admin key (`403 APPROVER_ROLE_REQUIRED`). Other writes ignore the signed role.

## What is reviewed

| Request | Kind | Applied on approval |
|---|---|---|
| `PATCH /v1/flags/:key/envs/:env` on a protected environment | `update` | the validated patch |
| `POST /v1/flags/:key/envs/:from/copy` onto a protected environment | `copy` | the source state as snapshotted at request time |
| `PATCH /v1/flags/:key` with `archived`, `reshuffle` or `prerequisites`; `DELETE /v1/flags/:key` | `flag` | the flag-level change, in every environment |
| `PATCH /v1/segments/:key` with `rules` on a segment that flag rules reference | `segment` | the segment's new rules ([segments.md](segments.md)) |

A flag and a segment may have the same key. `GET /v1/changes?key=beta` lists the changes of the flag, `GET /v1/changes?segment=beta` those of the segment; in the history the segment's rows carry the key `segment:beta`.

## Expiry

A pending request that nobody approves or rejects within `APPROVAL_TTL_HOURS` (default 72) expires: status `expired`, `decidedBy` null, note `expired: no decision within 72 h`, a `change.expired` history row. The sweep runs every minute; a lapsed request someone tries to decide between sweeps is closed on the spot and refused with `409 CHANGE_EXPIRED`. Expired requests are listed with `GET /v1/changes?status=expired` and purged with the other decided requests after `HISTORY_RETENTION_DAYS`. `GET /v1/changes` also returns `approvalTtlHours` and `approverRole` so the console can show both.

If the environment — or, for a copy, the source environment — changed after the request was made (another approval, an unprotected path, an approved archive or reshuffle of the flag), or a segment its rules reference was edited, deleted or created anew with other rules, the approval fails with `409 CHANGE_STALE` and the request is closed with a `change.rejected` history row: nobody applies something they did not review. Request it again. Deleting a flag closes its other pending requests the same way (`note: flag deleted`), deleting a segment those of the segment (`note: segment deleted`); decided requests are purged after `HISTORY_RETENTION_DAYS`.

## Rejecting

```bash
curl -s -X POST $FLAGS/v1/changes/chg_…/reject -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{"note":"not before the release"}'
```

Anyone with a write key may reject, including the requester (withdraw). Closed requests answer `409 CHANGE_CLOSED`.

## Pitfalls

- A new flag starts off in every protected environment even with `enabled: true` (turn it on there through a request). Archiving, reshuffling and deleting touch every environment, so they are requests of kind `flag` (`PATCH /v1/flags/:key {"archived":true}` or `DELETE /v1/flags/:key` answer `202 { change }`) reviewed like a change to the first protected environment; an environment-scoped key can neither request nor decide one. Only `description` and `tags` change at once, and in their own request: a body that mixes them with `archived`/`reshuffle` is refused with `400 INVALID_VALUE` instead of dropping them.
- Without `ACTOR_KEYS`, everyone using the console is one actor (the console key) and could never approve their colleagues' requests. With it, the name in `X-Actor` is what the rule compares — and the name counts only with a valid `X-Actor-Signature`, so a leaked console key alone cannot name anyone, let alone play two people; that would take the `ACTOR_SIGNING_KEY` as well, which lives only in the console's environment.
- Evaluation and snapshots never show pending requests.
