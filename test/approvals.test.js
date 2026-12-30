import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ActorToken } from '@atc-web/atc-service-core/actor';
import { ACTOR_SIGNING_KEY, RW_KEY, WRITE_KEY, actorHeaders, bearer, buildApp } from './helpers.js';

test('two-person rule: prod changes wait for another person; self-approval, stale and closed requests are refused', async (t) => {
  const { app } = await buildApp({ PROTECTED_ENVS: 'prod', ACTOR_KEYS: 'console,deployer', ACTOR_SIGNING_KEY });
  t.after(() => app.close());
  const as = (/** @type {string} */ person) => ({ ...bearer(RW_KEY), ...actorHeaders(person), 'content-type': 'application/json' });
  const call = (/** @type {string} */ method, /** @type {string} */ url, /** @type {any} */ payload = undefined, person = 'ada') => app.inject({ method: /** @type {any} */ (method), url, payload, headers: as(person) });
  assert.equal((await call('POST', '/v1/flags', { key: 'checkout.new', kind: 'boolean' })).statusCode, 201);
  // staging is not protected: applied at once
  assert.equal((await call('PATCH', '/v1/flags/checkout.new/envs/staging', { enabled: true })).statusCode, 200);
  // prod is protected: a request
  let res = await call('PATCH', '/v1/flags/checkout.new/envs/prod', { enabled: true, percentage: 10 });
  assert.equal(res.statusCode, 202, res.body);
  const req = res.json().change;
  assert.deepEqual([req.status, req.env, req.kind, req.payload.percentage], ['pending', 'prod', 'update', 10]);
  assert.equal((await call('GET', '/v1/flags/checkout.new/envs/prod')).json().state.enabled, false, 'nothing changed yet');
  assert.equal((await call('PATCH', '/v1/flags/checkout.new/envs/prod', { value: 'not a boolean' })).statusCode, 400, 'requests are validated up front');
  res = await call('POST', `/v1/changes/${req.id}/approve`, {}, 'ada');
  assert.deepEqual([res.statusCode, res.json().error.code], [403, 'SELF_APPROVAL']);
  res = await app.inject({ method: 'POST', url: `/v1/changes/${req.id}/approve`, headers: bearer(RW_KEY) });
  assert.deepEqual([res.statusCode, res.json().error.code], [400, 'ACTOR_REQUIRED'], 'an ACTOR_KEYS key cannot act nameless and so approve as "the key"');
  res = await app.inject({ method: 'POST', url: `/v1/changes/${req.id}/approve`, headers: { ...bearer(WRITE_KEY), ...actorHeaders('grace', 'deployer') } });
  assert.deepEqual([res.statusCode, res.json().error.code], [403, 'APPROVER_ROLE_REQUIRED'], 'a write key is below APPROVER_ROLE (admin by default)');
  res = await app.inject({ method: 'POST', url: `/v1/changes/${req.id}/approve`, headers: { ...bearer(RW_KEY), ...actorHeaders('grace', 'console', Date.now(), 'viewer') } });
  assert.deepEqual([res.statusCode, res.json().error.code], [403, 'APPROVER_ROLE_REQUIRED'], 'a signed role below APPROVER_ROLE is refused even through the admin key');
  res = await app.inject({ method: 'POST', url: `/v1/changes/${req.id}/approve`, headers: { ...bearer(RW_KEY), ...actorHeaders('ada', 'console', Date.now(), 'admin') } });
  assert.deepEqual([res.statusCode, res.json().error.code], [403, 'SELF_APPROVAL'], 'the same person with a signed admin role is still the requester');
  res = await call('POST', `/v1/changes/${req.id}/approve`, {}, 'grace');
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual([res.json().change.status, res.json().change.decidedBy, res.json().state.enabled, res.json().state.percentage], ['approved', 'console/grace', true, 10]);
  assert.equal((await call('POST', `/v1/changes/${req.id}/approve`, {}, 'grace')).json().error.code, 'CHANGE_CLOSED');
  // a copy into prod is a request too; a request whose environment changed meanwhile is stale
  const copy = (await call('POST', '/v1/flags/checkout.new/envs/staging/copy', { to: 'prod' })).json().change;
  const other = (await call('PATCH', '/v1/flags/checkout.new/envs/prod', { percentage: 50 })).json().change;
  assert.equal((await call('POST', `/v1/changes/${other.id}/approve`, {}, 'grace')).statusCode, 200);
  res = await call('POST', `/v1/changes/${copy.id}/approve`, {}, 'grace');
  assert.deepEqual([res.statusCode, res.json().error.code], [409, 'CHANGE_STALE']);
  // rejecting (or withdrawing one's own)
  const third = (await call('PATCH', '/v1/flags/checkout.new/envs/prod', { enabled: false })).json().change;
  res = await call('POST', `/v1/changes/${third.id}/reject`, { note: 'not now' }, 'ada');
  assert.deepEqual([res.json().change.status, res.json().change.note], ['rejected', 'not now']);
  res = await call('GET', '/v1/changes?status=pending');
  assert.deepEqual([res.json().items.length, res.json().protectedEnvs], [0, ['prod']]);
  const history = (await call('GET', '/v1/flags/checkout.new/history')).json().items.map((/** @type {any} */ h) => h.action);
  assert.ok(history.includes('change.requested') && history.includes('change.rejected'));

  // a copy applies the source as it was requested; a source changed after the request makes it stale
  await call('PATCH', '/v1/flags/checkout.new/envs/staging', { percentage: 30 });
  const snap = (await call('POST', '/v1/flags/checkout.new/envs/staging/copy', { to: 'prod' })).json().change;
  assert.deepEqual([snap.payload.from, snap.payload.state.percentage], ['staging', 30]);
  await call('PATCH', '/v1/flags/checkout.new/envs/staging', { percentage: 90 });
  res = await call('POST', `/v1/changes/${snap.id}/approve`, {}, 'grace');
  assert.deepEqual([res.statusCode, res.json().error.code], [409, 'CHANGE_STALE'], 'the source changed after the request');
  assert.notEqual((await call('GET', '/v1/flags/checkout.new/envs/prod')).json().state.percentage, 90, 'the unreviewed source state was not applied');
  const ok = (await call('POST', '/v1/flags/checkout.new/envs/staging/copy', { to: 'prod' })).json().change;
  res = await call('POST', `/v1/changes/${ok.id}/approve`, {}, 'grace');
  assert.deepEqual([res.statusCode, res.json().state.percentage], [200, 90], 'an unchanged source is applied as snapshotted');
});

