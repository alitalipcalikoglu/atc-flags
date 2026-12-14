import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Cursor } from '@atc-web/atc-service-core/pagination';
import { Maintenance } from '../src/maintenance.js';
import { ACTOR_SIGNING_KEY, OPS_KEY, RW_KEY, actorHeaders, bearer, buildApp, testService } from './helpers.js';

const json = (/** @type {import('light-my-request').Response} */ r) => JSON.parse(r.body);
const HOUR = 3_600_000;
const DAY = 86_400_000;

test('approval expiry: pending requests lapse after APPROVAL_TTL_HOURS, by sweep or at decision time', async (t) => {
  const { app, changes, history } = await buildApp({ PROTECTED_ENVS: 'prod', ACTOR_KEYS: 'console', ACTOR_SIGNING_KEY, APPROVAL_TTL_HOURS: '2' });
  t.after(() => app.close());
  const as = (/** @type {string} */ person) => ({ ...bearer(RW_KEY), ...actorHeaders(person), 'content-type': 'application/json' });
  const call = (/** @type {string} */ method, /** @type {string} */ url, /** @type {any} */ payload = undefined, person = 'ada') => app.inject({ method: /** @type {any} */ (method), url, payload, headers: as(person) });
  assert.equal((await call('POST', '/v1/flags', { key: 'pay.v2', kind: 'boolean' })).statusCode, 201);
  const list = json(await call('GET', '/v1/changes'));
  assert.deepEqual([list.approvalTtlHours, list.approverRole], [2, 'admin']);
  let res = await call('PATCH', '/v1/flags/pay.v2/envs/prod', { enabled: true });
  const first = json(res).change;
  assert.equal(new Date(first.expiresAt).getTime() - new Date(first.requestedAt).getTime(), 2 * HOUR);
  // the sweep closes lapsed requests with a history row
  const requestedAt = new Date(first.requestedAt).getTime();
  assert.equal(changes.expire(requestedAt + HOUR), 0, 'not yet');
  assert.equal(changes.expire(requestedAt + 2 * HOUR), 1);
  res = await call('GET', `/v1/changes?status=expired`);
  assert.deepEqual([json(res).items.length, json(res).items[0].status, json(res).items[0].decidedBy], [1, 'expired', null]);
  assert.match(json(res).items[0].note, /^expired:/);
  assert.ok(history.list('pay.v2', { limit: 10 }).some((h) => h.action === 'change.expired'));
  res = await call('POST', `/v1/changes/${first.id}/approve`, {}, 'grace');
  assert.deepEqual([res.statusCode, json(res).error.code], [409, 'CHANGE_CLOSED']);
  // a lapsed request nobody swept yet is refused (and closed) when someone tries to decide it
  const second = json(await call('PATCH', '/v1/flags/pay.v2/envs/prod', { enabled: true })).change;
  const row = changes.get(second.id);
  res = await app.inject({ method: 'POST', url: `/v1/changes/${second.id}/approve`, headers: as('grace'), payload: {} });
  assert.equal(res.statusCode, 200, 'fresh: approved');
  const third = json(await call('PATCH', '/v1/flags/pay.v2/envs/prod', { percentage: 50 })).change;
  assert.throws(() => changes.approve(third.id, 'console/grace', changes.expiresAt(changes.get(third.id)) + 1), (/** @type {any} */ e) => e.code === 'CHANGE_EXPIRED');
  assert.equal(changes.get(third.id).status, 'expired');
  assert.throws(() => changes.reject(third.id, 'console/ada', null), (/** @type {any} */ e) => e.code === 'CHANGE_CLOSED');
  assert.equal(Number(row.expires_at), Number(row.requested_at) + 2 * HOUR);
  // the maintenance sweep runs the expiry and tolerates failures
  const m = new Maintenance({ history, changes, log: /** @type {any} */ ({ info() {}, error() {} }), options: { historyRetentionDays: 365 } });
  const fourth = json(await call('PATCH', '/v1/flags/pay.v2/envs/prod', { percentage: 60 })).change;
  assert.equal(m.sweep(new Date(fourth.expiresAt).getTime()), 1);
  assert.equal(m.sweep(), 0);
  // rows older than the column (no expires_at) lapse ttl after their request time
  const db = changes.db;
  db.prepare("INSERT INTO changes (id, flag_key, env, kind, payload, base_updated, status, requested_by, requested_at) VALUES ('chg_old000000000000000000', 'pay.v2', 'prod', 'update', '{}', 1, 'pending', 'console/ada', ?)").run(Date.now() - 3 * HOUR);
  assert.equal(changes.expiresAt(changes.get('chg_old000000000000000000')), Number(changes.get('chg_old000000000000000000').requested_at) + 2 * HOUR);
  assert.equal(changes.expire(), 1);
});

