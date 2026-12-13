/** @typedef {import('../db.js').Database} Database */
/** @typedef {import('../types.js').SegmentRow} SegmentRow */

/** Persistence for segments: named audiences shared by flag rules. */
export class SegmentStore {
  static COLUMNS = 'key, description, rules, version, created_by, created_at, updated_by, updated_at';

  /** @param {Database} db */
  constructor(db) {
    this.db = db;
    const C = SegmentStore.COLUMNS;
    this.stmt = {
      insert: db.prepare(`INSERT INTO segments (${C}) VALUES (?, ?, ?, 1, ?, ?, ?, ?)`),
      get: db.prepare(`SELECT ${C} FROM segments WHERE key = ?`),
      update: db.prepare(`UPDATE segments SET description = ?, rules = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE key = ?`),
      remove: db.prepare(`DELETE FROM segments WHERE key = ?`),
      all: db.prepare(`SELECT ${C} FROM segments ORDER BY key`),
      count: db.prepare(`SELECT COUNT(*) AS n FROM segments`),
    };
    /** @type {Map<string, import('node:sqlite').StatementSync>} */
    this.cache = new Map();
  }

  /** @param {Omit<SegmentRow, 'version'>} row */
  insert(row) {
    this.stmt.insert.run(row.key, row.description, row.rules, row.created_by, row.created_at, row.updated_by, row.updated_at);
    return /** @type {SegmentRow} */ (this.get(row.key));
  }

  /** @param {string} key */
  get(key) {
    return /** @type {SegmentRow|undefined} */ (this.stmt.get.get(key));
  }

  /** @param {string} key */
  exists(key) {
    return this.get(key) !== undefined;
  }

  /** @param {SegmentRow} row Fields to store; `version` is incremented by the store. */
  update(row) {
    this.stmt.update.run(row.description, row.rules, row.updated_by, row.updated_at, row.key);
    return /** @type {SegmentRow} */ (this.get(row.key));
  }

  /** @param {string} key */
  remove(key) {
    return Number(this.stmt.remove.run(key).changes) > 0;
  }

  /** Every segment, for evaluation. */
  all() {
    return /** @type {SegmentRow[]} */ (this.stmt.all.all());
  }

  count() {
    return Number(/** @type {{ n: number }} */ (this.stmt.count.get()).n);
  }

  /**
   * Key order; pagination by key.
   * @param {{ q?: string }} f
   * @param {{ limit: number, after?: string }} page
   * @returns {SegmentRow[]}
   */
  list(f, { limit, after }) {
    /** @type {string[]} */ const where = [];
    /** @type {(string|number)[]} */ const params = [];
    if (f.q !== undefined) { where.push("(key LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\')"); const like = `%${f.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`; params.push(like, like); }
    if (after !== undefined) { where.push('key > ?'); params.push(after); }
    const sql = `SELECT ${SegmentStore.COLUMNS} FROM segments ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY key LIMIT ?`;
    let stmt = this.cache.get(sql);
    if (!stmt) { stmt = this.db.prepare(sql); this.cache.set(sql, stmt); }
    return /** @type {SegmentRow[]} */ (stmt.all(...params, limit));
  }
}