test('two-person rule: the approver needs access to the source environment of a copy', async (t) => {
  const { app } = await buildApp({ PROTECTED_ENVS: 'prod', ACTOR_KEYS: 'console', ACTOR_SIGNING_KEY, FLAGS_API_KEYS: `console:${RW_KEY}:admin,prodonly:${'q'.repeat(40)}:admin:prod` });
  t.after(() => app.close());
  const h = { ...bearer(RW_KEY), ...actorHeaders('ada'), 'content-type': 'application/json' };
  await app.inject({ method: 'POST', url: '/v1/flags', payload: { key: 'f.one', kind: 'boolean' }, headers: h });
  const c = (await app.inject({ method: 'POST', url: '/v1/flags/f.one/envs/staging/copy', payload: { to: 'prod' }, headers: h })).json().change;
  const res = await app.inject({ method: 'POST', url: `/v1/changes/${c.id}/approve`, headers: bearer('q'.repeat(40)) });
  assert.equal(res.statusCode, 403, 'a key scoped to prod alone cannot approve a copy from staging');
});

test('Idempotency-Key: a retried approval replays; another person with the same key is never served it; change list pages', async (t) => {
  const { app } = await buildApp({ PROTECTED_ENVS: 'prod', ACTOR_KEYS: 'console', ACTOR_SIGNING_KEY });
  t.after(() => app.close());
  const as = (/** @type {string} */ person, /** @type {Record<string, string>} */ extra = {}) => ({ ...bearer(RW_KEY), ...actorHeaders(person), 'content-type': 'application/json', ...extra });
  await app.inject({ method: 'POST', url: '/v1/flags', payload: { key: 'f.one', kind: 'boolean' }, headers: as('ada') });
  for (const pct of [10, 20]) await app.inject({ method: 'PATCH', url: '/v1/flags/f.one/envs/prod', payload: { enabled: true, percentage: pct }, headers: as('ada') });
  const page1 = (await app.inject({ url: '/v1/changes?limit=1', headers: as('grace') })).json();
  assert.equal(page1.items.length, 1);
  assert.match(page1.items[0].id, /^chg_[0-9a-z]{6,12}[0-9a-f]{16}$/);
  const page2 = (await app.inject({ url: `/v1/changes?limit=1&cursor=${page1.nextCursor}`, headers: as('grace') })).json();
  assert.equal(page2.items.length, 1);
  assert.notEqual(page2.items[0].id, page1.items[0].id);
  assert.equal(page2.nextCursor, null);
  const id = page2.items[0].id;
  const h = as('grace', { 'idempotency-key': 'approve-key-1' });
  const first = await app.inject({ method: 'POST', url: `/v1/changes/${id}/approve`, headers: h, payload: {} });
  const again = await app.inject({ method: 'POST', url: `/v1/changes/${id}/approve`, headers: h, payload: {} });
  assert.deepEqual([first.statusCode, again.statusCode, again.headers['idempotent-replayed']], [200, 200, 'true']);
  const ada = await app.inject({ method: 'POST', url: `/v1/changes/${id}/approve`, headers: as('ada', { 'idempotency-key': 'approve-key-1' }), payload: {} });
  assert.equal(ada.headers['idempotent-replayed'], undefined);
  assert.notEqual(ada.statusCode, 200, 'runs for real: the requester cannot approve, and it is closed anyway');
});

