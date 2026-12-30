import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { ACTOR_SIGNING_KEY, RW_KEY, actorHeaders, bearer, buildApp } from './helpers.js';

const DEV_KEY = 'd'.repeat(40);
const PROD_ADMIN = 'q'.repeat(40);
const KEYS = `console:${RW_KEY}:admin,devrw:${DEV_KEY}:readwrite:dev,prodadmin:${PROD_ADMIN}:admin:prod`;

/** @param {import('fastify').FastifyInstance} app */
const caller = (app) => (/** @type {string} */ method, /** @type {string} */ url, /** @type {any} */ payload = undefined, person = 'ada') => app.inject({ method: /** @type {any} */ (method), url, payload, headers: { ...bearer(RW_KEY), ...actorHeaders(person) } });
/** @param {import('fastify').FastifyInstance} app @param {string} secret */
const keyed = (app, secret) => (/** @type {string} */ method, /** @type {string} */ url, /** @type {any} */ payload = undefined) => app.inject({ method: /** @type {any} */ (method), url, payload, headers: bearer(secret) });
const beta = (/** @type {string} */ user) => [{ id: 'who', match: { userIds: [user] } }];

test('two-person rule: a pending change is stale once a segment its rules reference matches something else', async (t) => {
  const { app } = await buildApp({ PROTECTED_ENVS: 'prod', ACTOR_KEYS: 'console', ACTOR_SIGNING_KEY });
  t.after(() => app.close());
  const call = caller(app);
  await call('POST', '/v1/flags', { key: 'f.one', kind: 'boolean' });
  await call('POST', '/v1/segments', { key: 'beta', rules: beta('u1') });
  const rules = [{ id: 'b', segment: 'beta', value: true }];
  const request = async () => (await call('PATCH', '/v1/flags/f.one/envs/prod', { enabled: true, rules })).json().change.id;
  const approve = async (/** @type {string} */ id) => { const r = await call('POST', `/v1/changes/${id}/approve`, {}, 'grace'); return r.json().error?.code ?? r.statusCode; };

  // Nothing references the segment yet, so its rules change without review, by the requester alone.
  let id = await request();
  assert.equal((await call('PATCH', '/v1/segments/beta', { rules: beta('mallory') })).statusCode, 200);
  assert.equal(await approve(id), 'CHANGE_STALE');
  assert.equal((await call('GET', '/v1/flags/f.one/envs/prod')).json().state.enabled, false);
  assert.match((await call('GET', '/v1/changes?status=rejected')).json().items[0].note, /segment "beta" changed/);

  // Deleted and created again it is back at version 1: the pin compares what it matches, not a counter.
  id = await request();
  await call('DELETE', '/v1/segments/beta');
  assert.equal((await call('POST', '/v1/segments', { key: 'beta', rules: beta('eve') })).statusCode, 201);
  assert.equal(await approve(id), 'CHANGE_STALE');
  id = await request();
  await call('DELETE', '/v1/segments/beta');
  assert.equal(await approve(id), 'CHANGE_STALE', 'a segment that is gone');

  // A copy brings the source's rules along, segments included.
  await call('POST', '/v1/segments', { key: 'beta', rules: beta('u1') });
  await call('PATCH', '/v1/flags/f.one/envs/staging', { enabled: true, rules });
  id = (await call('POST', '/v1/flags/f.one/envs/staging/copy', { to: 'prod' })).json().change.id;
  const segment = (await call('PATCH', '/v1/segments/beta', { rules: beta('u2') })).json().change.id;
  assert.equal(await approve(segment), 200);
  assert.equal(await approve(id), 'CHANGE_STALE');

  // Unchanged, or with only its description edited, the request is applied.
  id = await request();
  await call('PATCH', '/v1/segments/beta', { description: 'testers' });
  assert.equal(await approve(id), 200);
});

