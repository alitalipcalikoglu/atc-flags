import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Database } from '../src/db.js';
import { FlagService } from '../src/domain/flag-service.js';
import { bearer, buildApp, RW_KEY, testEnv, testService } from './helpers.js';

/** The same database served with another FLAGS_ENVIRONMENTS. @param {ReturnType<typeof testService>} t @param {string[]} environments */
const restarted = (t, environments) => new FlagService({ db: t.db, flags: t.flags, history: t.history, check: t.service.check, environments, segments: t.segments });

test('an environment added later: every flag gets a disabled state there once, nothing else changes', () => {
  const t = testService();
  t.service.create({ key: 'checkout.new', kind: 'boolean', enabled: true }, 'ops');
  t.service.create({ key: 'banner', kind: 'string', value: 'hello', offValue: 'off' }, 'ops');
  t.service.create({ key: 'old', kind: 'number' }, 'ops');
  t.service.update('old', { archived: true }, 'ops');
  assert.deepEqual(t.service.addMissingStates(), {}, 'nothing to do while the list is unchanged');
  const before = t.flags.envsOf('banner');

  const next = restarted(t, ['dev', 'staging', 'prod', 'preview']);
  assert.deepEqual(next.addMissingStates(), { preview: 3 });
  assert.deepEqual(next.addMissingStates(), {}, 'once');
  assert.deepEqual(t.flags.envsOf('banner').filter((e) => e.env !== 'preview'), before);
  assert.deepEqual(FlagService.state(next.envState('banner', 'preview')), { enabled: false, value: '', offValue: '', percentage: 100, rules: [], variations: [] });
  const { results, version } = next.evaluate('preview', { userId: 'u1' });
  assert.deepEqual(results, { 'checkout.new': { value: false, reason: 'disabled' }, banner: { value: '', reason: 'disabled' } });
  assert.ok(version > 0);
  const [entry] = t.history.list('banner', { limit: 1 });
  assert.deepEqual([entry.action, entry.env, entry.actor, entry.before], ['env.create', 'preview', 'system', null]);

  next.copyEnv('banner', 'staging', 'preview', 'ops');
  assert.equal(JSON.parse(next.envState('banner', 'preview').value), 'hello');
  next.updateEnv('checkout.new', 'preview', { enabled: true }, 'ops');
  assert.equal(next.evaluate('preview', { userId: 'u1' }, ['checkout.new']).results['checkout.new'].value, true);

  // Taken off the list, a flag is created meanwhile, put back on it: only that flag needs a state.
  t.service.create({ key: 'later', kind: 'json' }, 'ops');
  assert.deepEqual(restarted(t, ['dev', 'staging', 'prod', 'preview']).addMissingStates(), { preview: 1 });
  assert.equal(next.evaluate('preview', { userId: 'u1' }, ['checkout.new']).results['checkout.new'].value, true, 'what was set there before is kept');
});

test('restart of the real process with one more environment: read, copy, patch and evaluate work there over HTTP', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'flags-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'flags.db');
  const seed = new Database(path);
  const first = testService();
  first.service.create({ key: 'banner', kind: 'string', value: 'hello', enabled: true }, 'ops');
  for (const table of ['flags', 'flag_envs', 'env_versions']) {
    for (const row of /** @type {any[]} */ (first.db.prepare(`SELECT * FROM ${table}`).all())) {
      const columns = Object.keys(row);
      seed.prepare(`INSERT INTO ${table} (${columns}) VALUES (${columns.map(() => '?')})`).run(...Object.values(row));
    }
  }
  seed.close();

  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/index.js', import.meta.url))], {
    env: { PATH: process.env.PATH, ...testEnv({ DB_PATH: path, HOST: '127.0.0.1', LOG_LEVEL: 'info', FLAGS_ENVIRONMENTS: 'dev,staging,prod,preview' }) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => { if (child.exitCode === null) { child.kill('SIGTERM'); await once(child, 'exit'); } });
  let out = '';
  child.stdout.setEncoding('utf8');
  const base = await new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => { out += chunk; const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(out); if (m) resolve(m[0]); });
    child.once('exit', (code) => reject(new Error(`exit ${code}: ${out}`)));
  });
  const call = async (/** @type {string} */ method, /** @type {string} */ url, /** @type {object} */ body) => {
    const res = await fetch(base + url, { method, headers: { ...bearer(RW_KEY), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: /** @type {any} */ (await res.json()) };
  };
  assert.equal((await call('GET', '/v1/flags/banner/envs/preview', /** @type {any} */ (undefined))).body.state.enabled, false);
  assert.equal((await call('PATCH', '/v1/flags/banner/envs/preview', { percentage: 50 })).status, 200);
  assert.equal((await call('POST', '/v1/flags/banner/envs/staging/copy', { to: 'preview' })).status, 200);
  const evaluated = await call('POST', '/v1/evaluate', { env: 'preview', context: { userId: 'u1' } });
  assert.deepEqual(evaluated.body.flags, { banner: 'hello' });
  assert.match(out, /"added":\{"preview":1\}/);
});