test('two-person rule: creating a flag never starts it enabled in prod; archive, reshuffle and delete are reviewed changes', async (t) => {
  const { app } = await buildApp({ PROTECTED_ENVS: 'prod', ACTOR_KEYS: 'console', ACTOR_SIGNING_KEY });
  t.after(() => app.close());
  const call = (/** @type {string} */ method, /** @type {string} */ url, /** @type {any} */ payload = undefined, person = 'ada') => app.inject({ method: /** @type {any} */ (method), url, payload, headers: { ...bearer(RW_KEY), ...actorHeaders(person), ...(payload === undefined ? {} : { 'content-type': 'application/json' }) } });
  let res = await call('POST', '/v1/flags', { key: 'pay.fast', kind: 'boolean', enabled: true });
  assert.equal(res.statusCode, 201);
  assert.deepEqual([res.json().flag.environments.staging.enabled, res.json().flag.environments.prod.enabled], [true, false], 'enabled everywhere except the protected environment');

  res = await call('PATCH', '/v1/flags/pay.fast', { archived: true });
  assert.deepEqual([res.statusCode, res.json().change.kind, res.json().change.env, res.json().change.payload], [202, 'flag', 'prod', { archived: true }]);
  assert.equal((await call('GET', '/v1/flags/pay.fast')).json().flag.archived, false, 'nothing changed yet');
  assert.equal((await call('PATCH', '/v1/flags/pay.fast', { description: 'faster checkout' })).statusCode, 200, 'description and tags need no review');
  assert.equal((await call('POST', `/v1/changes/${res.json().change.id}/approve`, {}, 'ada')).json().error.code, 'SELF_APPROVAL');
  res = await call('POST', `/v1/changes/${res.json().change.id}/approve`, {}, 'grace');
  assert.equal(res.statusCode, 200, res.body);
  assert.equal((await call('GET', '/v1/flags/pay.fast')).json().flag.archived, true, 'approved: archived everywhere');

  res = await call('PATCH', '/v1/flags/pay.fast', { reshuffle: true });
  assert.deepEqual([res.statusCode, res.json().change.payload], [202, { reshuffle: true }]);
  res = await call('DELETE', '/v1/flags/pay.fast');
  assert.deepEqual([res.statusCode, res.json().change.payload], [202, { delete: true }]);
  assert.equal((await call('GET', '/v1/flags/pay.fast')).statusCode, 200, 'still there');
  res = await call('POST', `/v1/changes/${res.json().change.id}/approve`, {}, 'grace');
  assert.deepEqual([res.statusCode, res.json().state], [200, null]);
  assert.equal((await call('GET', '/v1/flags/pay.fast')).statusCode, 404, 'deleted once a second person approved');
});

