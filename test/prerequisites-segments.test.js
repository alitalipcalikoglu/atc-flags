import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Evaluator } from '../src/domain/evaluator.js';
import { ACTOR_SIGNING_KEY, PROD_KEY, READ_KEY, RW_KEY, actorHeaders, bearer, buildApp, testService } from './helpers.js';

const json = (/** @type {import('light-my-request').Response} */ r) => JSON.parse(r.body);

test('prerequisites: validated on write, cycles refused, dependents block archive and delete, evaluation follows them', async (t) => {
  const { app } = await buildApp();
  t.after(() => app.close());
  const call = (/** @type {string} */ method, /** @type {string} */ url, /** @type {any} */ payload = undefined) => app.inject({ method: /** @type {any} */ (method), url, payload, headers: bearer(RW_KEY) });
  assert.equal((await call('POST', '/v1/flags', { key: 'platform.new-ui', kind: 'boolean', enabled: true })).statusCode, 201);
  assert.equal((await call('POST', '/v1/flags', { key: 'theme', kind: 'string', value: 'light', enabled: true })).statusCode, 201);
  let res = await call('POST', '/v1/flags', { key: 'checkout.v2', kind: 'boolean', enabled: true, prerequisites: [{ flagKey: 'platform.new-ui' }, { flagKey: 'theme', variation: 'dark' }] });
  assert.equal(res.statusCode, 201, res.body);
  assert.deepEqual(json(res).flag.prerequisites, [{ flagKey: 'platform.new-ui' }, { flagKey: 'theme', variation: 'dark' }]);
  // shape and existence
  assert.equal(json(await call('POST', '/v1/flags', { key: 'x.one', kind: 'boolean', prerequisites: [{ flagKey: 'nope' }] })).error.code, 'INVALID_VALUE');
  assert.equal(json(await call('POST', '/v1/flags', { key: 'x.two', kind: 'boolean', prerequisites: [{ flagKey: 'theme' }, { flagKey: 'theme' }] })).error.code, 'INVALID_VALUE', 'duplicates');
  assert.equal(json(await call('PATCH', '/v1/flags/theme', { prerequisites: [{ flagKey: 'theme' }] })).error.code, 'PREREQUISITE_CYCLE', 'self');
  res = await call('PATCH', '/v1/flags/platform.new-ui', { prerequisites: [{ flagKey: 'checkout.v2' }] });
  assert.deepEqual([res.statusCode, json(res).error.code, json(res).error.details.path], [400, 'PREREQUISITE_CYCLE', ['platform.new-ui', 'checkout.v2', 'platform.new-ui']]);
  // in use: the prerequisite cannot be archived or deleted while checkout.v2 depends on it
  res = await call('PATCH', '/v1/flags/platform.new-ui', { archived: true });
  assert.deepEqual([res.statusCode, json(res).error.code, json(res).error.details.dependents], [409, 'FLAG_IN_USE', ['checkout.v2']]);
  assert.equal(json(await call('DELETE', '/v1/flags/platform.new-ui')).error.code, 'FLAG_IN_USE');
  assert.equal((await call('PATCH', '/v1/flags/platform.new-ui', { description: 'still editable' })).statusCode, 200, 'other fields are fine');
  // evaluation: theme has no variations yet, so the "dark" prerequisite fails
  const evaluate = async (/** @type {Record<string, unknown>} */ context = { userId: 'u1' }) => json(await call('POST', '/v1/evaluate', { env: 'dev', context, keys: ['checkout.v2', 'platform.new-ui', 'theme'], details: true })).flags;
  let f = await evaluate();
  assert.deepEqual(f['checkout.v2'], { value: false, reason: 'prerequisite', prerequisite: 'theme' });
  assert.equal((await call('PATCH', '/v1/flags/theme/envs/dev', { variations: [{ key: 'dark', value: 'dark', weight: 100 }, { key: 'light', value: 'light', weight: 0 }] })).statusCode, 200);
  f = await evaluate();
  assert.deepEqual(f.theme, { value: 'dark', reason: 'variation', variation: 'dark' });
  assert.deepEqual(f['checkout.v2'], { value: true, reason: 'default' }, 'both prerequisites hold');
  assert.equal((await call('PATCH', '/v1/flags/platform.new-ui/envs/dev', { enabled: false })).statusCode, 200);
  f = await evaluate();
  assert.deepEqual(f['checkout.v2'], { value: false, reason: 'prerequisite', prerequisite: 'platform.new-ui' }, 'a disabled prerequisite turns the flag off');
  assert.deepEqual((await evaluate({})).theme, { value: 'light', reason: 'default' }, 'an anonymous context gets the plain value, not a variation');
  // the snapshot carries prerequisites so a local evaluator can follow them
  const snap = json(await call('GET', '/v1/snapshot/dev'));
  assert.deepEqual(snap.flags['checkout.v2'].prerequisites, [{ flagKey: 'platform.new-ui' }, { flagKey: 'theme', variation: 'dark' }]);
  assert.deepEqual(snap.segments, {});
  // removing the dependency frees the prerequisite
  assert.equal((await call('PATCH', '/v1/flags/checkout.v2', { prerequisites: [] })).statusCode, 200);
  assert.equal((await call('DELETE', '/v1/flags/platform.new-ui')).statusCode, 204);
});

