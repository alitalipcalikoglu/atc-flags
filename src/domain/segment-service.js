import { createHash } from 'node:crypto';
import { Cursor, Page } from '@atc-web/atc-service-core/pagination';
import { FlagError } from './errors.js';
import { FlagService } from './flag-service.js';

/** @typedef {import('../db.js').Database} Database */
/** @typedef {import('../store/segment-store.js').SegmentStore} SegmentStore */
/** @typedef {import('../store/flag-store.js').FlagStore} FlagStore */
/** @typedef {import('../store/history-store.js').HistoryStore} HistoryStore */
/** @typedef {import('./value-check.js').ValueCheck} ValueCheck */
/** @typedef {import('../types.js').SegmentRow} SegmentRow */

/**
 * Segments: named audiences (`beta-testers`, `eu-customers`) defined once by match-only rules and
 * referenced from flag rules by key. Segments are not per environment: changing one changes
 * evaluation in every environment, so every environment version is bumped. A segment that flag
 * rules reference cannot be deleted.
 */
export class SegmentService {
  /**
   * @param {object} deps
   * @param {Database} deps.db
   * @param {SegmentStore} deps.segments
   * @param {FlagStore} deps.flags
   * @param {HistoryStore} deps.history
   * @param {ValueCheck} deps.check
   * @param {string[]} deps.environments
   * @param {{ publish: (type: string, data?: unknown) => boolean }} [deps.publisher]
   */
  constructor({ db, segments, flags, history, check, environments, publisher }) {
    this.db = db;
    this.segments = segments;
    this.flags = flags;
    this.history = history;
    this.check = check;
    this.environments = environments;
    this.publisher = publisher ?? { publish: () => false };
  }

  /**
   * Run inside the caller's open transaction when there is one (a change approval wraps the decision
   * and the applied rules in one), else open our own.
   * @template T @param {() => T} fn @returns {T}
   */
  #tx(fn) {
    return this.db.inTransaction ? fn() : this.db.transaction(fn);
  }

  /** History rows of segments live under `segment:<key>`, apart from flag keys. @param {string} key */
  static historyKey(key) {
    return `segment:${key}`;
  }

  /**
   * @param {{ key: string, description?: string, rules?: unknown }} input
   * @param {string} actor
   * @param {number} [now]
   */
  create(input, actor, now = Date.now()) {
    if (!FlagService.KEY.test(input.key) || input.key.length > 80) throw new FlagError('INVALID_VALUE', 'key must be lower-case segments separated by . - or _, at most 80 characters', { where: 'key' });
    if (this.segments.exists(input.key)) throw new FlagError('SEGMENT_EXISTS', `segment "${input.key}" already exists`);
    const rules = this.check.segmentRules(input.rules ?? []);
    const row = this.#tx(() => {
      const created = this.segments.insert({ key: input.key, description: input.description ?? '', rules: JSON.stringify(rules), created_by: actor, created_at: now, updated_by: actor, updated_at: now });
      this.#bump();
      this.history.record({ key: SegmentService.historyKey(input.key), action: 'segment.create', actor, after: SegmentService.#meta(created) }, now);
      return created;
    });
    this.publisher.publish('segment.changed', { key: row.key, action: 'segment.create', actor });
    return row;
  }

  /** @param {string} key @returns {SegmentRow} */
  get(key) {
    const row = this.segments.get(key);
    if (!row) throw new FlagError('SEGMENT_NOT_FOUND', `segment "${key}" not found`);
    return row;
  }

  /**
   * @param {string} key
   * @param {{ description?: string, rules?: unknown }} patch
   * @param {string} actor
   * @param {number} [now]
   */
  update(key, patch, actor, now = Date.now()) {
    const row = this.get(key);
    const next = { ...row, updated_by: actor, updated_at: now };
    if (patch.description !== undefined) next.description = patch.description;
    if (patch.rules !== undefined) next.rules = JSON.stringify(this.check.segmentRules(patch.rules));
    const saved = this.#tx(() => {
      const updated = this.segments.update(next);
      if (next.rules !== row.rules) this.#bump();
      this.history.record({ key: SegmentService.historyKey(key), action: 'segment.update', actor, before: SegmentService.#meta(row), after: SegmentService.#meta(updated) }, now);
      return updated;
    });
    this.publisher.publish('segment.changed', { key, action: 'segment.update', actor });
    return saved;
  }

  /**
   * @param {string} key
   * @param {string} actor
   * @param {number} [now]
   */
  remove(key, actor, now = Date.now()) {
    const row = this.get(key);
    const flags = this.flags.referencing(key);
    if (flags.length) throw new FlagError('SEGMENT_IN_USE', `segment "${key}" is referenced by rules of ${flags.join(', ')}`, { flags });
    this.#tx(() => {
      this.segments.remove(key);
      this.history.record({ key: SegmentService.historyKey(key), action: 'segment.delete', actor, before: SegmentService.#meta(row) }, now);
    });
    this.publisher.publish('segment.changed', { key, action: 'segment.delete', actor });
  }

  /**
   * @param {{ q?: string }} filter
   * @param {{ limit: number, cursor?: string }} page
   */
  list(filter, { limit, cursor }) {
    const after = cursor === undefined ? undefined : Cursor.decode(cursor, FlagService.isKeyCursor).key;
    const rows = this.segments.list(filter, { limit: limit + 1, after });
    return Page.of(rows, limit, (last) => ({ key: last.key }));
  }

  /**
   * Digest of what a segment matches now; null when it does not exist. By content, not version: a
   * segment that is deleted and created again starts at version 1 once more.
   * @param {string} key @returns {string|null}
   */
  digest(key) {
    const row = this.segments.get(key);
    return row ? createHash('sha256').update(row.rules).digest('hex') : null;
  }

  /** Flags whose rules reference the segment, in any environment or in those given. @param {string} key @param {string[]|null} [envs] */
  usedBy(key, envs = null) {
    return this.flags.referencing(key, envs);
  }

  /** A segment is shared by every environment: its change invalidates every cached rule set. */
  #bump() {
    for (const env of this.environments) this.flags.touch(env);
  }

  /** @param {SegmentRow} r */
  static #meta(r) {
    return { description: r.description, rules: JSON.parse(r.rules) };
  }
}
