# Multivariate flags

A plain flag serves `value` or `offValue`. A multivariate flag splits the contexts inside its rollout into **variations**, each with a weight: three call-to-action texts at 50/30/20, two pricing pages at 50/50, four onboarding flows. Variations live per environment, next to `value` and `rules`.

```bash
fcurl -X POST $FLAGS/v1/flags -d '{ "key": "cta.text", "kind": "string", "value": "Buy now", "enabled": true }'
fcurl -X PATCH $FLAGS/v1/flags/cta.text/envs/prod -d '{
  "variations": [
    { "key": "buy",   "value": "Buy now",    "weight": 50 },
    { "key": "try",   "value": "Try free",   "weight": 30 },
    { "key": "learn", "value": "Learn more", "weight": 20 }
  ]
}'
```

Rules: 2 to 10 variations, unique keys (`[a-z0-9][a-z0-9_-]{0,39}`), values of the flag's kind, integer weights that sum to exactly 100 (`400 INVALID_VALUE` otherwise). Boolean flags have no variations: they keep the plain `{ value, reason }` shape. `"variations": []` makes the flag plain again. Copying an environment copies its variations.

## Evaluating

```bash
fcurl "$FLAGS/v1/evaluate?env=prod&userId=u_42&keys=cta.text&details=true"
```

```json
{ "env": "prod", "version": 913, "flags": { "cta.text": { "value": "Try free", "reason": "variation", "variation": "try" } } }
```

Without `details` the bare value is returned, as for every other flag. The decision order is unchanged: disabled → `offValue`; a matching rule → its value (`reason: rule`); outside the rollout → `offValue` (`excluded`); inside the rollout an **identified** context (userId, else email) gets its variation (`reason: variation`), an anonymous one gets `value` (`reason: default`), because there is nothing to bucket on.

## Sticky buckets

The variation bucket is `SHA-256(flagSalt:v:userId) mod 10000`, compared against the cumulative weights × 100 (`buy` holds 0–4999, `try` 5000–7999, `learn` 8000–9999 above). It is a different hash from the rollout bucket (`SHA-256(flagSalt:userId)`), so:

- raising `percentage` from 10 to 50 lets more users in but never moves anyone between variations;
- moving weight between neighbours only moves users at the edge (`buy` 50→60 takes the first 1000 buckets of `try`);
- `reshuffle` on the flag redraws both buckets.

A snapshot client reproduces the split with the same formula; [snapshots.md](snapshots.md) has the code.

## Prerequisites on a variation

Another flag can depend on a specific variation: `{ "flagKey": "cta.text", "variation": "try" }` in its `prerequisites`. The dependent flag is on only for contexts that landed on `try`. See [prerequisites.md](prerequisites.md).

## Pitfalls

- A `rules` entry always wins over variations; use rules for "ada always sees `learn`".
- Weights are integers: 33/33/34, not 33.3 each.
- Changing `value` does not change what the variations serve; `value` is what anonymous contexts and plain flags get.
