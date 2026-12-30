import { Ids } from '@atc-web/atc-service-core/ids';
import { FlagError } from './errors.js';
import { FlagService } from './flag-service.js';
import { SegmentService } from './segment-service.js';

/** @typedef {import('../db.js').Database} Database */

/**
 * @typedef {object} ChangeRow
 * @property {string} id
 * @property {string} flag_key       The flag key; for a `segment` change the segment key.
 * @property {string} env
 * @property {'update'|'copy'|'flag'|'segment'} kind
 * @property {string} payload        JSON: the env patch; for a copy `{ from, fromVersion, state }`, the source as it was when requested; for a segment `{ rules }`.
 * @property {number} base_updated   version of the environment state (or segment) when the change was requested (any change bumps it).
 * @property {string} segment_pins    JSON `{ segment: digest }`: what the segments its rules reference matched when the change was requested.
 * @property {'pending'|'approved'|'rejected'|'expired'} status
 * @property {string} requested_by
 * @property {number} requested_at
 * @property {number|null} expires_at     When a pending request lapses (APPROVAL_TTL_HOURS after the request); null on rows older than the column.
 * @property {string|null} decided_by
 * @property {number|null} decided_at
 * @property {string|null} note
 */

/**
 * Two-person rule for protected environments (PROTECTED_ENVS): a change there is stored as a
 * request; a different actor approves (applies) or rejects it. A request whose environment, or a
 * segment its rules reference, changed meanwhile is stale and must be made again, so nobody approves
 * something they did not see: an unreferenced segment changes without review, and stays unreferenced
 * until the request that names it is approved. A
 * request nobody decides within `APPROVAL_TTL_HOURS` expires: approving stale permissions days
 * later is exactly what the rule exists to prevent.
 */
export class ChangeRequests {
  static DEFAULT_TTL_MS = 72 * 3_600_000;
  /** What a reader limited to some environments sees; a copy carries the source's state, so both ends must be in scope. */
  static #IN_SCOPE = `env IN (SELECT value FROM json_each(?)) AND NOT (kind = 'copy' AND json_extract(payload, '$.from') NOT IN (SELECT value FROM json_each(?)))`;

  /**
   * @param {object} deps
   * @param {Database} deps.db
   * @param {FlagService} deps.service
   * @param {string[]} deps.protectedEnvs
   * @param {number} [deps.ttlMs]  How long a pending request may wait for a decision.
   * @param {SegmentService|null} [deps.segments]  Needed for `segment` changes.
   */
  constructor({ db, service, protectedEnvs, ttlMs = ChangeRequests.DEFAULT_TTL_MS, segments = null }) {
    this.db = db;
    this.service = service;
    this.segments = segments;
    this.protectedEnvs = protectedEnvs;
    this.ttlMs = ttlMs;
    this.stmt = {
      insert: db.prepare('INSERT INTO changes (id, flag_key, env, kind, payload, base_updated, segment_pins, status, requested_by, requested_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, \'pending\', ?, ?, ?)'),
      get: db.prepare('SELECT * FROM changes WHERE id = ?'),
      decide: db.prepare('UPDATE changes SET status = ?, decided_by = ?, decided_at = ?, note = ? WHERE id = ? AND status = \'pending\''),
      pendingCount: db.prepare('SELECT COUNT(*) AS n FROM changes WHERE status = \'pending\''),
      pendingCountIn: db.prepare(`SELECT COUNT(*) AS n FROM changes WHERE status = 'pending' AND ${ChangeRequests.#IN_SCOPE}`),
      pendingFor: db.prepare('SELECT * FROM changes WHERE flag_key = ? AND kind != \'segment\' AND status = \'pending\''),
      pendingForSegment: db.prepare('SELECT * FROM changes WHERE flag_key = ? AND kind = \'segment\' AND status = \'pending\''),
      // Rows from before the column have no expires_at: they lapse ttl after their request time.
      lapsed: db.prepare('SELECT * FROM changes WHERE status = \'pending\' AND COALESCE(expires_at, requested_at + ?) <= ?'),
      purge: db.prepare('DELETE FROM changes WHERE status != \'pending\' AND decided_at < ?'),
    };
  }

