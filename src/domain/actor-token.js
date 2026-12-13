import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Signed actor token: how a key in `ACTOR_KEYS` (the admin console) proves that the person named in
 * `X-Actor` was really the one signed in, rather than any holder of the key choosing a name. The
 * console signs `actor\nkeyId\ntimestamp` with the `ACTOR_SIGNING_KEY` it shares with this service
 * and sends `X-Actor-Signature: t=<ms>,v1=<hex>`; the signature is good for five minutes either way.
 * A leaked console key alone cannot act as a second person: without the signing key it cannot name
 * anyone at all.
 */
export class ActorToken {
  static HEADER = 'x-actor-signature';
  static WINDOW_MS = 300_000;

  /**
   * @param {string} secret @param {{ actor: string, keyId: string, at: number }} o
   * @returns {string} The header value.
   */
  static sign(secret, { actor, keyId, at }) {
    return `t=${at},v1=${ActorToken.#mac(secret, actor, keyId, at)}`;
  }

  /**
   * @param {string} secret @param {string|undefined} header @param {{ actor: string, keyId: string, now: number }} o
   * @returns {boolean}
   */
  static verify(secret, header, { actor, keyId, now }) {
    const m = typeof header === 'string' ? /^t=(\d{1,16}),v1=([0-9a-f]{64})$/.exec(header) : null;
    if (!m) return false;
    const at = Number(m[1]);
    if (Math.abs(now - at) > ActorToken.WINDOW_MS) return false;
    const expected = Buffer.from(ActorToken.#mac(secret, actor, keyId, at), 'hex');
    const given = Buffer.from(m[2], 'hex');
    return expected.length === given.length && timingSafeEqual(expected, given);
  }

  /** @param {string} secret @param {string} actor @param {string} keyId @param {number} at */
  static #mac(secret, actor, keyId, at) {
    return createHmac('sha256', secret).update(`${actor}\n${keyId}\n${at}`).digest('hex');
  }
}
