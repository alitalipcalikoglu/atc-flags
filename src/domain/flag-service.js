import { randomBytes } from 'node:crypto';
import { Cursor, Page } from '@atc-web/atc-service-core/pagination';
import { FlagError } from './errors.js';
import { Evaluator } from './evaluator.js';
import { ValueCheck } from './value-check.js';

/** @typedef {import('../db.js').Database} Database */
/** @typedef {import('../store/flag-store.js').FlagStore} FlagStore */
/** @typedef {import('../store/history-store.js').HistoryStore} HistoryStore */
/** @typedef {import('../types.js').FlagRow} FlagRow */
/** @typedef {import('../types.js').EnvRow} EnvRow */
/** @typedef {import('../types.js').EnvState} EnvState */
/** @typedef {import('../types.js').FlagKind} FlagKind */
/** @typedef {import('../types.js').Context} Context */
/** @typedef {import('../types.js').Evaluation} Evaluation */
/** @typedef {import('../types.js').Prerequisite} Prerequisite */
/** @typedef {import('../types.js').SegmentRule} SegmentRule */
/** @typedef {import('../store/segment-store.js').SegmentStore} SegmentStore */
/** @typedef {{ salt: string, kind: FlagKind, prerequisites: Prerequisite[], state: EnvState }} CachedFlag */
/** @typedef {{ version: number, states: Map<string, CachedFlag>, segments: Map<string, SegmentRule[]> }} EnvCache */

/**
 * @typedef {object} CreateInput
 * @property {string} key
 * @property {FlagKind} kind
 * @property {string} [description]
 * @property {string[]} [tags]
 * @property {unknown} [value]      Initial `value` for every environment (kind default otherwise).
 * @property {unknown} [offValue]   Initial `offValue` for every environment.
 * @property {boolean} [enabled]    Initial `enabled` for every environment (default false).
 * @property {unknown} [prerequisites]  Flags this one depends on (see {@link Prerequisite}).
 */

/** Use-cases: flag lifecycle, per-environment state, evaluation, snapshots, history. */
export class FlagService {
  static KEY = /^[a-z0-9]+([.\-_][a-z0-9]+)*$/;

  /**
   * @param {object} deps
   * @param {Database} deps.db
   * @param {FlagStore} deps.flags
   * @param {HistoryStore} deps.history
   * @param {ValueCheck} deps.check
   * @param {string[]} deps.environments
   * @param {{ publish: (type: string, data?: unknown) => boolean }} [deps.publisher]
   * @param {string[]} [deps.protectedEnvs]
   * @param {SegmentStore} [deps.segments]
   * @param {number} [deps.staleAfterDays]
   */
  constructor({ db, flags, history, check, environments, publisher, protectedEnvs = [], segments, staleAfterDays = 30 }) {
    /** Environments a new flag never starts enabled in: turning it on there is a reviewed change. */
    this.protectedEnvs = protectedEnvs;
    this.db = db;
    this.flags = flags;
    this.history = history;
    this.check = check;
    this.environments = environments;
    this.segments = segments ?? null;
    this.staleAfterDays = staleAfterDays;
    this.publisher = publisher ?? { publish: () => false };
    /** Evaluations since the last flush, per environment (the rest is in `eval_counts`). @type {Map<string, number>} */
    this.evaluations = new Map();
    /** Latest evaluation time per flag since the last flush (the rest is in `flag_evals`). @type {Map<string, number>} */
    this.lastEvaluated = new Map();
    /** Cached environment states keyed by env; invalidated by version. @type {Map<string, EnvCache>} */
    this.cache = new Map();
  }

  /** Resolver flag rules use to check `segment` references. @returns {(key: string) => boolean} */
  get segmentExists() {
    const store = this.segments;
    return store ? (key) => store.exists(key) : () => false;
  }

  /** @param {FlagKind} kind */
  static defaultValue(kind) {
    return kind === 'boolean' ? false : kind === 'string' ? '' : kind === 'number' ? 0 : null;
  }

  /** @param {FlagKind} kind */
  static defaultOn(kind) {
    return kind === 'boolean' ? true : FlagService.defaultValue(kind);
  }