  /** The history a change belongs to: a flag and a segment may have the same key. @param {ChangeRow} c */
  static #historyKey(c) {
    return c.kind === 'segment' ? SegmentService.historyKey(c.flag_key) : c.flag_key;
  }

  /** When a request made at `requestedAt` lapses. @param {ChangeRow} c */
  expiresAt(c) {
    return c.expires_at ?? Number(c.requested_at) + this.ttlMs;
  }

  /**
   * Close every pending request past its expiry (status `expired`, history row). Run by the
   * maintenance sweep and before any decision, so a lapsed request is never approved.
   * @param {number} [now]
   * @returns {number} How many expired.
   */
  expire(now = Date.now()) {
    const rows = /** @type {ChangeRow[]} */ (this.stmt.lapsed.all(this.ttlMs, now));
    if (!rows.length) return 0;
    const run = () => {
      for (const c of rows) {
        const note = `expired: no decision within ${Math.round(this.ttlMs / 3_600_000)} h`;
        this.stmt.decide.run('expired', null, now, note, c.id);
        this.service.history.record({ key: ChangeRequests.#historyKey(c), env: c.env, action: 'change.expired', actor: 'system', before: null, after: { change: c.id, note } }, now);
      }
      return rows.length;
    };
    return this.db.inTransaction ? run() : this.db.transaction(run);
  }

  /** @param {string} env */
  isProtected(env) { return this.protectedEnvs.includes(env); }

  /**
   * Store a change for approval. The payload is validated now (the same checks as applying it).
   * @param {string} key @param {string} env @param {'update'|'copy'|'flag'|'segment'} kind @param {Record<string, unknown>} payload @param {string} actor @param {number} [now]
   */
  request(key, env, kind, payload, actor, now = Date.now()) {
    if (kind === 'segment') return this.#requestSegment(key, env, payload, actor, now);
    const row = this.service.envState(key, env);
    if (kind === 'update') this.service.validateEnvPatch(key, /** @type {any} */ (payload));
    else if (kind === 'flag') {
      // Archive, reshuffle, prerequisites or delete: it touches every environment, so the protected one reviews it.
      const keys = Object.keys(payload).filter((k) => payload[k] !== undefined);
      if (!keys.length || keys.some((k) => !['archived', 'reshuffle', 'delete', 'prerequisites'].includes(k))) throw new FlagError('INVALID_VALUE', 'a flag change request carries archived, reshuffle, prerequisites or delete', { where: 'payload' });
      if (payload.prerequisites !== undefined) payload = { ...payload, prerequisites: this.service.validatePrerequisites(key, payload.prerequisites) };
    } else {
      // A copy is reviewed as the source looked now: the snapshot is what gets applied, never the source at approval time.
      const src = this.service.envState(key, /** @type {string} */ (payload.from));
      payload = { from: payload.from, fromVersion: Number(src.version), state: FlagService.state(src) };
    }
    const id = Ids.create('chg', now);
    this.db.transaction(() => {
      this.stmt.insert.run(id, key, env, kind, JSON.stringify(payload), Number(row.version), JSON.stringify(this.#pins(payload)), actor, now, now + this.ttlMs);
      this.service.history.record({ key, env, action: 'change.requested', actor, before: FlagService.state(row), after: { change: id, kind, ...payload } }, now);
    });
    return this.get(id);
  }

  /**
   * A segment's rules decide who every environment's referencing rules target, so with PROTECTED_ENVS a
   * rule change to a referenced segment is reviewed like a flag-level change. The request is pinned to
   * the segment's version: any edit of the segment meanwhile makes it stale.
   * @param {string} key @param {string} env @param {Record<string, unknown>} payload @param {string} actor @param {number} now
   */
  #requestSegment(key, env, payload, actor, now) {
    const segments = this.#segments();
    const seg = segments.get(key);
    const keys = Object.keys(payload).filter((k) => payload[k] !== undefined);
    if (keys.length !== 1 || keys[0] !== 'rules') throw new FlagError('INVALID_VALUE', 'a segment change request carries rules only', { where: 'payload' });
    const rules = segments.check.segmentRules(payload.rules);
    const id = Ids.create('chg', now);
    this.db.transaction(() => {
      this.stmt.insert.run(id, key, env, 'segment', JSON.stringify({ rules }), Number(seg.version), '{}', actor, now, now + this.ttlMs);
      this.service.history.record({ key: SegmentService.historyKey(key), env, action: 'change.requested', actor, before: { rules: JSON.parse(seg.rules) }, after: { change: id, kind: 'segment', rules } }, now);
    });
    return this.get(id);
  }

  /**
   * The segments an environment change's rules reference, each with a digest of what it matches now.
   * @param {Record<string, any>} payload @returns {Record<string, string|null>}
   */
  #pins(payload) {
    const rules = /** @type {{ segment?: string }[]} */ (payload.rules ?? payload.state?.rules ?? []);
    const keys = new Set(rules.flatMap((r) => (r.segment === undefined ? [] : [r.segment])));
    return Object.fromEntries([...keys].map((key) => [key, this.#segments().digest(key)]));
  }

  #segments() {
    if (!this.segments) throw new FlagError('INVALID_VALUE', 'segments are not available', { where: 'segment' });
    return this.segments;
  }

  /** Actors are `<key>` or `<key>/<person>`; the same person through two ACTOR_KEYS keys is still one person. @param {string} a @param {string} b */
  static samePerson(a, b) {
    const person = (/** @type {string} */ x) => (x.includes('/') ? x.slice(x.indexOf('/') + 1) : null);
    const pa = person(a); const pb = person(b);
    return a === b || (pa !== null && pa === pb);
  }

  /** @param {string} id @returns {ChangeRow} */
  get(id) {
    const c = /** @type {ChangeRow|undefined} */ (this.stmt.get.get(id));
    if (!c) throw new FlagError('CHANGE_NOT_FOUND', `change "${id}" not found`);
    return c;
  }

  /**
   * Apply a pending change as a second person.
   * @param {string} id @param {string} actor @param {number} [now]
   */
  approve(id, actor, now = Date.now()) {
    const c = this.#pending(id, now);
    if (ChangeRequests.samePerson(c.requested_by, actor)) throw new FlagError('SELF_APPROVAL', 'a change needs the approval of someone other than its requester');
    const payload = JSON.parse(c.payload);
    // The environment's per-flag version moves on every state change and on every flag-level change
    // (archive, reshuffle); a segment's version on every edit; a request made against an older version
    // is not what the approver sees.
    const currentVersion = c.kind === 'segment' ? Number(this.#segments().get(c.flag_key).version) : Number(this.service.envState(c.flag_key, c.env).version);
    const sourceMoved = c.kind === 'copy' && Number(this.service.envState(c.flag_key, payload.from).version) !== payload.fromVersion;
    const pins = JSON.parse(c.segment_pins);
    const moved = c.kind === 'segment' || c.kind === 'flag' ? undefined : Object.entries(this.#pins(payload)).find(([key, digest]) => digest === null || digest !== pins[key]);
    if (currentVersion !== c.base_updated || sourceMoved || moved) {
      const what = c.kind === 'segment' ? 'segment' : moved ? `segment "${moved[0]}"` : `${sourceMoved ? 'source ' : ''}environment`;
      const note = `stale: the ${what} changed after the request`;
      this.db.transaction(() => {
        this.stmt.decide.run('rejected', actor, now, note, id);
        this.service.history.record({ key: ChangeRequests.#historyKey(c), env: c.env, action: 'change.rejected', actor, before: null, after: { change: id, note } }, now);
      });
      throw new FlagError('CHANGE_STALE', `the ${what} changed after this request; it was closed, request the change again`);
    }
    const by = `${actor} (approved ${c.id} by ${c.requested_by})`;
    // Decision and applied state commit together: an approval is never recorded without its effect, nor the reverse.
    return this.db.transaction(() => {
      /** @type {import('../types.js').EnvRow|null} */
      let state;
      if (c.kind === 'segment') {
        this.#segments().update(c.flag_key, { rules: payload.rules }, by, now);
        state = null;
      } else if (c.kind === 'flag') {
        if (payload.delete) {
          this.closeForFlag(c.flag_key, actor, 'flag deleted', now, id);
          this.service.remove(c.flag_key, by, now);
          state = null;
        } else {
          this.service.update(c.flag_key, payload, by, now);
          state = this.service.envState(c.flag_key, c.env);
        }
      } else state = this.service.updateEnv(c.flag_key, c.env, c.kind === 'update' ? payload : payload.state, by, now);
      this.stmt.decide.run('approved', actor, now, null, id);
      return { change: this.get(id), state };
    });
  }

  /**
   * Reject every other pending change of a flag that is being deleted, so none waits forever for a
   * flag that no longer exists. Inside the caller's transaction when there is one.
   * @param {string} key @param {string} actor @param {string} note @param {number} now @param {string} [except] The change being approved.
   */
  closeForFlag(key, actor, note, now, except) {
    return this.#close(/** @type {ChangeRow[]} */ (this.stmt.pendingFor.all(key)).filter((c) => c.id !== except), actor, note, now);
  }

  /**
   * The same for a segment that is being deleted. Left open, its request would fit a segment created
   * later under the same key, whose versions start over.
   * @param {string} key @param {string} actor @param {string} note @param {number} now
   */
  closeForSegment(key, actor, note, now) {
    return this.#close(/** @type {ChangeRow[]} */ (this.stmt.pendingForSegment.all(key)), actor, note, now);
  }

  /** @param {ChangeRow[]} rows @param {string} actor @param {string} note @param {number} now */
  #close(rows, actor, note, now) {
    const run = () => {
      for (const c of rows) {
        this.stmt.decide.run('rejected', actor, now, note, c.id);
        this.service.history.record({ key: ChangeRequests.#historyKey(c), env: c.env, action: 'change.rejected', actor, before: null, after: { change: c.id, note } }, now);
      }
      return rows.length;
    };
    return this.db.inTransaction ? run() : this.db.transaction(run);
  }

  /** Drop decided changes older than `before` (pending ones stay). @param {number} before */
  purge(before) {
    return Number(this.stmt.purge.run(before).changes);
  }

  /**
   * Turn a pending change down (or withdraw your own).
   * @param {string} id @param {string} actor @param {string|null} note @param {number} [now]
   */
  reject(id, actor, note, now = Date.now()) {
    const c = this.#pending(id, now);
    this.db.transaction(() => {
      this.stmt.decide.run('rejected', actor, now, note, id);
      this.service.history.record({ key: ChangeRequests.#historyKey(c), env: c.env, action: 'change.rejected', actor, before: null, after: { change: id, note } }, now);
    });
    return this.get(id);
  }

  /**
   * Newest first.
   * @param {{ status?: 'pending'|'approved'|'rejected'|'expired', key?: string, segment?: string, envs?: string[]|null, limit: number, before?: string }} q  `key`: changes of that flag; `segment`: changes of that segment; `before`: id cursor (ids sort by creation time).
   * @returns {ChangeRow[]}
   */
  list(q) {
    /** @type {string[]} */ const where = [];
    /** @type {(string|number)[]} */ const args = [];
    if (q.status) { where.push('status = ?'); args.push(q.status); }
    if (q.key) { where.push("flag_key = ? AND kind != 'segment'"); args.push(q.key); }
    if (q.segment) { where.push("flag_key = ? AND kind = 'segment'"); args.push(q.segment); }
    if (q.envs) { where.push(ChangeRequests.#IN_SCOPE); args.push(JSON.stringify(q.envs), JSON.stringify(q.envs)); }
    if (q.before) { where.push('id < ?'); args.push(q.before); }
    return /** @type {ChangeRow[]} */ (this.db.prepare(`SELECT * FROM changes ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`).all(...args, q.limit));
  }

  /** @param {string[]|null} [envs] Count only what a reader of these environments sees; null = all. */
  pendingCount(envs = null) {
    const scope = JSON.stringify(envs);
    return Number(/** @type {{ n: number }} */ (envs ? this.stmt.pendingCountIn.get(scope, scope) : this.stmt.pendingCount.get()).n);
  }

  /** A pending, unexpired request; a lapsed one is closed here and refused. @param {string} id @param {number} now */
  #pending(id, now) {
    let c = this.get(id);
    if (c.status === 'pending' && this.expiresAt(c) <= now) {
      this.expire(now);
      c = this.get(id);
      throw new FlagError('CHANGE_EXPIRED', `change "${id}" expired without a decision; request it again`);
    }
    if (c.status !== 'pending') throw new FlagError('CHANGE_CLOSED', `change "${id}" is already ${c.status}`);
    return c;
  }
}