test('prerequisites: a flag reached over several paths counts on each, and shared levels are decided once', async (t) => {
  const { app, service } = await buildApp();
  t.after(() => app.close());
  const add = async (/** @type {string} */ key, /** @type {string[]} */ on = []) => {
    const r = await app.inject({ method: 'POST', url: '/v1/flags', headers: bearer(RW_KEY), payload: { key, kind: 'boolean', enabled: true, prerequisites: on.map((flagKey) => ({ flagKey })) } });
    assert.equal(r.statusCode, 201, r.body);
  };
  await add('d');
  await add('b', ['d']);
  await add('c', ['d']);
  await add('a', ['b', 'c']);
  await add('a.direct', ['b', 'd']);
  const evaluate = (/** @type {string[]|undefined} */ keys = undefined) => service.evaluate('dev', { userId: 'u1' }, keys).results;
  for (const key of ['a', 'a.direct']) assert.deepEqual(evaluate([key])[key], { value: true, reason: 'default' });
  assert.deepEqual(Object.values(evaluate()).map((r) => r.reason), Array(5).fill('default'));
  await app.inject({ method: 'PATCH', url: '/v1/flags/d/envs/dev', headers: bearer(RW_KEY), payload: { enabled: false } });
  assert.deepEqual(evaluate(['a']).a, { value: false, reason: 'prerequisite', prerequisite: 'b' });

  // Seven levels of ten flags, each depending on the whole level below: ten million paths.
  /** @type {string[]} */
  let below = [];
  for (let level = 0; level < 7; level++) {
    const keys = Array.from({ length: 10 }, (_, i) => `l${level}.f${i}`);
    for (const key of keys) await add(key, below);
    below = keys;
  }
  const real = Evaluator.evaluate;
  let calls = 0;
  t.mock.method(Evaluator, 'evaluate', (/** @type {Parameters<typeof real>} */ ...args) => { calls += 1; if (calls > 1_000) throw new Error('decided over and over'); return real.apply(Evaluator, args); });
  assert.deepEqual([evaluate(['l6.f0'])['l6.f0'].value, calls], [true, 61]);
});

