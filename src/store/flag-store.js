/** @typedef {import('../db.js').Database} Database */
/** @typedef {import('../types.js').FlagRow} FlagRow */
/** @typedef {import('../types.js').EnvRow} EnvRow */

/** Persistence for flags, their per-environment states and environment versions. */
export class FlagStore {
  static FLAG_COLUMNS = 'key, kind, description, tags, archived, rollout_salt, prerequisites, created_by, created_at, updated_at';
  static ENV_COLUMNS = 'key, env, enabled, value, off_value, percentage, rules, variations, version, updated_by, updated_at';
  /**
   * A flag is stale when it is active, older than the cutoff, and either nobody evaluated it since
   * the cutoff or it has been fully on (enabled, 100 %) in every environment since before the cutoff.
   * Three `?` placeholders, all the cutoff timestamp.
   */
  static STALE_WHERE = `archived = 0 AND created_at < ? AND (
      COALESCE((SELECT last_at FROM flag_evals e WHERE e.key = flags.key), 0) < ?
      OR NOT EXISTS (SELECT 1 FROM flag_envs fe WHERE fe.key = flags.key AND NOT (fe.enabled = 1 AND fe.percentage = 100 AND fe.updated_at < ?)))`;

  /** @param {Database} db */
  constructor(db) {
    this.db = db;
    const F = FlagStore.FLAG_COLUMNS;
    const E = FlagStore.ENV_COLUMNS;
    this.stmt = {
      insertFlag: db.prepare(`INSERT INTO flags (${F}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      flag: db.prepare(`SELECT ${F} FROM flags WHERE key = ?`),
      updateFlag: db.prepare(`UPDATE flags SET description = ?, tags = ?, archived = ?, rollout_salt = ?, prerequisites = ?, updated_at = ? WHERE key = ?`),
      deleteFlag: db.prepare(`DELETE FROM flags WHERE key = ?`),
      insertEnv: db.prepare(`INSERT INTO flag_envs (${E}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`),
      env: db.prepare(`SELECT ${E} FROM flag_envs WHERE key = ? AND env = ?`),
      withoutEnv: db.prepare(`SELECT ${F} FROM flags WHERE key NOT IN (SELECT key FROM flag_envs WHERE env = ?) ORDER BY key`),
      envsOf: db.prepare(`SELECT ${E} FROM flag_envs WHERE key = ? ORDER BY env`),
      envsIn: db.prepare(`SELECT ${E} FROM flag_envs WHERE env = ?`),
      updateEnv: db.prepare(`UPDATE flag_envs SET enabled = ?, value = ?, off_value = ?, percentage = ?, rules = ?, variations = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE key = ? AND env = ?`),
      bumpVersion: db.prepare(`INSERT INTO env_versions (env, version) VALUES (?, 1) ON CONFLICT(env) DO UPDATE SET version = version + 1`),
      version: db.prepare(`SELECT version FROM env_versions WHERE env = ?`),
      bumpFlagEnvs: db.prepare(`UPDATE flag_envs SET version = version + 1, updated_by = ?, updated_at = ? WHERE key = ?`),
      counts: db.prepare(`SELECT COUNT(*) AS total, SUM(archived) AS archived FROM flags`),
      countsByEnv: db.prepare(`SELECT env, SUM(enabled) AS enabled, COUNT(*) AS total FROM flag_envs GROUP BY env`),
      salts: db.prepare(`SELECT key, kind, rollout_salt, archived, prerequisites FROM flags`),
      dependents: db.prepare(`SELECT key FROM flags WHERE prerequisites LIKE ? ESCAPE '\\' ORDER BY key`),
      referencing: db.prepare(`SELECT DISTINCT key FROM flag_envs WHERE rules LIKE ? ESCAPE '\\' ORDER BY key`),
      referencingIn: db.prepare(`SELECT DISTINCT key FROM flag_envs WHERE rules LIKE ? ESCAPE '\\' AND env IN (SELECT value FROM json_each(?)) ORDER BY key`),
      markEvaluated: db.prepare(`INSERT INTO flag_evals (key, last_at) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET last_at = MAX(last_at, excluded.last_at)`),
      staleKeys: db.prepare(`SELECT key FROM flags WHERE ${FlagStore.STALE_WHERE} ORDER BY key`),
    };
    /** @type {Map<string, import('node:sqlite').StatementSync>} */
    this.cache = new Map();
  }

  /** @param {FlagRow} row */
  insertFlag(row) {
    this.stmt.insertFlag.run(row.key, row.kind, row.description, row.tags, row.archived, row.rollout_salt, row.prerequisites, row.created_by, row.created_at, row.updated_at);
    return row;
  }

  /** @param {string} key */
  flag(key) {
    return /** @type {FlagRow|undefined} */ (this.stmt.flag.get(key));
  }

  /** @param {FlagRow} row */
  updateFlag(row) {
    this.stmt.updateFlag.run(row.description, row.tags, row.archived, row.rollout_salt, row.prerequisites, row.updated_at, row.key);
    return row;
  }

  /** @param {string} key */
  deleteFlag(key) {
    return Number(this.stmt.deleteFlag.run(key).changes) > 0;
  }

  /** @param {Omit<EnvRow, 'version'>} row */
  insertEnv(row) {
    this.stmt.insertEnv.run(row.key, row.env, row.enabled, row.value, row.off_value, row.percentage, row.rules, row.variations, row.updated_by, row.updated_at);
    this.stmt.bumpVersion.run(row.env);
    return { ...row, version: 1 };
  }

  /** @param {string} key @param {string} env */
  env(key, env) {
    return /** @type {EnvRow|undefined} */ (this.stmt.env.get(key, env));
  }

  /** Flags that have no state in an environment yet. @param {string} env @returns {FlagRow[]} */
  withoutEnv(env) {
    return /** @type {FlagRow[]} */ (this.stmt.withoutEnv.all(env));
  }

  /** @param {string} key */
  envsOf(key) {
    return /** @type {EnvRow[]} */ (this.stmt.envsOf.all(key));
  }

  /** All states of one environment (evaluation and snapshot). @param {string} env */
  envsIn(env) {
    return /** @type {EnvRow[]} */ (this.stmt.envsIn.all(env));
  }

  /** @param {EnvRow} row Fields to store; `version` is incremented by the store. */
  updateEnv(row) {
    this.stmt.updateEnv.run(row.enabled, row.value, row.off_value, row.percentage, row.rules, row.variations, row.updated_by, row.updated_at, row.key, row.env);
    this.stmt.bumpVersion.run(row.env);
    return /** @type {EnvRow} */ (this.env(row.key, row.env));
  }

  /** Bump an environment's version without changing a state (flag deleted / archived). @param {string} env */
  touch(env) {
    this.stmt.bumpVersion.run(env);
  }

  /**
   * Bump every environment state of one flag: a flag-level change (archive, reshuffle) alters what an
   * environment's state means, so pending change requests against it must become stale.
   * @param {string} key @param {string} actor @param {number} now
   */
  bumpFlagEnvs(key, actor, now) {
    this.stmt.bumpFlagEnvs.run(actor, now, key);
  }

  /** Add `n` to an environment's lifetime evaluation count. @param {string} env @param {number} n */
  addEvaluations(env, n) {
    this.db.prepare('INSERT INTO eval_counts (env, total) VALUES (?, ?) ON CONFLICT (env) DO UPDATE SET total = total + excluded.total').run(env, n);
  }

  /** @param {string} env */
  evaluationsOf(env) {
    return Number(/** @type {{ total: number }|undefined} */ (this.db.prepare('SELECT total FROM eval_counts WHERE env = ?').get(env))?.total ?? 0);
  }

  /** @param {string} env */
  version(env) {
    const r = /** @type {{ version: number }|undefined} */ (this.stmt.version.get(env));
    return r ? Number(r.version) : 0;
  }

  /** `"field":"value"` as it appears inside a stored JSON column, escaped for LIKE. @param {string} field @param {string} value */
  static #likeJson(field, value) {
    return `%${JSON.stringify(field)}:${JSON.stringify(value)}%`.replace(/[\\_]/g, (m) => `\\${m}`);
  }

  /** Flags that list `key` as a prerequisite. @param {string} key @returns {string[]} */
  dependents(key) {
    return /** @type {{ key: string }[]} */ (this.stmt.dependents.all(FlagStore.#likeJson('flagKey', key))).map((r) => r.key);
  }

  /** Flags whose rules reference the segment, in any environment or in those given. @param {string} segment @param {string[]|null} [envs] @returns {string[]} */
  referencing(segment, envs = null) {
    const like = FlagStore.#likeJson('segment', segment);
    return /** @type {{ key: string }[]} */ (envs ? this.stmt.referencingIn.all(like, JSON.stringify(envs)) : this.stmt.referencing.all(like)).map((r) => r.key);
  }

  /** Record that a flag was evaluated at `at` (kept as the latest time seen). @param {string} key @param {number} at */
  markEvaluated(key, at) {
    this.stmt.markEvaluated.run(key, at);
  }

  /** Keys of the stale flags (see {@link FlagStore.STALE_WHERE}). @param {number} cutoff @returns {string[]} */
  staleKeys(cutoff) {
    return /** @type {{ key: string }[]} */ (this.stmt.staleKeys.all(cutoff, cutoff, cutoff)).map((r) => r.key);
  }

  /**
   * Newest first by key order (keys are stable, so pagination is by key).
   * @param {{ q?: string, tag?: string, archived?: boolean, kind?: string, stale?: { cutoff: number } }} f
   * @param {{ limit: number, after?: string }} page
   * @returns {FlagRow[]}
   */
  list(f, { limit, after }) {
    /** @type {string[]} */ const where = [];
    /** @type {(string|number)[]} */ const params = [];
    if (f.stale !== undefined) { where.push(`key IN (SELECT key FROM flags WHERE ${FlagStore.STALE_WHERE})`); params.push(f.stale.cutoff, f.stale.cutoff, f.stale.cutoff); }
    if (f.q !== undefined) { where.push("(key LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\')"); const like = `%${f.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`; params.push(like, like); }
    if (f.tag !== undefined) { where.push('tags LIKE ?'); params.push(`%${JSON.stringify(f.tag)}%`); }
    if (f.kind !== undefined) { where.push('kind = ?'); params.push(f.kind); }
    if (f.archived !== undefined) { where.push('archived = ?'); params.push(f.archived ? 1 : 0); }
    if (after !== undefined) { where.push('key > ?'); params.push(after); }
    const sql = `SELECT ${FlagStore.FLAG_COLUMNS} FROM flags ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY key LIMIT ?`;
    let stmt = this.cache.get(sql);
    if (!stmt) { stmt = this.db.prepare(sql); this.cache.set(sql, stmt); }
    return /** @type {FlagRow[]} */ (stmt.all(...params, limit));
  }

  counts() {
    const r = /** @type {{ total: number, archived: number|null }} */ (this.stmt.counts.get());
    const byEnv = /** @type {{ env: string, enabled: number|null, total: number }[]} */ (this.stmt.countsByEnv.all()).map((x) => ({ env: x.env, enabled: Number(x.enabled ?? 0), total: Number(x.total) }));
    return { total: Number(r.total), archived: Number(r.archived ?? 0), byEnv };
  }

  /** Kind, rollout salt, archive state and prerequisites of every flag, for evaluation. */
  salts() {
    return /** @type {{ key: string, kind: import('../types.js').FlagKind, rollout_salt: string, archived: number, prerequisites: string }[]} */ (this.stmt.salts.all());
  }
}
