# atc-flags

Feature flags and typed settings for applications: one state per environment, on/off, percentage rollouts with stable per-user buckets, targeting rules on users, emails and attributes, change history, and cached snapshots for client-side evaluation. HTTP only.

Runtime dependencies: `fastify`, `@fastify/rate-limit`. Storage is SQLite via `node:sqlite` (built into Node 22.13+). The folder is self-contained: copy it to any host with Node 22 and run.

## Run

```bash
cp .env.example .env        # set FLAGS_API_KEYS (and FLAGS_ENVIRONMENTS if not dev,staging,prod)
npm ci
npm run dev
```

Production with PM2 (reads `./.env` through Node's `--env-file`):

```bash
npm ci --omit=dev
pm2 start ecosystem.config.cjs
pm2 save && pm2 startup
```

Production with Docker (mount the database directory):

```bash
docker build -t atc-flags .
docker run -p 3007:3007 -v atc-flags-data:/data --env-file .env atc-flags
```

Tests and type check:

```bash
npm test
npm run typecheck
```

## Model

- **A flag** has a `key` (`checkout.new`), a `kind` (`boolean`, `string`, `number`, `json`), description, tags, and an `archived` bit. Creating a flag creates a **disabled** state in every environment; an environment added to `FLAGS_ENVIRONMENTS` later gets one for every flag at the next start.
- **A state** (per environment): `enabled`, `value`, `offValue`, `percentage` (0–100), `rules`. Served value: disabled → `offValue`; first matching rule → its value; inside the rollout → `value`; otherwise `offValue`.
- **Rollout buckets** are `SHA-256(flagSalt:userId) mod 10000`: stable per user, raising the percentage never removes anyone, `reshuffle` draws new buckets.
- **Rules** match `userIds`, `emails` (case-insensitive) and `attrs` (every listed attribute must match), in order; a rule may name a **segment** (`segment: beta-testers`), a shared audience defined once by match-only rules (`/v1/segments`), instead of or next to its own match.
- **Variations** (`variations: [{ key, value, weight }]` per environment, weights sum to 100, not for boolean flags) make a flag multivariate: identified contexts inside the rollout are split by weight with a second stable bucket (`SHA-256(flagSalt:v:userId)`), so raising the percentage never changes anyone's variation; evaluation returns `reason: "variation"` and the `variation` key.
- **Prerequisites** (`prerequisites: [{ flagKey, variation? }]`, flag-level) make a flag depend on others in the same environment: when any prerequisite is off for the context (or not on the named variation) the flag serves `offValue` with `reason: "prerequisite"`. Cycles (`400 PREREQUISITE_CYCLE`) and archived prerequisites (`400 INVALID_VALUE`) are refused on write; a flag others depend on cannot be archived or deleted (`409 FLAG_IN_USE`).
- **Stale flags** (`stale: true`, `GET /v1/flags?stale=true`, metric `flags_stale_total`): active flags older than `STALE_AFTER_DAYS` (default 30) that nobody evaluated (evaluate or snapshot, any environment) since then, or that have been enabled at 100 % in every environment since before then: candidates for removal.
- **Versions**: each state has a version; each environment has a counter bumped by any change, exposed as the snapshot `ETag` and the `X-Flags-Version` header.
- **Keys** are `id:secret[:role[:envs]]`: roles `read` / `write` / `readwrite` (default) / `admin` (the platform scheme; `admin` does everything `readwrite` does); an environment scope hides and protects every other environment. A key without the role gets `403 FORBIDDEN` before the body is validated.
- **History** records every write with actor, before and after.

## Boundaries

**Purpose:** feature flag evaluation with targeting and percentage rollout.

**Responsibilities:** flag/environment CRUD; segments; deterministic salted-bucket evaluation with variations and prerequisites; environment snapshot with ETag; reviewed changes; change history; stale-flag detection.

**Non-responsibilities:** not an experimentation/analytics platform — no exposure logging or statistical analysis, just the evaluation decision. Not a general settings/config store, only boolean/variant flags.

## API

Errors are JSON: `{ "error": { "code", "message", "details?" } }`.

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/health`, `/ready`, `/v1/info` | none | Liveness; readiness (database, cached 10 s); service identity (version, API version, capabilities, schema version, service-core version). |
| GET | `/v1/environments` | read | Visible environments with their version counters. |
| POST | `/v1/flags` | write (not scoped keys) | `{ key, kind, description?, tags?, value?, offValue?, enabled? }` → `201 { flag }` with every environment. |
| GET | `/v1/flags` | read | Sorted by key; `q`, `tag`, `kind`, `archived`, `stale=true`, `limit` ≤ 200, `cursor`. |
| GET / PATCH / DELETE | `/v1/flags/:key` | read / write / write | Read; `{ description?, tags?, archived?, reshuffle?, prerequisites? }` (scoped keys: description and tags only); delete (not for scoped keys; `409 FLAG_IN_USE` while another flag depends on it). |
| POST / GET | `/v1/segments` | write / read | `{ key, description?, rules? }` → `201 { segment }` (unscoped keys only); list (`q`, `limit`, `cursor`) with `usedBy`. |
| GET / PATCH / DELETE | `/v1/segments/:key` | read / write / write | Read; `{ description?, rules? }` (`202` change request for the rules of a referenced segment under `PROTECTED_ENVS`); delete (`409 SEGMENT_IN_USE` while a flag rule references it). |
| GET | `/v1/flags/:key/history`, `/v1/history` | read | Changes, newest first (`limit`, `cursor`); a scoped key sees flag-level rows and its own environments. |
| GET / PATCH | `/v1/flags/:key/envs/:env` | read / write | One environment's state; `{ enabled?, value?, offValue?, percentage?, rules?, variations? }`. |
| POST | `/v1/flags/:key/envs/:env/copy` | write | `{ to }`: copy the state to another environment. |
| GET | `/v1/changes` | read | Change requests of protected environments (`status` incl. `expired`, `key` for a flag, `segment` for a segment); also `approvalTtlHours`, `approverRole` |
| POST | `/v1/changes/:id/approve`, `/v1/changes/:id/reject` | `APPROVER_ROLE` / write | Apply as a second person with the approver role; turn down or withdraw (`{ note? }`) |
| GET | `/v1/evaluate` | read | `env`, `userId`, `email`, `attrs.<name>`, `keys` (comma list), `details` → `{ env, version, flags }`. |
| POST | `/v1/evaluate` | read | `{ env, context?, keys?, details? }`, same result. |
| GET | `/v1/snapshot/:env` | read | Full rule set with `ETag` for local evaluation; `304` on `If-None-Match`. |
| GET | `/v1/stats` | read | Flag counts (incl. stale), segments, pending changes, per environment: version, enabled count, evaluations over the lifetime of the database. |
| GET | `/metrics` | read | Prometheus text. |

Error codes: `VALIDATION_FAILED`, `INVALID_VALUE`, `INVALID_RULE`, `INVALID_CURSOR`, `ACTOR_REQUIRED`, `PREREQUISITE_CYCLE` (400); `UNAUTHORIZED` (401); `FORBIDDEN`, `ACTOR_SIGNATURE_INVALID`, `SELF_APPROVAL`, `APPROVER_ROLE_REQUIRED` (403); `FLAG_NOT_FOUND`, `UNKNOWN_ENV`, `CHANGE_NOT_FOUND`, `SEGMENT_NOT_FOUND`, `NOT_FOUND` (404); `FLAG_EXISTS`, `FLAG_IN_USE`, `SEGMENT_EXISTS`, `SEGMENT_IN_USE`, `CHANGE_STALE`, `CHANGE_CLOSED`, `CHANGE_EXPIRED`, `IDEMPOTENCY_MISMATCH`, `IDEMPOTENCY_IN_PROGRESS` (409); `VALUE_TOO_LARGE` (413); `RATE_LIMITED` (429). Full contract: [openapi.yaml](openapi.yaml).

### From a backend

```js
const res = await fetch(`${process.env.FLAGS_URL}/v1/evaluate`, {
  method: 'POST',
  headers: { authorization: `Bearer ${process.env.FLAGS_API_KEY}`, 'content-type': 'application/json' },
  body: JSON.stringify({ env: 'prod', context: { userId: user.id, email: user.email, attrs: { plan: user.plan } } }),
});
const { flags } = await res.json();
if (flags['checkout.new'] === true) return renderNewCheckout();
```

Cache answers and fall back to safe defaults when the service is unreachable; a buffered client and a snapshot-based local evaluator are in [examples/](examples/README.md).

## Conventions

- Lists answer `{ items, nextCursor }`; pass `nextCursor` back as `cursor`. Cursors are opaque; one the list did not issue is `400 INVALID_CURSOR`. History rows carry `seq` (log position), change requests `chg_<time><random>` ids (the platform's one id format); flag and segment keys are natural keys (segment history rows are keyed `segment:<key>`).
- Flag and segment creation, environment copy and change approval/rejection honour `Idempotency-Key`: a repeat with the same key (per API key and caller — the console's `X-Actor` counts — for 24 h) replays the first 2xx answer with `Idempotent-Replayed: true`; another body is `409 IDEMPOTENCY_MISMATCH`.

## Examples

Scenario walkthroughs for every feature live in [examples/](examples/README.md).

## Configuration

All settings come from environment variables and are validated at startup. See [.env.example](.env.example). Required: `FLAGS_API_KEYS`.

`TRUSTED_PROXIES` (default empty) lists the reverse proxies whose `X-Forwarded-*` headers count: addresses and CIDR ranges, IPv4 and IPv6, comma separated, no host names. From a listed peer the client is the first address in `X-Forwarded-For`, from the right, that is not listed; the forwarding headers of any other peer are ignored and its socket address counts, so the service may be reachable directly and through a proxy. Behind atc-gateway list the address the gateway connects from (`127.0.0.1,::1` on one host, the container's fixed address in a Compose network), nothing in front of it, and never a range clients connect from. An unusable entry, or a leftover `TRUST_PROXY` or `TRUST_PROXY_HOPS`, stops the start.

Approvals: `APPROVAL_TTL_HOURS` (default `72`) is how long a pending change request waits for a decision before it expires (status `expired`, swept every minute and checked at decision time); `APPROVER_ROLE` (default `admin`, one of `read`, `write`, `readwrite`, `admin`) is the role a key, and a console-signed person, needs to approve. `STALE_AFTER_DAYS` (default `30`) is the window after which an un-evaluated or fully-on flag is reported stale.

Shutdown budget: `AUDIT_DRAIN_MS` (default `5000`; `30s` and the other duration forms are accepted) is how long the audit backlog may keep being delivered after SIGTERM. The force-exit budget is `WEBHOOK_OUT_TIMEOUT_MS` (5 000 when events are off) + `AUDIT_DRAIN_MS` + 5 000 = 15 000 ms by default; PM2's `kill_timeout` in `ecosystem.config.cjs` is 20 000 ms and must stay above it. See [docs/READINESS.md](docs/READINESS.md).

## Security notes

- API keys compared in constant time; per-key rate limit; read/write roles; environment scoping enforced on every endpoint that names an environment, and on what flag objects, history, change requests, segment use, stats and metrics reveal. What applies to every environment (creating, archiving, reshuffling or deleting a flag, its prerequisites, segments, and deciding such a change) needs an unscoped key.
- Two-person rule: in `PROTECTED_ENVS` (e.g. `prod`) a state change or a copy onto it is stored as a request (`202`); a different actor with `APPROVER_ROLE` approves it (`403 APPROVER_ROLE_REQUIRED` below that role), and a request whose environment (or, for a copy, source environment) changed meanwhile, or in which a segment its rules reference matches something else by now, is closed as stale; a copy applies the source as snapshotted at request time. Actors are API key ids, or `<key>/<person>` for keys in `ACTOR_KEYS`, which must send `X-Actor` on every write (`400 ACTOR_REQUIRED` without it; the console always does) together with `X-Actor-Signature` (`t=<ms>[,r=<role>],v1=<hex>`, HMAC-SHA256 of the lines `atc-actor`, `atc-flags`, person, key id, timestamp and role (empty when none) under the shared `ACTOR_SIGNING_KEY`, good for five minutes; `403 ACTOR_SIGNATURE_INVALID` otherwise), so the console key alone cannot name anyone; the same person through two such keys is still one person. When the signature carries the person's role, approving needs that role to satisfy `APPROVER_ROLE` too: a console viewer cannot approve through the console's admin key. Approval applies the change and records the decision in one transaction; a stale request is closed with a history row; a request nobody decides within `APPROVAL_TTL_HOURS` expires (`expired`, `409 CHANGE_EXPIRED` on a late decision). A new flag never starts enabled in a protected environment, and archiving, reshuffling, changing the prerequisites of or deleting a flag (which touch every environment) are reviewed the same way (`202`, kind `flag`) and make pending requests of that flag stale; a body that mixes them with `description`/`tags` is refused (`400`), only descriptions and tags change at once. Deleting a flag closes its pending requests. Decided requests are purged after `HISTORY_RETENTION_DAYS`.
- Segments are shared by every environment, so under `PROTECTED_ENVS` a rule change to a segment that any flag rule references is reviewed like a flag-level change (`202`, kind `segment`, pinned to the segment's version so any edit meanwhile makes it stale); a second person with `APPROVER_ROLE` applies it. Descriptions and unreferenced segments change at once; deleting a referenced segment is always refused (`409 SEGMENT_IN_USE`). Segment writes need unscoped `write` keys and are in history and the audit log.
- Values are validated against the flag's kind and capped at `MAX_VALUE_BYTES`; rule lists are bounded; unknown fields rejected; bodies capped at `BODY_LIMIT`.
- No secrets belong here: every read key can see every value in its environments. Settings are configuration, not credentials.
- Every write is attributed to the key that made it and kept in history.
- `Cache-Control: no-store` on every response except the snapshot (`must-revalidate` with a strong ETag); `X-Content-Type-Options: nosniff`.
- Container runs as the unprivileged `node` user.

## Code layout

Class-based; dependencies are injected through constructors, `src/application.js` is the composition root.

| Class | File | Role |
|---|---|---|
| `Application` | `src/application.js` | Wiring, startup, graceful shutdown |
| `Config` | `src/config.js` | Validated environment, key roles and scopes |
| `Database` | `src/db.js` | SQLite connection, migrations, transactions |
| `FlagStore`, `SegmentStore`, `HistoryStore` | `src/store/` | Flags, states, environment versions, stale tracking, segments, change log |
| `FlagService` | `src/domain/flag-service.js` | Lifecycle, states, prerequisites, evaluation with a version-keyed cache, snapshots, stale keys |
| `SegmentService` | `src/domain/segment-service.js` | Segment lifecycle, reference checks |
| `ChangeRequests`, `ActorToken` | `src/domain/` | Two-person rule, approval expiry, signed actor (and role) tokens |
| `Evaluator` | `src/domain/evaluator.js` | Decision order, rollout and variation buckets, segment matching |
| `ValueCheck`, `FlagError` | `src/domain/` | Kind, rule, segment, variation and prerequisite validation, errors |
| `FlagsApi`, `ApiKeyAuth`, `Schemas`, `Views` | `src/http/` | Fastify routes, roles and scopes, shapes |
| `Maintenance` | `src/maintenance.js` | Hourly history and decided-change retention, approval expiry sweep every minute |

## Out of scope by design

- Multivariate experiments with metrics: a `string` flag serves the variant; measure in your analytics.
- Scheduled changes ("enable at 09:00"): the [atc-scheduler](https://github.com/alitalipcalikoglu/atc-scheduler) service calls `PATCH …/envs/:env` at the right time; see its `examples/flags-scheduled-change.md`.
- Per-subscriber delivery of changes: the service publishes `flag.changed` to atc-webhook-out, which owns subscriptions, signing and retries. Polling the snapshot with `If-None-Match` stays the cheapest way for an SDK.
- Numeric or regex conditions in rules: bucket values into strings on the application side.
- Per-flag permissions inside one environment: use separate environments or separate instances.

## Events

With `WEBHOOK_OUT_URL` set, every flag or environment change publishes `flag.changed` (key, env, action, actor; never values) and every segment change `segment.changed`. Best effort; see [examples/events.md](examples/events.md).

## Audit events

With `AUDIT_URL` and `AUDIT_API_KEY` set, every completed write request is forwarded to the audit service as one event (`success`, or `denied` on 403) with the calling key as actor (for a key in `ACTOR_KEYS` the proven person, as `admin`, with the key id in `meta.via`), the affected entity as target, client IP, user agent and request id. Events are buffered and sent in batches; the audit service being down never fails a request. Actions: see [examples/audit-events.md](examples/audit-events.md).

## Scaling model

**B — single-node stateful.** One process owns one SQLite file (`ecosystem.config.cjs` pins `instances: 1`). Beyond the database
itself, `FlagService` keeps a per-process evaluation cache and per-process evaluation counters
(the source of `/metrics` and `/v1/stats`), so two instances against the same `DB_PATH` would serve
correct data but disagree with each other on stats — this topology is not tested or supported. See
[docs/READINESS.md](docs/READINESS.md) for the full contract.

## Observability

Requests are logged with `reqId` (accepts or generates `X-Request-Id`) and `traceId`/`spanId` (a
trusted inbound `traceparent`, gated on `TRUSTED_PROXIES`, continues the caller's trace with a fresh
span-id for this hop; see [OBSERVABILITY.md](../atc-stack/docs/OBSERVABILITY.md)). `/health` is a static check; `/ready` pings the database, cached for
10s, and never mutates state. See [docs/READINESS.md](docs/READINESS.md) for the full contract.

Event publishing is observable as `events_publish_enabled`, `events_publish_total{result="published|sent|dropped|failed"}` and `events_publish_pending`.

Audit forwarding is observable too: `audit_forward_enabled`, `audit_forward_events_total{result="recorded|sent|dropped|failed"}`, `audit_forward_pending` and `audit_forward_refused_status` (the HTTP status with which the audit service currently refuses this one, for example 401 for a wrong key; 0 = none). A rising `dropped`, a `pending` that does not drain or a non-zero `refused_status` means audit events are being lost or delayed; alert on it.

## Backup / restore

The only state to protect is the SQLite file at `DB_PATH` (default `./data/flags.db`, plus its WAL
sidecars while running) — configuration is environment variables, not data. Use `stack backup`/
`stack restore` from the workspace root (see `atc-stack/docs/UPGRADE.md`) to snapshot and restore this
consistently alongside the rest of the stack. On every start, before applying a pending migration
to an existing database, the service itself also snapshots the file to
`DB_PATH.pre-v<N>-<timestamp>` (directory overridable with `DB_BACKUP_DIR`) — a manual last resort
if `stack restore` is unavailable.

**Rollback limitations:** none of the migrations are reversible; to roll back, restore the
pre-migration copy (or a `stack backup` snapshot taken before the upgrade) and run the previous
version of this service against it. See [docs/READINESS.md](docs/READINESS.md) for the full
contract.

## License

MIT, see [LICENSE](LICENSE).
