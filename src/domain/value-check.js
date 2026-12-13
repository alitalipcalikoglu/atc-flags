import { FlagError } from './errors.js';

/** @typedef {import('../types.js').FlagKind} FlagKind */
/** @typedef {import('../types.js').Rule} Rule */
/** @typedef {import('../types.js').SegmentRule} SegmentRule */
/** @typedef {import('../types.js').Match} Match */
/** @typedef {import('../types.js').Variation} Variation */
/** @typedef {import('../types.js').Prerequisite} Prerequisite */

/** Checks values, rules, variations and prerequisites against a flag's kind and size limits. */
export class ValueCheck {
  static RULE_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
  static ATTR_KEY = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;
  static KEY = /^[a-z0-9]+([.\-_][a-z0-9]+)*$/;
  static MAX_LIST = 1_000;
  static MAX_RULES = 100;
  static MAX_VARIATIONS = 10;
  static MAX_PREREQUISITES = 10;

  /** @param {number} maxBytes */
  constructor(maxBytes) {
    this.maxBytes = maxBytes;
  }

  /**
   * @param {FlagKind} kind
   * @param {unknown} v
   * @param {string} where
   */
  value(kind, v, where) {
    const ok = kind === 'boolean' ? typeof v === 'boolean'
      : kind === 'string' ? typeof v === 'string'
      : kind === 'number' ? typeof v === 'number' && Number.isFinite(v)
      : v !== undefined && (v === null || typeof v !== 'function');
    if (!ok) throw new FlagError('INVALID_VALUE', `${where} must be a ${kind}`, { where, kind });
    const bytes = Buffer.byteLength(JSON.stringify(v));
    if (bytes > this.maxBytes) throw new FlagError('VALUE_TOO_LARGE', `${where} is ${bytes} bytes, limit ${this.maxBytes}`, { where, bytes, max: this.maxBytes });
    return v;
  }

