import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Config, ConfigError } from '../src/config.js';
import { testEnv } from './helpers.js';

test('Config: defaults, environments, key roles and scopes', () => {
  const c = Config.fromEnv(testEnv());
  assert.deepEqual(c.environments, ['dev', 'staging', 'prod']);
  assert.deepEqual(c.apiKeys.map((k) => [k.id, k.role, k.envs]), [['console', 'admin', null], ['dashboard', 'read', null], ['deployer', 'write', null], ['mobile', 'read', ['prod']], ['ops', 'readwrite', null]]);
  assert.equal(c.historyRetentionDays, 365);
  assert.deepEqual(Config.fromEnv(testEnv({ FLAGS_ENVIRONMENTS: 'live, test', FLAGS_API_KEYS: `a:${'a'.repeat(40)}:read:live+test` })).apiKeys[0].envs, ['live', 'test']);
  assert.ok(Object.isFrozen(c));
});

test('Config: rejects bad input', () => {
  const bad = (/** @type {Record<string,string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => Config.fromEnv(testEnv(o)), (e) => e instanceof ConfigError && re.test(e.message));
  bad({ FLAGS_API_KEYS: '' }, /FLAGS_API_KEYS is required/);
  bad({ FLAGS_API_KEYS: 'a:short' }, /at least 32/);
  bad({ FLAGS_API_KEYS: `a:${'a'.repeat(40)}:read:qa` }, /unknown environment "qa"/);
  bad({ FLAGS_API_KEYS: `a:${'a'.repeat(40)}:owner` }, /must be one of/);
  bad({ FLAGS_ENVIRONMENTS: 'Prod' }, /must match/);
  bad({ FLAGS_ENVIRONMENTS: 'prod,prod' }, /unique/);
  bad({ TLS_CERT_PATH: '/x.pem' }, /must be set together/);
});

test('Config: WEBHOOK_OUT_URL and WEBHOOK_OUT_API_KEY come together', () => {
  assert.equal(Config.fromEnv(testEnv()).webhookOut, null);
  assert.equal(Config.fromEnv(testEnv({ WEBHOOK_OUT_URL: 'http://h:3009/', WEBHOOK_OUT_API_KEY: 'k' })).webhookOut?.url, 'http://h:3009');
  assert.throws(() => Config.fromEnv(testEnv({ WEBHOOK_OUT_URL: 'http://h' })), ConfigError);
});

test('contract: outbound URLs are https unless ALLOW_INSECURE_URLS=true; PORT 0 only with ALLOW_EPHEMERAL_PORT; admin is a role', () => {
  const strict = { ...testEnv(), ALLOW_INSECURE_URLS: '', ALLOW_EPHEMERAL_PORT: '', PORT: '3007' };
  assert.throws(() => Config.fromEnv({ ...strict, WEBHOOK_OUT_URL: 'http://h:3009', WEBHOOK_OUT_API_KEY: 'k' }), /ALLOW_INSECURE_URLS/);
  assert.equal(Config.fromEnv({ ...strict, WEBHOOK_OUT_URL: 'https://h:3009/', WEBHOOK_OUT_API_KEY: 'k' }).webhookOut?.url, 'https://h:3009');
  assert.throws(() => Config.fromEnv({ ...strict, PORT: '0' }), /ALLOW_EPHEMERAL_PORT/);
  assert.deepEqual(Config.fromEnv({ ...strict, FLAGS_API_KEYS: `ops:${'z'.repeat(40)}:admin` }).apiKeys.map((k) => k.role), ['admin']);
});

test('Config: ACTOR_KEYS and ACTOR_SIGNING_KEY come together, and the signing key has a minimum length', () => {
  assert.throws(() => Config.fromEnv(testEnv({ ACTOR_KEYS: 'console' })), ConfigError);
  assert.throws(() => Config.fromEnv(testEnv({ ACTOR_SIGNING_KEY: 's'.repeat(64) })), ConfigError);
  assert.throws(() => Config.fromEnv(testEnv({ ACTOR_KEYS: 'console', ACTOR_SIGNING_KEY: 'short' })), ConfigError);
  const c = Config.fromEnv(testEnv({ ACTOR_KEYS: 'console', ACTOR_SIGNING_KEY: 's'.repeat(64) }));
  assert.deepEqual(c.actors, { keys: ['console'], signingKey: 's'.repeat(64) });
  assert.deepEqual(Config.fromEnv(testEnv()).actors, { keys: [], signingKey: null });
  assert.throws(() => Config.fromEnv(testEnv({ ACTOR_KEYS: 'nobody', ACTOR_SIGNING_KEY: 's'.repeat(64) })), ConfigError, 'an unknown key id');
});

test('Config: TRUSTED_PROXIES lists the proxies whose headers count, a leftover TRUST_PROXY or TRUST_PROXY_HOPS stops the start', () => {
  const load = (/** @type {Record<string, string>} */ o) => Config.fromEnv(testEnv(o));
  assert.deepEqual(load({}).trustedProxies, []);
  assert.deepEqual(load({ TRUSTED_PROXIES: '127.0.0.1, 10.0.0.0/24' }).trustedProxies, ['127.0.0.1', '10.0.0.0/24']);
  for (const [name, value] of [['TRUST_PROXY', 'true'], ['TRUST_PROXY', 'false'], ['TRUST_PROXY_HOPS', '1'], ['TRUST_PROXY_HOPS', '0'], ['TRUSTED_PROXIES', 'atc-gateway'], ['TRUSTED_PROXIES', '0.0.0.0/0']]) assert.throws(() => load({ [name]: value }), ConfigError);
});
