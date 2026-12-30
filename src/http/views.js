import { FlagService } from '../domain/flag-service.js';

/** @typedef {import('../types.js').FlagRow} FlagRow */
/** @typedef {import('../types.js').EnvRow} EnvRow */
/** @typedef {import('../types.js').HistoryRow} HistoryRow */

/** Response shapes. */
export class Views {
  /** @param {number} t */
  static iso(t) {
    return new Date(Number(t)).toISOString();
  }

  /**
   * @param {FlagRow} f
   * @param {EnvRow[]} [envs]
   * @param {boolean} [stale]
   */
  static flag(f, envs, stale = false) {
    return {
      key: f.key, kind: f.kind, description: f.description, tags: /** @type {string[]} */ (JSON.parse(f.tags)), archived: f.archived === 1,
      prerequisites: FlagService.prerequisitesOf(f), stale,
      createdBy: f.created_by, createdAt: Views.iso(f.created_at), updatedAt: Views.iso(f.updated_at),
      ...(envs ? { environments: Object.fromEntries(envs.map((e) => [e.env, Views.env(e)])) } : {}),
    };
  }

  /** @param {import('../types.js').SegmentRow} s @param {string[]} [usedBy] */
  static segment(s, usedBy) {
    return {
      key: s.key, description: s.description, rules: JSON.parse(s.rules), version: Number(s.version),
      createdBy: s.created_by, createdAt: Views.iso(s.created_at), updatedBy: s.updated_by, updatedAt: Views.iso(s.updated_at),
      ...(usedBy ? { usedBy } : {}),
    };
  }

  /** @param {EnvRow} e */
  static env(e) {
    return { ...FlagService.state(e), version: Number(e.version), updatedBy: e.updated_by, updatedAt: Views.iso(e.updated_at) };
  }

  /** @param {import('../domain/change-requests.js').ChangeRow} c @param {number} expiresAt */
  static change(c, expiresAt) {
    return { id: c.id, key: c.flag_key, env: c.env, kind: c.kind, payload: JSON.parse(c.payload), status: c.status, requestedBy: c.requested_by, requestedAt: Views.iso(c.requested_at), expiresAt: Views.iso(expiresAt), decidedBy: c.decided_by, decidedAt: c.decided_at === null ? null : Views.iso(c.decided_at), note: c.note };
  }

  /** @param {HistoryRow} h @param {string[]|null} [envs] The environments the reader may see; null = all. */
  static history(h, envs = null) {
    const after = h.after === null ? null : JSON.parse(h.after);
    if (envs && Array.isArray(after?.enabledIn)) {
      after.enabledIn = after.enabledIn.filter((/** @type {string} */ e) => envs.includes(e));
      after.enabled = after.enabledIn.length > 0;
    }
    return { seq: Number(h.id), key: h.key, env: h.env, action: h.action, actor: h.actor, before: h.before === null ? null : JSON.parse(h.before), after, at: Views.iso(h.at) };
  }
}