test('scope: history, changes, stats, metrics and segment use show an environment-scoped key its own environments only', async (t) => {
  const { app } = await buildApp({ PROTECTED_ENVS: 'prod', ACTOR_KEYS: 'console', ACTOR_SIGNING_KEY, FLAGS_API_KEYS: KEYS });
  t.after(() => app.close());
  const call = caller(app);
  const dev = keyed(app, DEV_KEY);
  await call('POST', '/v1/segments', { key: 'beta', rules: beta('u1') });
  await call('POST', '/v1/flags', { key: 'f.one', kind: 'string', enabled: true });
  await call('PATCH', '/v1/flags/f.one/envs/dev', { value: 'in-dev' });
  await call('PATCH', '/v1/flags/f.one/envs/staging', { value: 'staging-secret', rules: [{ id: 'b', segment: 'beta', value: 'x' }] });
  await call('PATCH', '/v1/flags/f.one/envs/prod', { value: 'prod-secret' });
  await call('POST', '/v1/flags/f.one/envs/staging/copy', { to: 'prod' });

  for (const url of ['/v1/history', '/v1/flags/f.one/history']) {
    const res = await dev('GET', url);
    assert.doesNotMatch(res.body, /secret|staging|prod/, url);
    assert.deepEqual([...new Set(res.json().items.map((/** @type {any} */ h) => h.env))], ['dev', null], url);
    assert.deepEqual(res.json().items.find((/** @type {any} */ h) => h.action === 'flag.create').after.enabledIn, ['dev']);
    const first = (await dev('GET', `${url}?limit=1`)).json();
    assert.deepEqual([first.items[0].env, (await dev('GET', `${url}?limit=1&cursor=${first.nextCursor}`)).json().items[0].env], ['dev', null], 'pages hold visible rows only');
    assert.match((await call('GET', url)).body, /prod-secret/, 'an unscoped key sees all');
  }
  // A copy request carries the source's state: with prod alone in scope it is not shown.
  const prod = keyed(app, PROD_ADMIN);
  for (const url of ['/v1/changes', '/v1/history']) assert.doesNotMatch((await prod('GET', url)).body, /staging-secret/, url);
  assert.equal((await prod('GET', '/v1/changes')).json().items.length, 1);
  const pending = async (/** @type {any} */ as) => [(await as('GET', '/v1/stats')).json().changes.pending, Number(/flags_changes_pending (\d+)/.exec((await as('GET', '/metrics')).body)?.[1])];
  assert.deepEqual([await pending(dev), await pending(prod), await pending(call)], [[0, 0], [1, 1], [2, 2]]);
  const metrics = (await dev('GET', '/metrics')).body;
  assert.match(metrics, /flags_env_version\{env="dev"\}/);
  assert.doesNotMatch(metrics, /env="(staging|prod)"/);
  assert.deepEqual([(await dev('GET', '/v1/segments/beta')).json().segment.usedBy, (await dev('GET', '/v1/segments')).json().items[0].usedBy, (await call('GET', '/v1/segments/beta')).json().segment.usedBy], [[], [], ['f.one']]);
});

test('scope: what applies to every environment is refused for an environment-scoped key, as DELETE is', async (t) => {
  for (const protectedEnvs of ['', 'prod']) {
    const { app } = await buildApp({ PROTECTED_ENVS: protectedEnvs, ACTOR_KEYS: 'console', ACTOR_SIGNING_KEY, FLAGS_API_KEYS: KEYS });
    t.after(() => app.close());
    const call = caller(app);
    await call('POST', '/v1/flags', { key: 'f.one', kind: 'boolean' });
    await call('POST', '/v1/flags', { key: 'f.two', kind: 'boolean' });
    for (const secret of [DEV_KEY, PROD_ADMIN]) {
      const as = keyed(app, secret);
      for (const patch of [{ archived: true }, { archived: false }, { reshuffle: true }, { prerequisites: [{ flagKey: 'f.two' }] }]) {
        const res = await as('PATCH', '/v1/flags/f.one', patch);
        assert.deepEqual([res.statusCode, res.json().error?.code], [403, 'FORBIDDEN'], JSON.stringify(patch));
      }
      assert.equal((await as('POST', '/v1/flags', { key: 'f.new', kind: 'boolean', enabled: true })).statusCode, 403);
      assert.equal((await as('PATCH', '/v1/flags/f.one', { description: 'text' })).statusCode, 200, 'a description serves nobody anything');
    }
    if (!protectedEnvs) continue;
    // Neither may a scoped key decide such a change, though it is filed under an environment it has.
    await call('PATCH', '/v1/flags/f.two/envs/dev', { rules: [{ id: 'b', match: { userIds: ['u'] }, value: true }] });
    const archive = (await call('PATCH', '/v1/flags/f.one', { archived: true })).json().change.id;
    await call('POST', '/v1/segments', { key: 'beta', rules: beta('u1') });
    await call('PATCH', '/v1/flags/f.two/envs/dev', { rules: [{ id: 'b', segment: 'beta', value: true }] });
    const segment = (await call('PATCH', '/v1/segments/beta', { rules: beta('u2') })).json().change.id;
    for (const id of [archive, segment]) for (const verb of ['approve', 'reject']) assert.equal((await keyed(app, PROD_ADMIN)('POST', `/v1/changes/${id}/${verb}`, {})).statusCode, 403, verb);
  }
});

test('actor: every write of an ACTOR_KEYS key needs a proven person, who is also the actor of the audit event', async (t) => {
  /** @type {any[]} */ const events = [];
  const audit = /** @type {AuditClient} */ (/** @type {unknown} */ ({ enabled: true, record: (/** @type {any} */ e) => events.push(e) }));
  const { app } = await buildApp({ ACTOR_KEYS: 'console', ACTOR_SIGNING_KEY }, { audit });
  t.after(() => app.close());
  for (const [method, url] of [['POST', '/v1/flags'], ['PATCH', '/v1/flags/x'], ['DELETE', '/v1/flags/x'], ['POST', '/v1/evaluate']]) {
    const res = await app.inject({ method: /** @type {any} */ (method), url, headers: bearer(RW_KEY), payload: {} });
    assert.deepEqual([res.statusCode, res.json().error.code], [400, 'ACTOR_REQUIRED'], url);
  }
  assert.equal((await app.inject({ url: '/v1/flags', headers: bearer(RW_KEY) })).statusCode, 200, 'reads are nobody\'s');
  events.length = 0;
  await caller(app)('POST', '/v1/flags', { key: 'f.one', kind: 'boolean' });
  assert.deepEqual([events[0].actor, events[0].meta.via], [{ type: 'admin', id: 'ada' }, 'console']);
});
