# Prerequisites

A prerequisite makes one flag depend on another in the same environment: `checkout.v2` only when `platform.new-ui` is on; `cta.text`'s dependent only for users on the `try` variation. Prerequisites are flag-level (they apply in every environment) and are evaluated against the same context, so a user outside the prerequisite's rollout is outside the dependent flag too.

```bash
fcurl -X POST $FLAGS/v1/flags -d '{
  "key": "checkout.v2", "kind": "boolean", "enabled": true,
  "prerequisites": [ { "flagKey": "platform.new-ui" }, { "flagKey": "cta.text", "variation": "try" } ]
}'
fcurl -X PATCH $FLAGS/v1/flags/checkout.v2 -d '{ "prerequisites": [ { "flagKey": "platform.new-ui" } ] }'
```

`PATCH` replaces the list (`[]` removes every prerequisite). At most 10 per flag; each `flagKey` must exist and must not be archived (`400 INVALID_VALUE`; the same check runs when an archived flag with prerequisites is restored). Under `PROTECTED_ENVS` the change is reviewed like archive and reshuffle (`202`, a `flag` change request), because it changes what every environment serves.

## How evaluation reads them

For each prerequisite, the prerequisite flag is evaluated for the same context first. It is satisfied when the result is on the "on side" (`reason` one of `rule`, `default`, `rollout`, `variation`) and, when the prerequisite names a `variation`, when that is the variation served. Otherwise the dependent flag serves `offValue`:

```bash
fcurl "$FLAGS/v1/evaluate?env=prod&userId=u_7&keys=checkout.v2&details=true"
# { "flags": { "checkout.v2": { "value": false, "reason": "prerequisite", "prerequisite": "platform.new-ui" } } }
```

A disabled, archived, deleted or itself-blocked prerequisite blocks the dependent. Prerequisites chain (`a` needs `b`, `b` needs `c`), every link is checked. Several paths may lead to the same flag (`a` needs `b` and `c`, both need `d`): it is decided once per context and counts the same on each path. The dependent flag's own rules never run while a prerequisite blocks it.

## Cycles

`a` → `b` → `a` would never resolve, so it is refused on write with the path that closes the loop:

```json
{ "error": { "code": "PREREQUISITE_CYCLE", "message": "prerequisite \"b\" depends on \"a\" (a -> b -> a)", "details": { "path": ["a", "b", "a"] } } }
```

A flag cannot be its own prerequisite either.

## Retiring a prerequisite

A flag that other flags list as a prerequisite cannot be archived or deleted:

```json
{ "error": { "code": "FLAG_IN_USE", "message": "\"platform.new-ui\" cannot be deleted: checkout.v2 list it as a prerequisite", "details": { "dependents": ["checkout.v2"] } } }
```

Remove it from the dependents first (`PATCH /v1/flags/checkout.v2 { "prerequisites": [] }`), then archive or delete. Under `PROTECTED_ENVS` the same check runs when the archive/delete request is approved.

## Snapshots

`GET /v1/snapshot/:env` lists `prerequisites` on every flag so a local evaluator can follow them inside the same snapshot ([snapshots.md](snapshots.md)).

## Pitfalls

- A prerequisite at `percentage: 50` halves the dependent's audience as well: the dependent sees exactly the users the prerequisite admits.
- Prerequisites say nothing about *when* flags were enabled; they only gate the evaluation.
- `prerequisites` and `description`/`tags` cannot travel in one `PATCH` under `PROTECTED_ENVS` (`400`), send them separately.