  /** @param {string} env */
  assertEnv(env) {
    if (!this.environments.includes(env)) throw new FlagError('UNKNOWN_ENV', `unknown environment "${env}"`, { environments: this.environments });
  }

  /**
   * @param {CreateInput} input
   * @param {string} actor
   * @param {number} [now]
   */
  create(input, actor, now = Date.now()) {
    if (!FlagService.KEY.test(input.key) || input.key.length > 80) throw new FlagError('INVALID_VALUE', 'key must be lower-case segments separated by . - or _, at most 80 characters', { where: 'key' });
    if (this.flags.flag(input.key)) throw new FlagError('FLAG_EXISTS', `flag "${input.key}" already exists`);
    const value = this.check.value(input.kind, input.value ?? FlagService.defaultOn(input.kind), 'value');
    const offValue = this.check.value(input.kind, input.offValue ?? FlagService.defaultValue(input.kind), 'offValue');
    const prerequisites = input.prerequisites === undefined ? [] : this.validatePrerequisites(input.key, input.prerequisites);
    const created = this.db.transaction(() => {
      const row = this.flags.insertFlag({
        key: input.key, kind: input.kind, description: input.description ?? '', tags: FlagService.#tags(input.tags), archived: 0,
        rollout_salt: randomBytes(8).toString('hex'), prerequisites: JSON.stringify(prerequisites), created_by: actor, created_at: now, updated_at: now,
      });
      for (const env of this.environments) this.#insertState(row, env, { enabled: input.enabled === true && !this.protectedEnvs.includes(env), value, offValue }, actor, now);
      // History records what was stored: a protected environment never starts enabled, whatever was asked.
      const enabledIn = input.enabled ? this.environments.filter((env) => !this.protectedEnvs.includes(env)) : [];
      this.history.record({ key: row.key, action: 'flag.create', actor, after: { kind: row.kind, description: row.description, tags: JSON.parse(row.tags), enabled: enabledIn.length > 0, enabledIn, value, offValue, prerequisites } }, now);
      return row;
    });
    this.#changed('flag.create', input.key, null, actor);
    return created;
  }

