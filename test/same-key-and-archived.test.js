import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FlagError } from '../src/domain/errors.js';
import { OPS_KEY, RW_KEY, bearer, buildApp, testService } from './helpers.js';

const RULES = [{ id: 'a', match: { userIds: ['u1'] } }];

/** A flag and a segment that share the key `beta`; the segment is used by a rule of `other`. @param {import('node:test').TestContext} t */
async function sameKey(t) {
  const { app, changes, history } = await buildApp({ PROTECTED_ENVS: 'prod' });
  t.after(() => app.close());
  const call = (/** @type {string} */ method, /** @type {string} */ url, /** @type {any} */ payload = undefined, key = RW_KEY) => app.inject({ method: /** @type {any} */ (method), url, payload, headers: bearer(key) });
  for (const key of ['beta', 'other']) assert.equal((await call('POST', '/v1/flags', { key, kind: 'boolean' })).statusCode, 201);
  assert.equal((await call('POST', '/v1/segments', { key: 'beta', rules: RULES })).statusCode, 201);
  assert.equal((await call('PATCH', '/v1/flags/other/envs/staging', { rules: [{ id: 'b', segment: 'beta', value: true }] })).statusCode, 200);
  const segment = async () => { const r = await call('PATCH', '/v1/segments/beta', { rules: [{ id: 'a', match: { userIds: ['u2'] } }] }, OPS_KEY); assert.equal(r.statusCode, 202, r.body); return r.json().change.id; };
  const flag = async () => { const r = await call('PATCH', '/v1/flags/beta', { reshuffle: true }, OPS_KEY); assert.equal(r.statusCode, 202, r.body); return r.json().change.id; };
  return { app, changes, history, call, segment, flag };
}

test('changes of a flag and of a segment with the same key are listed apart', async (t) => {
  const { call, segment, flag } = await sameKey(t);
  const s = await segment();
  const f = await flag();
  const list = async (/** @type {string} */ q) => (await call('GET', `/v1/changes?${q}`)).json().items.map((/** @type {any} */ c) => c.id);
  assert.deepEqual(await list('key=beta'), [f]);
  assert.deepEqual(await list('segment=beta'), [s]);
  assert.deepEqual((await list('status=pending')).sort(), [f, s].sort());
});

test('deleting a flag leaves the pending change of the segment with the same key open', async (t) => {
  const { call, segment, flag, changes } = await sameKey(t);
  const s = await segment();
  const f = await flag();
  const del = (await call('DELETE', '/v1/flags/beta', undefined, OPS_KEY)).json().change.id;
  assert.equal((await call('POST', `/v1/changes/${del}/approve`, {})).statusCode, 200);
  assert.deepEqual([changes.get(f).status, changes.get(s).status], ['rejected', 'pending']);
  assert.equal((await call('POST', `/v1/changes/${s}/approve`, {})).statusCode, 200);
});

test('rejected and expired segment changes are logged in the history of the segment, not of the flag', async (t) => {
  const { call, segment, changes, history } = await sameKey(t);
  const a = await segment();
  await call('POST', `/v1/changes/${a}/reject`, { note: 'no' });
  await segment();
  assert.equal(changes.expire(Date.now() + 100 * 3_600_000), 1);
  const actions = (/** @type {string} */ key) => history.list(key, { limit: 50 }).map((h) => h.action).filter((x) => x.startsWith('change.'));
  assert.deepEqual(actions('beta'), []);
  assert.deepEqual(actions('segment:beta'), ['change.expired', 'change.requested', 'change.rejected', 'change.requested']);
});

test('deleting a segment closes its pending change, which must not reach a later segment of the same key', async (t) => {
  const { call, segment, flag, changes } = await sameKey(t);
  const s = await segment();
  const f = await flag();
  assert.equal((await call('DELETE', '/v1/segments/beta')).statusCode, 409, 'still referenced');
  assert.equal(changes.get(s).status, 'pending', 'a refused delete closes nothing');
  await call('PATCH', '/v1/flags/other/envs/staging', { rules: [] });
  assert.equal((await call('DELETE', '/v1/segments/beta')).statusCode, 204);
  await call('POST', '/v1/segments', { key: 'beta', rules: RULES });
  assert.deepEqual([changes.get(s).status, changes.get(s).note, changes.get(f).status], ['rejected', 'segment deleted', 'pending']);
  assert.equal((await call('POST', `/v1/changes/${s}/approve`, {})).statusCode, 409);
  assert.deepEqual((await call('GET', '/v1/segments/beta')).json().segment.rules, RULES);
});

test('an archived flag is refused as a prerequisite: on create, on update, and when a dependent is restored', () => {
  const { service, flags } = testService();
  for (const key of ['base', 'child', 'late']) service.create({ key, kind: 'boolean' }, 'k');
  service.update('late', { prerequisites: [{ flagKey: 'base' }], archived: true }, 'k');
  const refused = (/** @type {() => unknown} */ fn) => assert.throws(fn, (e) => e instanceof FlagError && e.code === 'INVALID_VALUE' && /"base" is archived/.test(e.message));
  // As a database from before the check may hold it.
  flags.updateFlag({ ...service.get('base'), archived: 1 });
  refused(() => service.create({ key: 'fresh', kind: 'boolean', prerequisites: [{ flagKey: 'base' }] }, 'k'));
  refused(() => service.update('child', { prerequisites: [{ flagKey: 'base' }] }, 'k'));
  refused(() => service.update('late', { archived: false }, 'k'));
  assert.equal(service.update('late', { archived: false, prerequisites: [] }, 'k').archived, 0);
  service.update('base', { archived: false }, 'k');
  service.update('child', { prerequisites: [{ flagKey: 'base' }] }, 'k');
});