test('segments: CRUD, references from rules, delete refused while referenced, evaluation resolves them', async (t) => {
  const { app } = await buildApp();
  t.after(() => app.close());
  const call = (/** @type {string} */ method, /** @type {string} */ url, /** @type {any} */ payload = undefined, key = RW_KEY) => app.inject({ method: /** @type {any} */ (method), url, payload, headers: bearer(key) });
  let res = await call('POST', '/v1/segments', { key: 'beta-testers', description: 'Internal testers', rules: [{ id: 'team', match: { emails: ['dev@x.com'] } }, { id: 'plan', match: { attrs: { plan: ['beta'] } } }] });
  assert.equal(res.statusCode, 201, res.body);
  assert.equal(res.headers.location, '/v1/segments/beta-testers');
  assert.deepEqual([json(res).segment.key, json(res).segment.rules.length, json(res).segment.version, json(res).segment.usedBy], ['beta-testers', 2, 1, []]);
  assert.equal(json(await call('POST', '/v1/segments', { key: 'beta-testers' })).error.code, 'SEGMENT_EXISTS');
  assert.equal(json(await call('POST', '/v1/segments', { key: 'bad', rules: [{ id: 'r', match: { emails: ['a@x.com'] }, value: 1 }] })).error.code, 'INVALID_RULE', 'segment rules carry no value');
  assert.equal(json(await call('POST', '/v1/segments', { key: 'bad', rules: [{ id: 'r', match: {} }] })).error.code, 'INVALID_RULE', 'an empty match fits nobody');
  assert.equal((await call('POST', '/v1/segments', { key: 'other' }, PROD_KEY)).statusCode, 403, 'read-only');
  assert.equal((await call('GET', '/v1/segments', undefined, READ_KEY)).statusCode, 200);
  assert.equal(json(await call('GET', '/v1/segments?q=tester')).items.length, 1);
  assert.equal(json(await call('GET', '/v1/segments?q=zzz')).items.length, 0);
  assert.equal((await call('GET', '/v1/segments/nope')).statusCode, 404);
  // a flag rule names the segment; unknown segments are refused
  assert.equal((await call('POST', '/v1/flags', { key: 'search.new', kind: 'boolean' })).statusCode, 201);
  res = await call('PATCH', '/v1/flags/search.new/envs/dev', { enabled: true, percentage: 0, rules: [{ id: 'beta', segment: 'beta-testers', value: true }] });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(json(res).state.rules[0], { id: 'beta', segment: 'beta-testers', value: true });
  assert.equal(json(await call('PATCH', '/v1/flags/search.new/envs/dev', { rules: [{ id: 'x', segment: 'nope', value: true }] })).error.code, 'INVALID_RULE');
  assert.equal(json(await call('PATCH', '/v1/flags/search.new/envs/dev', { rules: [{ id: 'x', value: true }] })).error.code, 'INVALID_RULE', 'a rule needs a match or a segment');
  const evaluate = async (/** @type {Record<string, unknown>} */ context) => json(await call('POST', '/v1/evaluate', { env: 'dev', context, keys: ['search.new'], details: true })).flags['search.new'];
  assert.deepEqual(await evaluate({ email: 'DEV@x.com' }), { value: true, reason: 'rule', ruleId: 'beta' });
  assert.deepEqual(await evaluate({ userId: 'u1', attrs: { plan: 'beta' } }), { value: true, reason: 'rule', ruleId: 'beta' });
  assert.deepEqual(await evaluate({ userId: 'u2', attrs: { plan: 'free' } }), { value: false, reason: 'excluded' });
  // editing the segment changes evaluation everywhere (version bump invalidates caches)
  const before = json(await call('GET', '/v1/environments')).items.find((/** @type {any} */ e) => e.env === 'dev').version;
  res = await call('PATCH', '/v1/segments/beta-testers', { rules: [{ id: 'team', match: { emails: ['dev@x.com'] } }] });
  assert.deepEqual([res.statusCode, json(res).segment.version, json(res).segment.usedBy], [200, 2, ['search.new']]);
  assert.ok(json(await call('GET', '/v1/environments')).items.find((/** @type {any} */ e) => e.env === 'dev').version > before);
  assert.deepEqual(await evaluate({ userId: 'u1', attrs: { plan: 'beta' } }), { value: false, reason: 'excluded' }, 'no longer in the segment');
  // a rule may combine a segment with its own match
  assert.equal((await call('PATCH', '/v1/flags/search.new/envs/dev', { rules: [{ id: 'beta-pro', segment: 'beta-testers', match: { attrs: { plan: ['pro'] } }, value: true }] })).statusCode, 200);
  assert.equal((await evaluate({ email: 'dev@x.com' })).reason, 'excluded');
  assert.equal((await evaluate({ email: 'dev@x.com', attrs: { plan: 'pro' } })).reason, 'rule');
  // snapshot carries segments so a local evaluator can resolve rules
  const snap = json(await call('GET', '/v1/snapshot/dev'));
  assert.deepEqual(Object.keys(snap.segments), ['beta-testers']);
  assert.deepEqual(Evaluator.evaluate(snap.flags['search.new'], snap.flags['search.new'].salt, { email: 'dev@x.com', attrs: { plan: 'pro' } }, new Map(Object.entries(snap.segments).map(([k, v]) => [k, /** @type {any} */ (v).rules]))).reason, 'rule');
  // delete refused while referenced; freed once the rule goes
  res = await call('DELETE', '/v1/segments/beta-testers');
  assert.deepEqual([res.statusCode, json(res).error.code, json(res).error.details.flags], [409, 'SEGMENT_IN_USE', ['search.new']]);
  assert.equal((await call('PATCH', '/v1/flags/search.new/envs/dev', { rules: [] })).statusCode, 200);
  assert.equal((await call('DELETE', '/v1/segments/beta-testers')).statusCode, 204);
  assert.equal((await call('GET', '/v1/segments/beta-testers')).statusCode, 404);
  const history = json(await call('GET', '/v1/history')).items.filter((/** @type {any} */ h) => h.key === 'segment:beta-testers').map((/** @type {any} */ h) => h.action);
  assert.deepEqual(history, ['segment.delete', 'segment.update', 'segment.create']);
  assert.equal(json(await call('GET', '/v1/stats')).segments, 0);
});

