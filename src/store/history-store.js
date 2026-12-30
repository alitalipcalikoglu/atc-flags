/** @typedef {import('../db.js').Database} Database */
/** @typedef {import('../types.js').HistoryRow} HistoryRow */

/**
 * Append-only change log per flag. A reader limited to some environments (`envs`) gets the rows
 * without an environment (flag and segment lifecycle) and the rows of its own environments; a copy
 * request carries the source's state, so it is shown only when the source is in scope as well.
 */
export class HistoryStore {
  static #IN_SCOPE = `(env IS NULL OR env IN (SELECT value FROM json_each(?)))
    AND NOT (action = 'change.requested' AND json_extract(after, '$.kind') = 'copy' AND json_extract(after, '$.from') NOT IN (SELECT value FROM json_each(?)))`;

  /** @param {Database} db */
  constructor(db) {
    this.stmt = {
      insert: db.prepare(`INSERT INTO history (key, env, action, actor, before, after, at) VALUES (?, ?, ?, ?, ?, ?, ?)`),
      forKey: db.prepare(`SELECT id, key, env, action, actor, before, after, at FROM history WHERE key = ? AND id < ? ORDER BY id DESC LIMIT ?`),
      recent: db.prepare(`SELECT id, key, env, action, actor, before, after, at FROM history WHERE id < ? ORDER BY id DESC LIMIT ?`),
      forKeyIn: db.prepare(`SELECT id, key, env, action, actor, before, after, at FROM history WHERE key = ? AND id < ? AND ${HistoryStore.#IN_SCOPE} ORDER BY id DESC LIMIT ?`),
      recentIn: db.prepare(`SELECT id, key, env, action, actor, before, after, at FROM history WHERE id < ? AND ${HistoryStore.#IN_SCOPE} ORDER BY id DESC LIMIT ?`),
      purge: db.prepare(`DELETE FROM history WHERE at < ?`),
    };
  }

  /**
   * @param {{ key: string, env?: string|null, action: string, actor: string, before?: unknown, after?: unknown }} h
   * @param {number} [now]
   */
  record({ key, env = null, action, actor, before = null, after = null }, now = Date.now()) {
    this.stmt.insert.run(key, env, action, actor, before === null ? null : JSON.stringify(before), after === null ? null : JSON.stringify(after), now);
  }

  /**
   * @param {string|null} key  Null for every flag.
   * @param {{ limit: number, beforeId?: number, envs?: string[]|null }} q  `envs`: the environments the reader may see; null = all.
   * @returns {HistoryRow[]}
   */
  list(key, { limit, beforeId = Number.MAX_SAFE_INTEGER, envs = null }) {
    if (envs) {
      const scope = JSON.stringify(envs);
      return /** @type {HistoryRow[]} */ (key === null ? this.stmt.recentIn.all(beforeId, scope, scope, limit) : this.stmt.forKeyIn.all(key, beforeId, scope, scope, limit));
    }
    return /** @type {HistoryRow[]} */ (key === null ? this.stmt.recent.all(beforeId, limit) : this.stmt.forKey.all(key, beforeId, limit));
  }

  /** @param {number} before */
  purge(before) {
    return Number(this.stmt.purge.run(before).changes);
  }
}
