# Operations

## Probes

```bash
curl -s $FLAGS/health   # {"status":"ok"}
curl -s $FLAGS/ready    # {"status":"ok"} when SQLite answers; 503 otherwise (cached 10 s)
```

## Metrics

```bash
fcurl $FLAGS/metrics
```

```
flags_total{state="active"} 42
flags_total{state="archived"} 7
flags_stale_total 3
flags_segments_total 4
flags_changes_pending 1
flags_enabled{env="prod"} 30
flags_env_version{env="prod"} 913
flags_evaluations_total{env="prod"} 188120
flags_process_uptime_seconds 86400
```

`flags_stale_total` is the number of active flags nobody evaluated, or that have been fully on everywhere, for `STALE_AFTER_DAYS` (see [stale-flags.md](stale-flags.md)); `flags_changes_pending` is the approval queue. `flags_evaluations_total` counts evaluation requests (not flags) over the lifetime of the database: kept in memory and written every 10 seconds and at shutdown, so a crash loses at most 10 seconds and a restart does not reset the counter.

## Environment

Required: `FLAGS_API_KEYS`. `FLAGS_ENVIRONMENTS` defaults to `dev,staging,prod`. Full list: [.env.example](../.env.example).

Adding an environment later: append it to `FLAGS_ENVIRONMENTS` and restart. At that start every existing flag gets a state there: disabled, with the defaults of its kind (`false`, `""`, `0` or `null`; not the values it has elsewhere), recorded in the history as `env.create` by `system`, and the log says how many. Then bring over what you want:

```bash
curl -s -X POST -H "Authorization: Bearer $KEY" -H 'content-type: application/json' $FLAGS/v1/flags/checkout.new/envs/staging/copy -d '{"to":"preview"}'
```

Until it is copied or changed, evaluation there answers the default with reason `disabled`. API keys with an environment scope need the new name in their list to see it. Removing an environment from the list hides it; its states stay in the database and are back, as they were, when it is added again (flags created meanwhile get a disabled state).

## Process manager

```bash
cp .env.example .env && $EDITOR .env
npm ci --omit=dev
pm2 start ecosystem.config.cjs
pm2 save && pm2 startup
pm2 reload flags
```

`kill_timeout` is 35 s; SIGTERM stops accepting connections, finishes in-flight requests, closes the database.

## Docker

```bash
docker build -t atc-flags .
docker run -d -p 3007:3007 -v atc-flags-data:/data --env-file .env atc-flags
```

## Logs

JSON lines. `Authorization` is redacted. Evaluation requests log at `info` like any request; on a busy instance set `LOG_LEVEL=warn`.

## Backups

```bash
sqlite3 data/flags.db ".backup 'flags-$(date +%F).db'"
```

The database holds every state and the full history; there is nothing else to back up.

## Failure mode for applications

Applications must treat the service as optional: cache the last answer (or snapshot) and fall back to a safe default when it is unreachable. The examples' clients do that. Never block a request on the flag service.