test('segments: an environment-scoped key reads but cannot change them', async (t) => {
  const { app } = await buildApp({ FLAGS_API_KEYS: `console:${RW_KEY}:admin,prodrw:${'q'.repeat(40)}:readwrite:prod` });
  t.after(() => app.close());
  const headers = bearer('q'.repeat(40));
  assert.equal((await app.inject({ method: 'GET', url: '/v1/segments', headers })).statusCode, 200);
  const res = await app.inject({ method: 'POST', url: '/v1/segments', headers, payload: { key: 'eu' } });
  assert.deepEqual([res.statusCode, json(res).error.code], [403, 'FORBIDDEN']);
});

test('multivariate: weights and kinds are checked, buckets are sticky and independent of the rollout percentage', async () => {
  const { service } = testService();
  service.create({ key: 'cta', kind: 'string', value: 'buy', enabled: true }, 'k');
  service.create({ key: 'onoff', kind: 'boolean', enabled: true }, 'k');
  const bad = (/** @type {unknown} */ variations, /** @type {string} */ key = 'cta') => assert.throws(() => service.updateEnv(key, 'dev', { variations }, 'k'), (/** @type {any} */ e) => e.code === 'INVALID_VALUE');
  bad([{ key: 'a', value: 'a', weight: 50 }, { key: 'b', value: 'b', weight: 40 }]);
  bad([{ key: 'a', value: 'a', weight: 100 }], 'cta');
  bad([{ key: 'a', value: 'a', weight: 50 }, { key: 'a', value: 'b', weight: 50 }]);
  bad([{ key: 'a', value: 1, weight: 50 }, { key: 'b', value: 'b', weight: 50 }]);
  bad([{ key: 'a', value: 'a', weight: 50.5 }, { key: 'b', value: 'b', weight: 49.5 }]);
  bad(Array.from({ length: 11 }, (_, i) => ({ key: `v${i}`, value: 'x', weight: i === 0 ? 100 : 0 })));
  bad([{ key: 'a', value: true, weight: 50 }, { key: 'b', value: false, weight: 50 }], 'onoff');
  const state = service.updateEnv('cta', 'dev', { variations: [{ key: 'buy', value: 'Buy now', weight: 50 }, { key: 'try', value: 'Try free', weight: 30 }, { key: 'learn', value: 'Learn more', weight: 20 }] }, 'k');
  assert.equal(JSON.parse(state.variations).length, 3);
  const counts = { buy: 0, try: 0, learn: 0 };
  const first = new Map();
  for (let i = 0; i < 3000; i++) {
    const r = service.evaluate('dev', { userId: `user-${i}` }, ['cta']).results.cta;
    assert.equal(r.reason, 'variation');
    counts[/** @type {keyof typeof counts} */ (r.variation)]++;
    first.set(i, r.variation);
  }
  assert.ok(counts.buy > 1350 && counts.buy < 1650 && counts.try > 750 && counts.try < 1050 && counts.learn > 480 && counts.learn < 720, JSON.stringify(counts));
  // the rollout percentage changes who is inside, never which variation an included user sees
  service.updateEnv('cta', 'dev', { percentage: 40 }, 'k');
  let inside = 0;
  for (let i = 0; i < 3000; i++) {
    const r = service.evaluate('dev', { userId: `user-${i}` }, ['cta']).results.cta;
    if (r.reason === 'excluded') { assert.equal(r.value, ''); continue; }
    inside++;
    assert.equal(r.variation, first.get(i), 'sticky');
  }
  assert.ok(inside > 1050 && inside < 1350, String(inside));
  assert.deepEqual(service.evaluate('dev', {}, ['cta']).results.cta, { value: '', reason: 'excluded' }, 'anonymous outside a partial rollout');
  service.updateEnv('cta', 'dev', { percentage: 100 }, 'k');
  assert.deepEqual(service.evaluate('dev', {}, ['cta']).results.cta, { value: 'buy', reason: 'default' }, 'anonymous at 100 % gets the plain value');
  assert.deepEqual(service.evaluate('dev', { userId: 'u' }, ['onoff']).results.onoff, { value: true, reason: 'default' }, 'boolean flags keep their shape');
  // rules win over variations; clearing variations returns to the plain value
  service.updateEnv('cta', 'dev', { rules: [{ id: 'vip', match: { userIds: ['user-1'] }, value: 'VIP' }] }, 'k');
  assert.deepEqual(service.evaluate('dev', { userId: 'user-1' }, ['cta']).results.cta, { value: 'VIP', reason: 'rule', ruleId: 'vip' });
  service.updateEnv('cta', 'dev', { variations: [] }, 'k');
  assert.deepEqual(service.evaluate('dev', { userId: 'user-2' }, ['cta']).results.cta, { value: 'buy', reason: 'default' });
  // copying an environment carries the variations
  service.updateEnv('cta', 'staging', { variations: [{ key: 'a', value: 'A', weight: 50 }, { key: 'b', value: 'B', weight: 50 }] }, 'k');
  assert.equal(JSON.parse(service.copyEnv('cta', 'staging', 'dev', 'k').variations).length, 2);
  // the variation bucket is its own hash
  assert.notEqual(Evaluator.variationBucket('s', 'u1'), Evaluator.bucket('s', 'u1'));
});