test('approver role: APPROVER_ROLE gates the key and the signed person; the default is admin', async (t) => {
  const { app } = await buildApp({ PROTECTED_ENVS: 'prod', ACTOR_KEYS: 'console', ACTOR_SIGNING_KEY, APPROVER_ROLE: 'readwrite' });
  t.after(() => app.close());
  const as = (/** @type {string} */ person, /** @type {[string, string, string]} */ [key, keyId, role] = [RW_KEY, 'console', 'admin']) => ({ ...bearer(key), ...(keyId === 'console' ? actorHeaders(person, keyId, Date.now(), role) : {}), 'content-type': 'application/json' });
  assert.equal((await app.inject({ method: 'POST', url: '/v1/flags', payload: { key: 'f.one', kind: 'boolean' }, headers: as('ada') })).statusCode, 201);
  const change = json(await app.inject({ method: 'PATCH', url: '/v1/flags/f.one/envs/prod', payload: { enabled: true }, headers: as('ada') })).change;
  let res = await app.inject({ method: 'POST', url: `/v1/changes/${change.id}/approve`, headers: as('grace', [RW_KEY, 'console', 'viewer']), payload: {} });
  assert.deepEqual([res.statusCode, json(res).error.code], [403, 'APPROVER_ROLE_REQUIRED'], 'a viewer through the admin key');
  res = await app.inject({ method: 'POST', url: `/v1/changes/${change.id}/approve`, headers: as('grace', [OPS_KEY, 'ops', '']), payload: {} });
  assert.equal(res.statusCode, 200, 'a readwrite key satisfies APPROVER_ROLE=readwrite');
  assert.equal(json(res).change.decidedBy, 'ops');
});

test('stale flags: not evaluated or fully on for STALE_AFTER_DAYS; list filter, field, stats and metric', async (t) => {
  const { service, flags, db } = testService({ STALE_AFTER_DAYS: '7' });
  const now = Date.now();
  const old = now - 30 * DAY;
  service.create({ key: 'old.unused', kind: 'boolean' }, 'k', old);
  service.create({ key: 'old.used', kind: 'boolean' }, 'k', old);
  service.create({ key: 'old.fully-on', kind: 'boolean', enabled: true }, 'k', old);
  service.create({ key: 'old.partial', kind: 'boolean', enabled: true }, 'k', old);
  service.updateEnv('old.partial', 'prod', { percentage: 50 }, 'k', old);
  service.create({ key: 'fresh', kind: 'boolean' }, 'k', now);
  service.create({ key: 'old.archived', kind: 'boolean' }, 'k', old);
  service.update('old.archived', { archived: true }, 'k', old);
  // old.used, old.partial and old.fully-on were evaluated recently; old.fully-on is still stale because it is on at 100 % everywhere since long ago
  service.evaluate('dev', { userId: 'u' }, ['old.used', 'old.fully-on', 'old.partial'], now - DAY);
  assert.deepEqual([...service.staleKeys(now)], ['old.fully-on', 'old.unused'], 'before the flush the in-memory times count');
  service.flushEvaluations();
  assert.equal(Number(/** @type {any} */ (db.prepare('SELECT last_at FROM flag_evals WHERE key = ?').get('old.used')).last_at), now - DAY);
  assert.deepEqual([...service.staleKeys(now)], ['old.fully-on', 'old.unused']);
  assert.deepEqual(service.list({ stale: true }, { limit: 10 }, now).items.map((f) => f.key), ['old.fully-on', 'old.unused']);
  assert.deepEqual(service.list({ stale: true, archived: false }, { limit: 1 }, now).nextCursor, Cursor.encode({ key: 'old.fully-on' }));
  // a snapshot counts as an evaluation of every flag in the environment
  service.snapshot('dev', now);
  service.flushEvaluations();
  assert.deepEqual([...service.staleKeys(now)], ['old.fully-on'], 'fully on everywhere stays stale however often it is read');
  service.updateEnv('old.fully-on', 'dev', { percentage: 90 }, 'k', now);
  assert.deepEqual([...service.staleKeys(now)], [], 'a recent change to a partial rollout clears it');
  assert.equal(flags.staleKeys(service.staleCutoff(now)).length, 0);
  // the HTTP surface
  const { app } = await buildApp({ STALE_AFTER_DAYS: '7' });
  t.after(() => app.close());
  const headers = bearer(RW_KEY);
  await app.inject({ method: 'POST', url: '/v1/flags', payload: { key: 'a.b', kind: 'boolean' }, headers });
  let res = await app.inject({ url: '/v1/flags?stale=true', headers });
  assert.deepEqual([res.statusCode, json(res).items.length], [200, 0], 'a new flag is never stale');
  res = await app.inject({ url: '/v1/flags/a.b', headers });
  assert.equal(json(res).flag.stale, false);
  res = await app.inject({ url: '/metrics', headers });
  assert.match(res.body, /flags_stale_total 0\n/);
  assert.equal(json(await app.inject({ url: '/v1/stats', headers })).flags.stale, 0);
  assert.equal((await app.inject({ url: '/v1/flags?stale=false', headers })).statusCode, 400, 'only stale=true is a filter');
});
