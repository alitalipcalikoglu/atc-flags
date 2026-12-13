import { createHash } from 'node:crypto';

/** @typedef {import('../types.js').Context} Context */
/** @typedef {import('../types.js').EnvState} EnvState */
/** @typedef {import('../types.js').Rule} Rule */
/** @typedef {import('../types.js').Match} Match */
/** @typedef {import('../types.js').SegmentRule} SegmentRule */
/** @typedef {import('../types.js').Evaluation} Evaluation */
/** @typedef {Map<string, SegmentRule[]>} Segments  Segment key -> its rules. */

/**
 * Decides a flag's value for one context. Order: disabled → offValue; first matching rule → its
 * value; rollout bucket below `percentage` → value (split by variation weights when the flag is
 * multivariate); otherwise offValue. Buckets are stable per (flag salt, user), so a user stays on
 * the same side while the percentage only grows, and on the same variation while weights only move
 * between neighbours. Prerequisites are resolved by the service, which knows the other flags.
 */
export class Evaluator {
  /**
   * @param {string} salt      Per-flag rollout salt.
   * @param {string} id        Context identity (userId, else email).
   * @returns {number}         0..9999
   */
  static bucket(salt, id) {
    return createHash('sha256').update(salt).update(':').update(id).digest().readUInt32BE(0) % 10_000;
  }

  /**
   * Variation bucket, independent of the rollout bucket so that raising the percentage keeps every
   * user's variation. `sha256(salt + ":v:" + id) % 10000`, compared against cumulative `weight * 100`.
   * @param {string} salt @param {string} id
   * @returns {number} 0..9999
   */
  static variationBucket(salt, id) {
    return createHash('sha256').update(salt).update(':v:').update(id).digest().readUInt32BE(0) % 10_000;
  }

  /**
   * Whether a context fits one match block (every named dimension must match; an empty block fits nobody).
   * @param {Match} m
   * @param {Context} ctx
   */
  static fits(m, ctx) {
    if (m.userIds?.length && (!ctx.userId || !m.userIds.includes(ctx.userId))) return false;
    if (m.emails?.length && (!ctx.email || !m.emails.includes(ctx.email.toLowerCase()))) return false;
    if (m.attrs) {
      for (const [k, allowed] of Object.entries(m.attrs)) {
        const v = ctx.attrs?.[k];
        if (v === undefined || !allowed.includes(v)) return false;
      }
    }
    return Boolean(m.userIds?.length || m.emails?.length || (m.attrs && Object.keys(m.attrs).length));
  }

  /**
   * A context is in a segment when any of the segment's rules fits it.
   * @param {SegmentRule[]|undefined} rules
   * @param {Context} ctx
   */
  static inSegment(rules, ctx) {
    return Boolean(rules?.some((r) => Evaluator.fits(r.match, ctx)));
  }

  /**
   * @param {Rule} rule
   * @param {Context} ctx
   * @param {Segments} [segments]
   */
  static matches(rule, ctx, segments = new Map()) {
    if (rule.segment !== undefined && !Evaluator.inSegment(segments.get(rule.segment), ctx)) return false;
    if (rule.match !== undefined && !Evaluator.fits(rule.match, ctx)) return false;
    return rule.segment !== undefined || rule.match !== undefined;
  }

  /**
   * @param {EnvState} state
   * @param {string} salt
   * @param {Context} ctx
   * @param {Segments} [segments]
   * @returns {Evaluation}
   */
  static evaluate(state, salt, ctx, segments) {
    if (!state.enabled) return { value: state.offValue, reason: 'disabled' };
    for (const rule of state.rules) if (Evaluator.matches(rule, ctx, segments)) return { value: rule.value, reason: 'rule', ruleId: rule.id };
    const id = ctx.userId ?? ctx.email?.toLowerCase();
    if (state.percentage >= 100) return Evaluator.#inside(state, salt, id, 'default');
    if (!id || state.percentage <= 0) return { value: state.offValue, reason: 'excluded' };
    return Evaluator.bucket(salt, id) < state.percentage * 100 ? Evaluator.#inside(state, salt, id, 'rollout') : { value: state.offValue, reason: 'excluded' };
  }

  /**
   * Inside the rollout: a multivariate flag splits identified contexts by weight; anyone else gets `value`.
   * @param {EnvState} state @param {string} salt @param {string|undefined} id @param {'default'|'rollout'} reason
   * @returns {Evaluation}
   */
  static #inside(state, salt, id, reason) {
    const variations = state.variations ?? [];
    if (!variations.length || !id) return { value: state.value, reason };
    const b = Evaluator.variationBucket(salt, id);
    let edge = 0;
    for (const v of variations) {
      edge += v.weight * 100;
      if (b < edge) return { value: v.value, reason: 'variation', variation: v.key };
    }
    const last = /** @type {import('../types.js').Variation} */ (variations.at(-1));
    return { value: last.value, reason: 'variation', variation: last.key };
  }
}