  /**
   * Normalises a rule list: ids unique, emails lower-cased, lists bounded, segments known.
   * @param {FlagKind} kind
   * @param {unknown} raw
   * @param {(key: string) => boolean} [segmentExists]  Resolver for `segment` references; none means segments are refused.
   * @returns {Rule[]}
   */
  rules(kind, raw, segmentExists = () => false) {
    const ids = new Set();
    return ValueCheck.#list(raw, 'rules').map((r, i) => {
      const where = `rules[${i}]`;
      const o = ValueCheck.#ruleHead(r, where, ids);
      const match = o.match === undefined ? undefined : ValueCheck.match(o.match, `${where}.match`);
      let segment;
      if (o.segment !== undefined) {
        if (typeof o.segment !== 'string' || !ValueCheck.KEY.test(o.segment) || o.segment.length > 80) throw new FlagError('INVALID_RULE', `${where}.segment must be a segment key`);
        if (!segmentExists(o.segment)) throw new FlagError('INVALID_RULE', `${where}.segment "${o.segment}" does not exist`, { segment: o.segment });
        segment = o.segment;
      }
      if (!match && !segment) throw new FlagError('INVALID_RULE', `${where} must name a segment or a match with at least one of userIds, emails, attrs`);
      if (match && ValueCheck.#empty(match)) throw new FlagError('INVALID_RULE', `${where}.match must name at least one of userIds, emails, attrs`);
      return { id: o.id, ...(o.name !== undefined ? { name: o.name } : {}), ...(match ? { match } : {}), ...(segment ? { segment } : {}), value: this.value(kind, o.value, `${where}.value`) };
    });
  }

  /**
   * Normalises a segment's rules: like flag rules, without values or segment references.
   * @param {unknown} raw
   * @returns {SegmentRule[]}
   */
  segmentRules(raw) {
    const ids = new Set();
    return ValueCheck.#list(raw, 'rules').map((r, i) => {
      const where = `rules[${i}]`;
      const o = ValueCheck.#ruleHead(r, where, ids);
      if (o.value !== undefined || o.segment !== undefined) throw new FlagError('INVALID_RULE', `${where} of a segment carries a match only (no value, no segment)`);
      const match = ValueCheck.match(o.match, `${where}.match`);
      if (ValueCheck.#empty(match)) throw new FlagError('INVALID_RULE', `${where}.match must name at least one of userIds, emails, attrs`);
      return { id: o.id, ...(o.name !== undefined ? { name: o.name } : {}), match };
    });
  }

  /**
   * Multivariate variations: unique keys, kind-checked values, integer weights summing to 100; empty clears them.
   * @param {FlagKind} kind
   * @param {unknown} raw
   * @returns {Variation[]}
   */
  variations(kind, raw) {
    if (!Array.isArray(raw)) throw new FlagError('INVALID_VALUE', 'variations must be an array', { where: 'variations' });
    if (raw.length === 0) return [];
    if (kind === 'boolean') throw new FlagError('INVALID_VALUE', 'a boolean flag has no variations; use string, number or json', { where: 'variations' });
    if (raw.length < 2 || raw.length > ValueCheck.MAX_VARIATIONS) throw new FlagError('INVALID_VALUE', `variations must hold 2..${ValueCheck.MAX_VARIATIONS} entries`, { where: 'variations' });
    const keys = new Set();
    let sum = 0;
    const out = raw.map((v, i) => {
      const where = `variations[${i}]`;
      if (typeof v !== 'object' || v === null) throw new FlagError('INVALID_VALUE', `${where} must be an object`, { where });
      const o = /** @type {Record<string, unknown>} */ (v);
      if (typeof o.key !== 'string' || !ValueCheck.RULE_ID.test(o.key)) throw new FlagError('INVALID_VALUE', `${where}.key must match [a-z0-9][a-z0-9_-]{0,39}`, { where });
      if (keys.has(o.key)) throw new FlagError('INVALID_VALUE', `${where}.key "${o.key}" is duplicated`, { where });
      keys.add(o.key);
      if (typeof o.weight !== 'number' || !Number.isInteger(o.weight) || o.weight < 0 || o.weight > 100) throw new FlagError('INVALID_VALUE', `${where}.weight must be an integer 0..100`, { where });
      sum += o.weight;
      return { key: o.key, value: this.value(kind, o.value, `${where}.value`), weight: o.weight };
    });
    if (sum !== 100) throw new FlagError('INVALID_VALUE', `variation weights must sum to 100 (got ${sum})`, { where: 'variations', sum });
    return out;
  }

  /**
   * Prerequisite list shape: unique flag keys, optional variation keys. Existence and cycles are the service's job.
   * @param {unknown} raw
   * @returns {Prerequisite[]}
   */
  static prerequisites(raw) {
    if (!Array.isArray(raw) || raw.length > ValueCheck.MAX_PREREQUISITES) throw new FlagError('INVALID_VALUE', `prerequisites must be an array of at most ${ValueCheck.MAX_PREREQUISITES} entries`, { where: 'prerequisites' });
    const seen = new Set();
    return raw.map((p, i) => {
      const where = `prerequisites[${i}]`;
      if (typeof p !== 'object' || p === null) throw new FlagError('INVALID_VALUE', `${where} must be an object`, { where });
      const o = /** @type {Record<string, unknown>} */ (p);
      if (typeof o.flagKey !== 'string' || !ValueCheck.KEY.test(o.flagKey) || o.flagKey.length > 80) throw new FlagError('INVALID_VALUE', `${where}.flagKey must be a flag key`, { where });
      if (seen.has(o.flagKey)) throw new FlagError('INVALID_VALUE', `${where}.flagKey "${o.flagKey}" is duplicated`, { where });
      seen.add(o.flagKey);
      if (o.variation !== undefined && (typeof o.variation !== 'string' || !ValueCheck.RULE_ID.test(o.variation))) throw new FlagError('INVALID_VALUE', `${where}.variation must be a variation key`, { where });
      return { flagKey: o.flagKey, ...(o.variation !== undefined ? { variation: o.variation } : {}) };
    });
  }

  /**
   * Normalises one match block.
   * @param {unknown} raw @param {string} where
   * @returns {Match}
   */
  static match(raw, where) {
    const m = /** @type {Record<string, unknown>} */ (typeof raw === 'object' && raw !== null ? raw : {});
    /** @type {Match} */
    const match = {};
    if (m.userIds !== undefined) match.userIds = ValueCheck.#strings(m.userIds, `${where}.userIds`);
    if (m.emails !== undefined) match.emails = [...new Set(ValueCheck.#strings(m.emails, `${where}.emails`).map((e) => e.toLowerCase()))];
    if (m.attrs !== undefined) {
      if (typeof m.attrs !== 'object' || m.attrs === null || Array.isArray(m.attrs)) throw new FlagError('INVALID_RULE', `${where}.attrs must be an object`);
      match.attrs = {};
      for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (m.attrs))) {
        if (!ValueCheck.ATTR_KEY.test(k)) throw new FlagError('INVALID_RULE', `${where}.attrs key "${k}" is not a valid attribute name`);
        match.attrs[k] = ValueCheck.#strings(v, `${where}.attrs.${k}`);
      }
    }
    return match;
  }

  /** @param {Match} m */
  static #empty(m) {
    return !m.userIds?.length && !m.emails?.length && !Object.keys(m.attrs ?? {}).length;
  }

  /** @param {unknown} raw @param {string} what @returns {unknown[]} */
  static #list(raw, what) {
    if (!Array.isArray(raw)) throw new FlagError('INVALID_RULE', `${what} must be an array`);
    if (raw.length > ValueCheck.MAX_RULES) throw new FlagError('INVALID_RULE', `at most ${ValueCheck.MAX_RULES} ${what}`);
    return raw;
  }

  /**
   * Common head of flag and segment rules: object, unique id, optional name.
   * @param {unknown} r @param {string} where @param {Set<string>} ids
   * @returns {Record<string, unknown> & { id: string, name?: string }}
   */
  static #ruleHead(r, where, ids) {
    if (typeof r !== 'object' || r === null) throw new FlagError('INVALID_RULE', `${where} must be an object`);
    const o = /** @type {Record<string, unknown>} */ (r);
    if (typeof o.id !== 'string' || !ValueCheck.RULE_ID.test(o.id)) throw new FlagError('INVALID_RULE', `${where}.id must match [a-z0-9][a-z0-9_-]{0,39}`);
    if (ids.has(o.id)) throw new FlagError('INVALID_RULE', `${where}.id "${o.id}" is duplicated`);
    ids.add(o.id);
    if (o.name !== undefined && (typeof o.name !== 'string' || o.name.length > 120)) throw new FlagError('INVALID_RULE', `${where}.name must be a string of at most 120 characters`);
    return /** @type {Record<string, unknown> & { id: string, name?: string }} */ (o);
  }

  /**
   * @param {unknown} v
   * @param {string} where
   */
  static #strings(v, where) {
    if (!Array.isArray(v) || v.length > ValueCheck.MAX_LIST || v.some((x) => typeof x !== 'string' || x.length === 0 || x.length > 254)) {
      throw new FlagError('INVALID_RULE', `${where} must be an array of up to ${ValueCheck.MAX_LIST} non-empty strings`);
    }
    return [...new Set(/** @type {string[]} */ (v))];
  }
}
