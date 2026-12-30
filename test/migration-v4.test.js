import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Database } from '../src/db.js';

/** The schema as released before migration 4 (segments, prerequisites, variations, approval expiry, stale tracking). */
class V3Database extends Database {
  static MIGRATIONS = Database.MIGRATIONS.slice(0, 3);
}

test('migrations 4 to 7: an existing database gains the new columns and tables; old rows read back with defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'flags-mig4-'));
  const path = join(dir, 'flags.db');
  try {
    const old = new V3Database(path);
    assert.equal(old.schemaVersion, 3);
    old.prepare("INSERT INTO flags (key, kind, description, tags, archived, rollout_salt, created_by, created_at, updated_at) VALUES ('legacy', 'boolean', '', '[]', 0, 'abcd', 'k', 1, 1)").run();
    old.prepare("INSERT INTO flag_envs (key, env, enabled, value, off_value, percentage, rules, version, updated_by, updated_at) VALUES ('legacy', 'dev', 1, 'true', 'false', 100, '[]', 1, 'k', 1)").run();
    old.prepare("INSERT INTO changes (id, flag_key, env, kind, payload, base_updated, status, requested_by, requested_at) VALUES ('chg_a', 'legacy', 'prod', 'update', '{}', 1, 'pending', 'k/ada', 1)").run();
    old.prepare("INSERT INTO changes (id, flag_key, env, kind, payload, base_updated, status, requested_by, requested_at, decided_by, decided_at, note) VALUES ('chg_b', 'legacy', 'prod', 'flag', '{\"delete\":true}', 1, 'rejected', 'k/ada', 1, 'k/bob', 2, 'no')").run();
    old.close();

    const db = new Database(path);
    assert.equal(db.schemaVersion, 7);
    const flag = /** @type {any} */ (db.prepare('SELECT prerequisites FROM flags WHERE key = ?').get('legacy'));
    assert.equal(flag.prerequisites, '[]');
    const env = /** @type {any} */ (db.prepare('SELECT variations FROM flag_envs WHERE key = ?').get('legacy'));
    assert.equal(env.variations, '[]');
    const changes = /** @type {any[]} */ (db.prepare('SELECT id, status, expires_at, decided_by, note FROM changes ORDER BY id').all()).map((r) => ({ ...r }));
    assert.deepEqual(changes, [{ id: 'chg_a', status: 'pending', expires_at: null, decided_by: null, note: null }, { id: 'chg_b', status: 'rejected', expires_at: null, decided_by: 'k/bob', note: 'no' }]);
    db.prepare("UPDATE changes SET status = 'expired' WHERE id = 'chg_a'").run();
    db.prepare("UPDATE changes SET kind = 'segment' WHERE id = 'chg_a'").run();
    assert.throws(() => db.prepare("UPDATE changes SET status = 'bogus' WHERE id = 'chg_a'").run(), /CHECK/);
    assert.throws(() => db.prepare("UPDATE changes SET kind = 'bogus' WHERE id = 'chg_a'").run(), /CHECK/);
    const tables = /** @type {{ name: string }[]} */ (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('segments', 'flag_evals', 'changes', 'changes_v3', 'changes_v4') ORDER BY name").all()).map((r) => r.name);
    assert.deepEqual(tables, ['changes', 'flag_evals', 'segments']);
    const indexes = /** @type {{ name: string }[]} */ (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'changes_%' ORDER BY name").all()).map((r) => r.name);
    assert.deepEqual(indexes, ['changes_expiry', 'changes_flag', 'changes_status']);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migration 7: decided segment changes logged under a flag key move to the segment; flag rows stay', () => {
  class V6Database extends Database {
    static MIGRATIONS = Database.MIGRATIONS.slice(0, 6);
  }
  const dir = mkdtempSync(join(tmpdir(), 'flags-mig7-'));
  try {
    const old = new V6Database(join(dir, 'flags.db'));
    const change = old.prepare("INSERT INTO changes (id, flag_key, env, kind, payload, base_updated, status, requested_by, requested_at) VALUES (?, 'beta', 'prod', ?, '{}', 1, 'rejected', 'k', 1)");
    change.run('chg_s', 'segment');
    change.run('chg_f', 'flag');
    const row = old.prepare('INSERT INTO history (key, env, action, actor, after, at) VALUES (?, ?, ?, ?, ?, 1)');
    row.run('beta', 'prod', 'change.rejected', 'k', '{"change":"chg_s","note":null}');
    row.run('beta', 'prod', 'change.expired', 'system', '{"change":"chg_f","note":"x"}');
    row.run('segment:beta', 'prod', 'change.rejected', 'k', '{"change":"chg_s","note":"stale"}');
    row.run('beta', null, 'flag.create', 'k', '{}');
    old.close();
    const db = new Database(join(dir, 'flags.db'));
    assert.deepEqual(db.prepare('SELECT key FROM history ORDER BY id').all().map((r) => r.key), ['segment:beta', 'beta', 'segment:beta', 'beta']);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