test('segments under PROTECTED_ENVS: rule changes to a referenced segment are reviewed; unreferenced segments and descriptions change at once', async (t) => {
  const { app } = await buildApp({ PROTECTED_ENVS: 'prod', ACTOR_KEYS: 'console', ACTOR_SIGNING_KEY });
  t.after(() => app.close());
  const call = (/** @type {string} */ method, /** @type {string} */ url, /** @type {any} */ payload = undefined, person = 'ada') => app.inject({ method: /** @type {any} */ (method), url, payload, headers: { ...bearer(RW_KEY), ...actorHeaders(person), ...(payload === undefined ? {} : { 'content-type': 'application/json' }) } });
  const rules = (/** @type {string[]} */ emails) => [{ id: 'team', match: { emails } }];
  assert.equal((await call('POST', '/v1/segments', { key: 'beta', rules: rules(['ada@x.com']) })).statusCode, 201);
  assert.equal((await call('POST', '/v1/segments', { key: 'unused', rules: rules(['x@x.com']) })).statusCode, 201);
  assert.equal((await call('POST', '/v1/flags', { key: 'pay.fast', kind: 'boolean' })).statusCode, 201);
  // the rule referencing the segment is itself a reviewed prod change
  let res = await call('PATCH', '/v1/flags/pay.fast/envs/prod', { enabled: true, percentage: 0, rules: [{ id: 'beta', segment: 'beta', value: true }] });
  assert.equal(res.statusCode, 202);
  assert.equal((await call('POST', `/v1/changes/${json(res).change.id}/approve`, {}, 'grace')).statusCode, 200);
  // not referenced: direct; description only: direct
  assert.equal((await call('PATCH', '/v1/segments/unused', { rules: rules(['y@x.com']) })).statusCode, 200);
  assert.equal((await call('PATCH', '/v1/segments/beta', { description: 'Beta testers' })).statusCode, 200);
  // referenced: a rule change becomes a change request; mixing in the description is refused
  assert.equal(json(await call('PATCH', '/v1/segments/beta', { description: 'x', rules: rules(['eve@x.com']) })).error.code, 'INVALID_VALUE');
  res = await call('PATCH', '/v1/segments/beta', { rules: rules(['eve@x.com']) });
  assert.equal(res.statusCode, 202, res.body);
  const change = json(res).change;
  assert.deepEqual([change.kind, change.key, change.env, change.payload.rules[0].match.emails, change.status], ['segment', 'beta', 'prod', ['eve@x.com'], 'pending']);
  assert.deepEqual(json(await call('GET', '/v1/segments/beta')).segment.rules[0].match.emails, ['ada@x.com'], 'nothing changed yet');
  const evaluate = async (/** @type {string} */ email) => json(await call('POST', '/v1/evaluate', { env: 'prod', context: { email }, keys: ['pay.fast'], details: true })).flags['pay.fast'].reason;
  assert.equal(await evaluate('eve@x.com'), 'excluded');
  assert.equal(json(await call('POST', `/v1/changes/${change.id}/approve`, {}, 'ada')).error.code, 'SELF_APPROVAL');
  // a direct delete of a referenced segment is refused as before
  assert.equal(json(await call('DELETE', '/v1/segments/beta')).error.code, 'SEGMENT_IN_USE');
  // a second person applies it; the segment version moves and the referencing rule follows
  res = await call('POST', `/v1/changes/${change.id}/approve`, {}, 'grace');
  assert.deepEqual([res.statusCode, json(res).change.status, json(res).state], [200, 'approved', null], res.body);
  const seg = json(await call('GET', '/v1/segments/beta')).segment;
  assert.deepEqual([seg.rules[0].match.emails, seg.version, seg.usedBy], [['eve@x.com'], 3, ['pay.fast']]);
  assert.equal(await evaluate('eve@x.com'), 'rule');
  // a request made against an older segment version is stale
  const first = json(await call('PATCH', '/v1/segments/beta', { rules: rules(['a@x.com']) })).change;
  const second = json(await call('PATCH', '/v1/segments/beta', { rules: rules(['b@x.com']) })).change;
  assert.equal((await call('POST', `/v1/changes/${second.id}/approve`, {}, 'grace')).statusCode, 200);
  res = await call('POST', `/v1/changes/${first.id}/approve`, {}, 'grace');
  assert.deepEqual([res.statusCode, json(res).error.code], [409, 'CHANGE_STALE']);
  const list = json(await call('GET', '/v1/changes?status=rejected')).items;
  assert.match(list[0].note, /segment changed/);
  const history = json(await call('GET', '/v1/history')).items.filter((/** @type {any} */ h) => h.key === 'segment:beta').map((/** @type {any} */ h) => h.action);
  assert.ok(history.includes('change.requested') && history.includes('change.rejected') && history.includes('segment.update'));
});

test('segments without PROTECTED_ENVS: rule changes to a referenced segment apply at once', async (t) => {
  const { app } = await buildApp();
  t.after(() => app.close());
  const headers = bearer(RW_KEY);
  await app.inject({ method: 'POST', url: '/v1/segments', headers, payload: { key: 'beta', rules: [{ id: 't', match: { emails: ['a@x.com'] } }] } });
  await app.inject({ method: 'POST', url: '/v1/flags', headers, payload: { key: 'f', kind: 'boolean' } });
  assert.equal((await app.inject({ method: 'PATCH', url: '/v1/flags/f/envs/prod', headers, payload: { rules: [{ id: 'b', segment: 'beta', value: true }] } })).statusCode, 200);
  const res = await app.inject({ method: 'PATCH', url: '/v1/segments/beta', headers, payload: { rules: [{ id: 't', match: { emails: ['b@x.com'] } }] } });
  assert.deepEqual([res.statusCode, json(res).segment.version], [200, 2]);
});