test('signed actor: X-Actor is trusted only with a fresh signature under ACTOR_SIGNING_KEY', async (t) => {
  const { app } = await buildApp({ PROTECTED_ENVS: 'prod', ACTOR_KEYS: 'console', ACTOR_SIGNING_KEY });
  t.after(() => app.close());
  const body = { key: 'sig.test', kind: 'boolean' };
  const post = (/** @type {Record<string, string>} */ headers) => app.inject({ method: 'POST', url: '/v1/flags', payload: body, headers: { ...bearer(RW_KEY), ...headers } });
  let res = await post({ 'x-actor': 'ada' });
  assert.deepEqual([res.statusCode, res.json().error.code], [400, 'ACTOR_REQUIRED'], 'the key alone cannot name a person');
  res = await post({ 'x-actor': 'ada', 'x-actor-signature': 't=1,v1=' + 'a'.repeat(64) });
  assert.equal(res.json().error.code, 'ACTOR_SIGNATURE_INVALID', 'forged');
  res = await post(actorHeaders('ada', 'console', Date.now() - 6 * 60_000));
  assert.equal(res.json().error.code, 'ACTOR_SIGNATURE_INVALID', 'older than five minutes');
  const grace = actorHeaders('grace');
  res = await post({ 'x-actor': 'ada', 'x-actor-signature': grace['x-actor-signature'] });
  assert.equal(res.json().error.code, 'ACTOR_SIGNATURE_INVALID', 'a signature names one person; it cannot be reused for another');
  res = await post({ 'x-actor': 'ada', 'x-actor-signature': actorHeaders('ada', 'deployer')['x-actor-signature'] });
  assert.equal(res.json().error.code, 'ACTOR_SIGNATURE_INVALID', 'bound to the key id too');
  res = await post({ ...ActorToken.headers(ACTOR_SIGNING_KEY, { actor: 'ada', keyId: 'console', audience: 'atc-content' }) });
  assert.equal(res.json().error.code, 'ACTOR_SIGNATURE_INVALID', 'made for another service');
  res = await post(actorHeaders('ada'));
  assert.equal(res.statusCode, 201, res.body);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/flags/sig.test/history', headers: bearer(RW_KEY) })).json().items[0].actor, 'console/ada');
});

test('approval is atomic and stale decisions leave a history row; archiving makes pending requests stale', async (t) => {
  const { app, history, db, service } = await buildApp({ PROTECTED_ENVS: 'prod', ACTOR_KEYS: 'console', ACTOR_SIGNING_KEY });
  t.after(() => app.close());
  const call = (/** @type {string} */ method, /** @type {string} */ url, /** @type {any} */ payload = undefined, person = 'ada') => app.inject({ method: /** @type {any} */ (method), url, payload, headers: { ...bearer(RW_KEY), ...actorHeaders(person), ...(payload === undefined ? {} : { 'content-type': 'application/json' }) } });
  await call('POST', '/v1/flags', { key: 'atomic.one', kind: 'boolean' });
  let res = await call('PATCH', '/v1/flags/atomic.one/envs/prod', { enabled: true });
  const pending = res.json().change.id;
  // archive (approved by a second person) changes what "prod" means for this flag: the pending enable is stale
  res = await call('PATCH', '/v1/flags/atomic.one', { archived: true });
  assert.equal((await call('POST', `/v1/changes/${res.json().change.id}/approve`, {}, 'grace')).statusCode, 200);
  res = await call('POST', `/v1/changes/${pending}/approve`, {}, 'grace');
  assert.deepEqual([res.statusCode, res.json().error.code], [409, 'CHANGE_STALE']);
  const stale = (await call('GET', `/v1/changes?status=rejected`)).json().items.find((/** @type {any} */ c) => c.id === pending);
  assert.match(stale.note, /^stale/);
  assert.ok(history.list('atomic.one', { limit: 50 }).some((h) => h.action === 'change.rejected' && JSON.parse(h.after ?? '{}').change === pending), 'the stale rejection is in the history');

  // a failure while applying leaves the change pending (decision and effect commit together)
  res = await call('PATCH', '/v1/flags/atomic.one/envs/prod', { percentage: 50 });
  const id = res.json().change.id;
  const updateEnv = service.updateEnv.bind(service);
  service.updateEnv = () => { throw new Error('disk on fire'); };
  assert.equal((await call('POST', `/v1/changes/${id}/approve`, {}, 'grace')).statusCode, 500);
  service.updateEnv = updateEnv;
  assert.equal(/** @type {any} */ (db.raw.prepare('SELECT status FROM changes WHERE id = ?').get(id)).status, 'pending');
  res = await call('POST', `/v1/changes/${id}/approve`, {}, 'grace');
  assert.deepEqual([res.statusCode, res.json().state.percentage], [200, 50]);
});

