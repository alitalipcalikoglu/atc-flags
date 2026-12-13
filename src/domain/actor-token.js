import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Signed actor token: how a key in `ACTOR_KEYS` (the admin console) proves that the person named in
 * `X-Actor` was really the one signed in, rather than any holder of the key choosing a name. The
 * console signs `actor\nkeyId\ntimestamp` with the `ACTOR_SIGNING_KEY` it shares with this service
 * and sends `X-Actor-Signature: t=<ms>,v1=<hex>`; the signature is good for five minutes either way.
 * A leaked console key alone cannot act as a second person: without the signing key it cannot name
 * anyone at all.
 *
 * The console may also sign the person's role (`t=<ms>,r=<role>,v1=<hex>` over
 * `actor\nkeyId\ntimestamp\nrole`): approvals then require the role of the person, not only of the
 * key, so a console viewer cannot approve through the console's admin key (`APPROVER_ROLE`).
 */
export class ActorToken {
  static HEADER = 'x-actor-signature';
  static WINDOW_MS = 300_000;

  static ROLE = /^[a-z]{1,16}$/;

  /**
   * @param {string} secret @param {{ actor: string, keyId: string, at: number, role?: string }} o
   * @returns {string} The header value.
   */
  static sign(secret, { actor, keyId, at, role }) {
    return `t=${at},${role ? `r=${role},` : ''}v1=${ActorToken.#mac(secret, actor, keyId, at, role)}`;
  }

  /**
   * @param {string} secret @param {string|undefined} header @param {{ actor: string, keyId: string, now: number }} o
   * @returns {{ role: string|null }|null} The verified claims, or null when the signature is missing, stale or wrong.
   */
  static verify(secret, header, { actor, keyId, now }) {
    const m = typeof header === 'string' ? /^t=(\d{1,16}),(?:r=([a-z]{1,16}),)?v1=([0-9a-f]{64})$/.exec(header) : null;
    if (!m) return null;
    const at = Number(m[1]);
    if (Math.abs(now - at) > ActorToken.WINDOW_MS) return null;
    const expected = Buffer.from(ActorToken.#mac(secret, actor, keyId, at, m[2]), 'hex');
    const given = Buffer.from(m[3], 'hex');
    return expected.length === given.length && timingSafeEqual(expected, given) ? { role: m[2] ?? null } : null;
  }

  /** @param {string} secret @param {string} actor @param {string} keyId @param {number} at @param {string} [role] */
  static #mac(secret, actor, keyId, at, role) {
    return createHmac('sha256', secret).update(`${actor}\n${keyId}\n${at}${role ? `\n${role}` : ''}`).digest('hex');
  }
}