  /** A flag's first state in an environment. @param {FlagRow} flag @param {string} env @param {{ enabled: boolean, value: unknown, offValue: unknown }} s @param {string} actor @param {number} now */
  #insertState(flag, env, { enabled, value, offValue }, actor, now) {
    return this.flags.insertEnv({ key: flag.key, env, enabled: enabled ? 1 : 0, value: JSON.stringify(value), off_value: JSON.stringify(offValue), percentage: 100, rules: '[]', variations: '[]', updated_by: actor, updated_at: now });
  }

  /**
   * Give every flag a state in every configured environment, called at start: one that was added to
   * `FLAGS_ENVIRONMENTS`, or added back after flags were created without it, starts disabled with the
   * defaults of the flag's kind, like a flag created without values. States that exist are not touched.
   * @param {number} [now]
   * @returns {Record<string, number>} states added per environment
   */
  addMissingStates(now = Date.now()) {
    return this.db.transaction(() => {
      /** @type {Record<string, number>} */
      const added = {};
      for (const env of this.environments) {
        for (const flag of this.flags.withoutEnv(env)) {
          const row = this.#insertState(flag, env, { enabled: false, value: FlagService.defaultOn(flag.kind), offValue: FlagService.defaultValue(flag.kind) }, 'system', now);
          this.history.record({ key: flag.key, env, action: 'env.create', actor: 'system', after: FlagService.state(row) }, now);
          added[env] = (added[env] ?? 0) + 1;
        }
      }
      return added;
    });
  }

  /**
   * Run inside the caller's open transaction when there is one (a change approval wraps the decision
   * and the applied state in one), else open our own.
   * @template T @param {() => T} fn @returns {T}
   */
  #tx(fn) {
    return this.db.inTransaction ? fn() : this.db.transaction(fn);
  }

  /** @param {string} key */
  get(key) {
    const row = this.flags.flag(key);
    if (!row) throw new FlagError('FLAG_NOT_FOUND', `flag "${key}" not found`);
    return row;
  }

  /**
   * Check a prerequisite list for `key`: every flag exists and is not archived (an archived flag is
   * never on, so the dependent could never be either), none is the flag itself, and following
   * prerequisites from them never leads back to `key` (`PREREQUISITE_CYCLE`).
   * @param {string} key @param {unknown} raw
   * @returns {Prerequisite[]}
   */
  validatePrerequisites(key, raw) {
    const list = ValueCheck.prerequisites(raw);
    const flags = this.flags.salts();
    const archived = new Set(flags.filter((f) => f.archived).map((f) => f.key));
    const graph = new Map(flags.map((f) => [f.key, /** @type {Prerequisite[]} */ (JSON.parse(f.prerequisites)).map((p) => p.flagKey)]));
    for (const p of list) {
      if (p.flagKey === key) throw new FlagError('PREREQUISITE_CYCLE', `"${key}" cannot be its own prerequisite`, { path: [key, key] });
      if (!graph.has(p.flagKey)) throw new FlagError('INVALID_VALUE', `prerequisite flag "${p.flagKey}" does not exist`, { where: 'prerequisites', flagKey: p.flagKey });
      if (archived.has(p.flagKey)) throw new FlagError('INVALID_VALUE', `prerequisite flag "${p.flagKey}" is archived`, { where: 'prerequisites', flagKey: p.flagKey });
      const path = FlagService.#pathTo(graph, p.flagKey, key);
      if (path) throw new FlagError('PREREQUISITE_CYCLE', `prerequisite "${p.flagKey}" depends on "${key}" (${[key, ...path].join(' -> ')})`, { path: [key, ...path] });
    }
    return list;
  }

  /**
   * Depth-first walk along prerequisites from `from`; the path ending in `target`, or null.
   * @param {Map<string, string[]>} graph @param {string} from @param {string} target @param {Set<string>} [seen]
   * @returns {string[]|null}
   */
  static #pathTo(graph, from, target, seen = new Set()) {
    if (from === target) return [from];
    if (seen.has(from)) return null;
    seen.add(from);
    for (const next of graph.get(from) ?? []) {
      const path = FlagService.#pathTo(graph, next, target, seen);
      if (path) return [from, ...path];
    }
    return null;
  }

  /** Refuse to retire a flag other flags depend on (`FLAG_IN_USE`). @param {string} key @param {string} what */
  #assertNotInUse(key, what) {
    const dependents = this.flags.dependents(key);
    if (dependents.length) throw new FlagError('FLAG_IN_USE', `"${key}" cannot be ${what}: ${dependents.join(', ')} list it as a prerequisite`, { dependents });
  }

  /**
   * @param {string} key
   * @param {{ description?: string, tags?: string[], archived?: boolean, reshuffle?: boolean, prerequisites?: unknown }} patch
   * @param {string} actor
   * @param {number} [now]
   */
  update(key, patch, actor, now = Date.now()) {
    const row = this.get(key);
    const next = { ...row, updated_at: now };
    if (patch.description !== undefined) next.description = patch.description;
    if (patch.tags !== undefined) next.tags = FlagService.#tags(patch.tags);
    if (patch.archived !== undefined) next.archived = patch.archived ? 1 : 0;
    if (patch.reshuffle) next.rollout_salt = randomBytes(8).toString('hex');
    if (patch.prerequisites !== undefined) next.prerequisites = JSON.stringify(this.validatePrerequisites(key, patch.prerequisites));
    else if (next.archived === 0 && row.archived === 1) this.validatePrerequisites(key, FlagService.prerequisitesOf(row)); // it comes back into use with them
    if (next.archived === 1 && row.archived === 0) this.#assertNotInUse(key, 'archived');
    const semantic = next.archived !== row.archived || Boolean(patch.reshuffle) || next.prerequisites !== row.prerequisites;
    this.#tx(() => {
      this.flags.updateFlag(next);
      if (semantic) {
        for (const env of this.environments) this.flags.touch(env);
        this.flags.bumpFlagEnvs(key, actor, now);
      }
      this.history.record({ key, action: 'flag.update', actor, before: FlagService.#meta(row), after: FlagService.#meta(next) }, now);
    });
    this.#changed('flag.update', key, null, actor);
    return next;
  }

  /**
   * @param {string} key
   * @param {string} actor
   * @param {number} [now]
   */
  remove(key, actor, now = Date.now()) {
    const row = this.get(key);
    this.#assertNotInUse(key, 'deleted');
    this.#tx(() => {
      this.flags.deleteFlag(key);
      for (const env of this.environments) this.flags.touch(env);
      this.history.record({ key, action: 'flag.delete', actor, before: FlagService.#meta(row) }, now);
    });
    this.#changed('flag.delete', key, null, actor);
  }

  /**
   * @param {string} key
   * @param {string} env
   */
  envState(key, env) {
    this.assertEnv(env);
    const row = this.flags.env(key, env);
    if (!row) throw new FlagError('FLAG_NOT_FOUND', `flag "${key}" not found`);
    return row;
  }

  /**
   * Check an environment patch without applying it (for change requests).
   * @param {string} key @param {{ value?: unknown, offValue?: unknown, rules?: unknown, variations?: unknown }} patch
   */
  validateEnvPatch(key, patch) {
    const flag = this.get(key);
    if (patch.value !== undefined) this.check.value(flag.kind, patch.value, 'value');
    if (patch.offValue !== undefined) this.check.value(flag.kind, patch.offValue, 'offValue');
    if (patch.rules !== undefined) this.check.rules(flag.kind, patch.rules, this.segmentExists);
    if (patch.variations !== undefined) this.check.variations(flag.kind, patch.variations);
  }

  /**
   * Partial update of one environment's state; every given field is validated against the kind.
   * @param {string} key
   * @param {string} env
   * @param {{ enabled?: boolean, value?: unknown, offValue?: unknown, percentage?: number, rules?: unknown, variations?: unknown }} patch
   * @param {string} actor
   * @param {number} [now]
   */
  updateEnv(key, env, patch, actor, now = Date.now()) {
    const flag = this.get(key);
    const row = this.envState(key, env);
    const next = { ...row, updated_by: actor, updated_at: now };
    if (patch.enabled !== undefined) next.enabled = patch.enabled ? 1 : 0;
    if (patch.value !== undefined) next.value = JSON.stringify(this.check.value(flag.kind, patch.value, 'value'));
    if (patch.offValue !== undefined) next.off_value = JSON.stringify(this.check.value(flag.kind, patch.offValue, 'offValue'));
    if (patch.percentage !== undefined) next.percentage = patch.percentage;
    if (patch.rules !== undefined) next.rules = JSON.stringify(this.check.rules(flag.kind, patch.rules, this.segmentExists));
    if (patch.variations !== undefined) next.variations = JSON.stringify(this.check.variations(flag.kind, patch.variations));
    const saved = this.#tx(() => {
      const updated = this.flags.updateEnv(next);
      this.history.record({ key, env, action: 'env.update', actor, before: FlagService.state(row), after: FlagService.state(updated) }, now);
      return updated;
    });
    this.#changed('env.update', key, env, actor, saved);
    return saved;
  }

  /**
   * Copy one environment's state onto another (promote staging → prod).
   * @param {string} key
   * @param {string} from
   * @param {string} to
   * @param {string} actor
   * @param {number} [now]
   */
  copyEnv(key, from, to, actor, now = Date.now()) {
    const src = this.envState(key, from);
    const dst = this.envState(key, to);
    const saved = this.#tx(() => {
      const copied = this.flags.updateEnv({ ...dst, enabled: src.enabled, value: src.value, off_value: src.off_value, percentage: src.percentage, rules: src.rules, variations: src.variations, updated_by: actor, updated_at: now });
      this.history.record({ key, env: to, action: 'env.copy', actor, before: FlagService.state(dst), after: { from, ...FlagService.state(copied) } }, now);
      return copied;
    });
    this.#changed('env.copy', key, to, actor, saved);
    return saved;
  }

  /**
   * @param {{ q?: string, tag?: string, archived?: boolean, kind?: string, stale?: boolean }} filter
   * @param {{ limit: number, cursor?: string }} page
   * @param {number} [now]
   */
  list(filter, { limit, cursor }, now = Date.now()) {
    const after = cursor === undefined ? undefined : Cursor.decode(cursor, FlagService.isKeyCursor).key;
    const { stale, ...rest } = filter;
    const rows = this.flags.list({ ...rest, ...(stale ? { stale: { cutoff: this.staleCutoff(now) } } : {}) }, { limit: limit + 1, after });
    return Page.of(rows, limit, (last) => ({ key: last.key }));
  }

  /**
   * Shape of the opaque cursor of the key-ordered lists (flags, segments): `{ key }`.
   * @param {Record<string, unknown>} p
   * @returns {p is { key: string }}
   */
  static isKeyCursor(p) {
    return typeof p.key === 'string' && p.key.length <= 128 && FlagService.KEY.test(p.key);
  }

  /**
   * Every non-archived flag of an environment with its rollout salt, cached by version.
   * @param {string} env
   */
  #states(env) {
    this.assertEnv(env);
    const version = this.flags.version(env);
    const cached = this.cache.get(env);
    if (cached && cached.version === version) return cached;
    /** @type {Map<string, CachedFlag>} */
    const states = new Map();
    const meta = new Map(this.flags.salts().map((s) => [s.key, s]));
    for (const row of this.flags.envsIn(env)) {
      const m = meta.get(row.key);
      if (!m || m.archived) continue;
      states.set(row.key, { salt: m.rollout_salt, kind: m.kind, prerequisites: JSON.parse(m.prerequisites), state: FlagService.state(row) });
    }
    const segments = new Map((this.segments?.all() ?? []).map((s) => [s.key, /** @type {SegmentRule[]} */ (JSON.parse(s.rules))]));
    const entry = { version, states, segments };
    this.cache.set(env, entry);
    return entry;
  }

  /** Lifetime evaluations of an environment: stored total plus what has not been flushed yet. @param {string} env */
  evaluationTotal(env) {
    return this.flags.evaluationsOf(env) + (this.evaluations.get(env) ?? 0);
  }

  /** Move the in-memory evaluation counts and last-evaluated times into the database. Called on a timer and at shutdown. */
  flushEvaluations() {
    if (this.evaluations.size === 0 && this.lastEvaluated.size === 0) return;
    const pending = [...this.evaluations];
    const seen = [...this.lastEvaluated];
    this.db.transaction(() => {
      for (const [env, n] of pending) this.flags.addEvaluations(env, n);
      for (const [key, at] of seen) if (this.flags.flag(key)) this.flags.markEvaluated(key, at);
    });
    // Cleared only once the counts are on disk: a failed transaction keeps them for the next flush.
    for (const [env, n] of pending) {
      const left = (this.evaluations.get(env) ?? 0) - n;
      if (left > 0) this.evaluations.set(env, left); else this.evaluations.delete(env);
    }
    for (const [key, at] of seen) if (this.lastEvaluated.get(key) === at) this.lastEvaluated.delete(key);
  }

  /** Remember that these flags were just evaluated (flushed with the counts). @param {Iterable<string>} keys @param {number} now */
  #touchEvaluated(keys, now) {
    for (const key of keys) this.lastEvaluated.set(key, now);
  }

  /** Timestamp before which an un-evaluated or fully-on flag counts as stale. @param {number} [now] */
  staleCutoff(now = Date.now()) {
    return now - this.staleAfterDays * 86_400_000;
  }

  /**
   * Keys of the stale flags: active, older than `STALE_AFTER_DAYS`, and either not evaluated since
   * then or enabled at 100 % in every environment since before then. Reads the flushed times plus
   * what is still in memory.
   * @param {number} [now]
   * @returns {Set<string>}
   */
  staleKeys(now = Date.now()) {
    const cutoff = this.staleCutoff(now);
    const stale = new Set(this.flags.staleKeys(cutoff));
    for (const [key, at] of this.lastEvaluated) if (at >= cutoff && stale.has(key) && !this.#fullyOnSince(key, cutoff)) stale.delete(key);
    return stale;
  }

  /** @param {string} key @param {number} cutoff */
  #fullyOnSince(key, cutoff) {
    return this.flags.envsOf(key).every((e) => e.enabled === 1 && Number(e.percentage) === 100 && Number(e.updated_at) < cutoff);
  }

  /**
   * Evaluate every (or the requested) flags for a context.
   * @param {string} env
   * @param {Context} ctx
   * @param {string[]} [keys]
   * @param {number} [now]
   * @returns {{ version: number, results: Record<string, Evaluation> }}
   */
  evaluate(env, ctx, keys, now = Date.now()) {
    const entry = this.#states(env);
    this.evaluations.set(env, (this.evaluations.get(env) ?? 0) + 1);
    /** @type {Record<string, Evaluation>} */
    const results = {};
    const wanted = keys ?? [...entry.states.keys()];
    /** @type {Map<string, Evaluation|null>} */
    const decided = new Map();
    for (const key of wanted) results[key] = FlagService.evaluateOne(entry, key, ctx, decided);
    this.#touchEvaluated(wanted.filter((k) => entry.states.has(k)), now);
    return { version: entry.version, results };
  }

  /**
   * One flag against a cached environment: every prerequisite must evaluate on (reasons `rule`,
   * `default`, `rollout`, `variation`) and, when the prerequisite names a variation, to that
   * variation; otherwise the flag serves `offValue` with reason `prerequisite`. `decided` holds the
   * results for this context, so a flag reached over several paths is decided once: the same answer
   * on each, and no work that multiplies per level. Null marks a flag still being decided; cycles
   * are refused on write, meeting one means a corrupted store.
   * @param {EnvCache} entry @param {string} key @param {Context} ctx @param {Map<string, Evaluation|null>} decided
   * @returns {Evaluation}
   */
  static evaluateOne(entry, key, ctx, decided) {
    const s = entry.states.get(key);
    const known = decided.get(key);
    if (known) return known;
    if (!s || known === null) return { value: null, reason: 'missing' };
    decided.set(key, null);
    const result = FlagService.#decide(entry, s, ctx, decided);
    decided.set(key, result);
    return result;
  }

  /** @param {EnvCache} entry @param {any} s The flag's cached state. @param {Context} ctx @param {Map<string, Evaluation|null>} decided @returns {Evaluation} */
  static #decide(entry, s, ctx, decided) {
    for (const p of s.prerequisites) {
      const r = FlagService.evaluateOne(entry, p.flagKey, ctx, decided);
      if (!FlagService.ON.has(r.reason) || (p.variation !== undefined && r.variation !== p.variation)) return { value: s.state.offValue, reason: 'prerequisite', prerequisite: p.flagKey };
    }
    return Evaluator.evaluate(s.state, s.salt, ctx, entry.segments);
  }

  /** Reasons that mean "the flag is on for this context" when it is a prerequisite. */
  static ON = new Set(['rule', 'default', 'rollout', 'variation']);

  /**
   * Full rule set of an environment for client-side evaluation (segments included).
   * @param {string} env
   * @param {number} [now]
   */
  snapshot(env, now = Date.now()) {
    const { version, states, segments } = this.#states(env);
    this.#touchEvaluated(states.keys(), now);
    return {
      env, version,
      flags: Object.fromEntries([...states].map(([key, s]) => [key, { kind: s.kind, salt: s.salt, prerequisites: s.prerequisites, ...s.state }])),
      segments: Object.fromEntries([...segments].map(([key, rules]) => [key, { rules }])),
    };
  }

  /**
   * @param {EnvRow} row
   * @returns {EnvState}
   */
  static state(row) {
    return { enabled: row.enabled === 1, value: JSON.parse(row.value), offValue: JSON.parse(row.off_value), percentage: Number(row.percentage), rules: JSON.parse(row.rules), variations: JSON.parse(row.variations ?? '[]') };
  }

  /** Prerequisites of a flag row. @param {FlagRow} r @returns {Prerequisite[]} */
  static prerequisitesOf(r) {
    return JSON.parse(r.prerequisites ?? '[]');
  }

  /**
   * `flag.changed` for subscribers (clients refresh instead of polling). Carries what changed, never the values.
   * @param {string} action @param {string} key @param {string|null} env @param {string} actor @param {EnvRow} [row]
   */
  #changed(action, key, env, actor, row) {
    this.publisher.publish('flag.changed', { key, env, action, actor, ...(row ? { enabled: row.enabled === 1, percentage: Number(row.percentage) } : {}) });
  }

  /** @param {FlagRow} r */
  static #meta(r) {
    return { description: r.description, tags: JSON.parse(r.tags), archived: r.archived === 1, prerequisites: FlagService.prerequisitesOf(r) };
  }

  /** @param {string[]|undefined} tags */
  static #tags(tags) {
    return JSON.stringify([...new Set((tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean))].sort());
  }
}