test('mixed PATCH bodies are refused in PROTECTED_ENVS rather than silently dropping description or tags', async (t) => {
  const { app } = await buildApp({ PROTECTED_ENVS: 'prod', ACTOR_KEYS: 'console', ACTOR_SIGNING_KEY });
  t.after(() => app.close());
  const h = { ...bearer(RW_KEY), ...actorHeaders('ada'), 'content-type': 'application/json' };
  await app.inject({ method: 'POST', url: '/v1/flags', payload: { key: 'mixed.one', kind: 'boolean' }, headers: h });
  const res = await app.inject({ method: 'PATCH', url: '/v1/flags/mixed.one', payload: { archived: true, description: 'kept?' }, headers: h });
  assert.deepEqual([res.statusCode, res.json().error.code], [400, 'INVALID_VALUE']);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/flags/mixed.one', headers: bearer(RW_KEY) })).json().flag.description, '');
  assert.equal((await app.inject({ method: 'GET', url: '/v1/changes?status=pending', headers: bearer(RW_KEY) })).json().items.length, 0, 'no request was stored either');
});

test('deleting a flag closes its pending changes; an environment-scoped key cannot approve a delete; decided changes are purged', async (t) => {
  const prodKey = 'q'.repeat(40);
  const { app, changes, history } = await buildApp({ PROTECTED_ENVS: 'prod', ACTOR_KEYS: 'console', ACTOR_SIGNING_KEY, FLAGS_API_KEYS: `console:${RW_KEY}:admin,prodonly:${prodKey}:admin:prod` });
  t.after(() => app.close());
  const call = (/** @type {string} */ method, /** @type {string} */ url, /** @type {any} */ payload = undefined, person = 'ada') => app.inject({ method: /** @type {any} */ (method), url, payload, headers: { ...bearer(RW_KEY), ...actorHeaders(person), ...(payload === undefined ? {} : { 'content-type': 'application/json' }) } });
  await call('POST', '/v1/flags', { key: 'gone.soon', kind: 'boolean' });
  const enable = (await call('PATCH', '/v1/flags/gone.soon/envs/prod', { enabled: true })).json().change.id;
  const del = (await call('DELETE', '/v1/flags/gone.soon')).json().change.id;
  let res = await app.inject({ method: 'POST', url: `/v1/changes/${del}/approve`, headers: { authorization: `Bearer ${prodKey}` } });
  assert.deepEqual([res.statusCode, res.json().error.code], [403, 'FORBIDDEN']);
  res = await call('POST', `/v1/changes/${del}/approve`, {}, 'grace');
  assert.equal(res.statusCode, 200, res.body);
  const closed = changes.get(enable);
  assert.deepEqual([closed.status, closed.note], ['rejected', 'flag deleted']);
  assert.ok(history.list('gone.soon', { limit: 50 }).some((h) => h.action === 'change.rejected'));
  assert.equal(changes.purge(Date.now() + 1), 2, 'both decided rows are purgeable; nothing pending remains');
  assert.equal(changes.pendingCount(), 0);

  // without PROTECTED_ENVS the same close happens on a direct delete
  const plain = await buildApp({ ACTOR_KEYS: 'console', ACTOR_SIGNING_KEY });
  t.after(() => plain.app.close());
  await plain.app.inject({ method: 'POST', url: '/v1/flags', payload: { key: 'plain.one', kind: 'boolean' }, headers: { ...bearer(RW_KEY), ...actorHeaders('ada'), 'content-type': 'application/json' } });
  assert.equal((await plain.app.inject({ method: 'DELETE', url: '/v1/flags/plain.one', headers: { ...bearer(RW_KEY), ...actorHeaders('ada') } })).statusCode, 204);
});
