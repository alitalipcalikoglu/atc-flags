import { readServiceVersion } from '@atc-web/atc-service-core/fastify';
import { Config } from '../src/config.js';
import { ActorToken } from '../src/domain/actor-token.js';
import { Database } from '../src/db.js';
import { FlagService } from '../src/domain/flag-service.js';
import { ValueCheck } from '../src/domain/value-check.js';
import { FlagsApi } from '../src/http/flags-api.js';
import { SegmentService } from '../src/domain/segment-service.js';
import { FlagStore } from '../src/store/flag-store.js';
import { HistoryStore } from '../src/store/history-store.js';
import { SegmentStore } from '../src/store/segment-store.js';

export const RW_KEY = 'k'.repeat(40);
export const READ_KEY = 'r'.repeat(40);
export const WRITE_KEY = 'w'.repeat(40);
export const PROD_KEY = 'p'.repeat(40);
export const OPS_KEY = 'o'.repeat(40);

/** @param {Record<string, string>} [overrides] */
export function testEnv(overrides = {}) {
  return {
    PORT: '0',
    ALLOW_EPHEMERAL_PORT: 'true',
    ALLOW_INSECURE_URLS: 'true',
    // The console key is admin (APPROVER_ROLE default); `ops` is a plain readwrite key that cannot approve.
    FLAGS_API_KEYS: `console:${RW_KEY}:admin,dashboard:${READ_KEY}:read,deployer:${WRITE_KEY}:write,mobile:${PROD_KEY}:read:prod,ops:${OPS_KEY}:readwrite`,
    DB_PATH: ':memory:',
    LOG_LEVEL: 'silent',
    ...overrides,
  };
}

/** @param {Record<string, string>} [overrides] */
export function testConfig(overrides) {
  return Config.fromEnv(testEnv(overrides));
}

/** Wired domain objects over an in-memory database. @param {Record<string, string>} [overrides] @param {any} [publisher] */
export function testService(overrides, publisher) {
  const config = testConfig(overrides);
  const db = new Database(':memory:');
  const flags = new FlagStore(db);
  const history = new HistoryStore(db);
  const segments = new SegmentStore(db);
  const check = new ValueCheck(config.maxValueBytes);
  const service = new FlagService({ db, flags, history, check, environments: config.environments, publisher, protectedEnvs: config.protectedEnvs, segments, staleAfterDays: config.staleAfterDays });
  const segmentService = new SegmentService({ db, segments, flags, history, check, environments: config.environments, publisher });
  return { config, db, flags, history, segments, service, segmentService };
}

/** Fully wired Fastify app. @param {Record<string, string>} [overrides] @param {object} [deps] Extra constructor deps, e.g. an AuditClient. */
export async function buildApp(overrides, deps = {}) {
  const t = testService(overrides);
  const api = new FlagsApi({ ...t, version: readServiceVersion(import.meta.url), ...deps });
  const app = await api.build();
  await app.ready();
  return { app, changes: api.changes, ...t };
}

/** @param {string} key */
export function bearer(key) {
  return { authorization: `Bearer ${key}` };
}

/** The shared actor signing secret tests configure next to ACTOR_KEYS. */
export const ACTOR_SIGNING_KEY = 's'.repeat(64);

/**
 * `X-Actor` plus its signature, the way the console sends them (with the person's role when given).
 * @param {string} person @param {string} [keyId] @param {number} [at] @param {string} [role]
 */
export function actorHeaders(person, keyId = 'console', at = Date.now(), role = undefined) {
  return { 'x-actor': person, 'x-actor-signature': ActorToken.sign(ACTOR_SIGNING_KEY, { actor: person, keyId, at, role }) };
}
