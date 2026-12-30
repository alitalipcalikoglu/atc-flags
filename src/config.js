import { ApiKeyAuth as CoreApiKeyAuth } from '@atc-web/atc-service-core/auth';
import { ConfigError, EnvReader, parseApiKeys, parseAudit, parseTrustProxyHops } from '@atc-web/atc-service-core/config';
import { EventPublisher } from './events/event-publisher.js';

/** @typedef {import('./types.js').ApiKey} ApiKey */
/** @typedef {import('./types.js').KeyRole} KeyRole */

export { ConfigError };

/** Validated service configuration. Build with {@link Config.fromEnv}. */
export class Config {
  static MIN_SECRET_LENGTH = 32;
  static ENV_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

  /** @param {import('./types.js').ConfigValues} v */
  constructor(v) {
    this.port = v.port;
    this.host = v.host;
    this.logLevel = v.logLevel;
    this.trustProxyHops = v.trustProxyHops;
    this.tls = v.tls;
    this.audit = v.audit;
    this.auditDrainMs = v.auditDrainMs;
    this.webhookOut = v.webhookOut;
    this.bodyLimit = v.bodyLimit;
    this.dbPath = v.dbPath;
    this.dbBackupDir = v.dbBackupDir;
    this.apiKeys = v.apiKeys;
    this.environments = v.environments;
    this.rateLimitMax = v.rateLimitMax;
    this.historyRetentionDays = v.historyRetentionDays;
    this.maxValueBytes = v.maxValueBytes;
    this.protectedEnvs = v.protectedEnvs;
    this.actorKeys = v.actorKeys;
    this.actorSigningKey = v.actorSigningKey;
    this.approvalTtlHours = v.approvalTtlHours;
    this.approverRole = v.approverRole;
    this.staleAfterDays = v.staleAfterDays;
    Object.freeze(this);
  }

  /** Room for the close calls (server, evaluation flush, database) after the longest operation and the audit drain. */
  static SHUTDOWN_MARGIN_MS = 5_000;
  /** How long the event publisher may keep delivering at shutdown when no webhook-out target sets its own timeout. */
  static PUBLISHER_CLOSE_MS = 5_000;

  /** Bound on the event publisher's drain at shutdown: one delivery timeout. */
  get publisherCloseMs() { return this.webhookOut?.timeoutMs ?? Config.PUBLISHER_CLOSE_MS; }

  /**
   * Force-exit budget of a graceful shutdown: requests are database-only and fast, so the longest
   * in-flight operation is an event delivery to atc-webhook-out (`publisherCloseMs`); then the audit
   * drain budget and a margin for the close calls. PM2's `kill_timeout` must exceed it.
   */
  get forceExitMs() { return this.publisherCloseMs + this.auditDrainMs + Config.SHUTDOWN_MARGIN_MS; }

  /**
   * @param {NodeJS.ProcessEnv} [env]
   * @returns {Config}
   */
  static fromEnv(env = process.env) {
    const r = new EnvReader(env);

    const certPath = r.optional('TLS_CERT_PATH');
    const keyPath = r.optional('TLS_KEY_PATH');
    if (Boolean(certPath) !== Boolean(keyPath)) throw new ConfigError('TLS_CERT_PATH and TLS_KEY_PATH must be set together');

    const environments = Config.#parseEnvironments(r.optional('FLAGS_ENVIRONMENTS') || 'dev,staging,prod');
    const actorKeys = r.list('ACTOR_KEYS');
    const actorSigningKey = r.optional('ACTOR_SIGNING_KEY');
    if (Boolean(actorKeys.length) !== Boolean(actorSigningKey)) throw new ConfigError('ACTOR_KEYS and ACTOR_SIGNING_KEY must be set together: a named actor is only trusted when its signature verifies');
    if (actorSigningKey && actorSigningKey.length < Config.MIN_SECRET_LENGTH) throw new ConfigError(`ACTOR_SIGNING_KEY must be at least ${Config.MIN_SECRET_LENGTH} characters`);

    return new Config({
      port: r.port('PORT', 3007),
      host: r.optional('HOST') || '0.0.0.0',
      logLevel: r.optional('LOG_LEVEL') || 'info',
      trustProxyHops: parseTrustProxyHops(r),
      tls: certPath ? { certPath, keyPath } : null,
      audit: parseAudit(r),
      auditDrainMs: r.duration('AUDIT_DRAIN_MS', 5_000, { min: 0, max: 60_000 }),
      webhookOut: EventPublisher.parseEnv(r, ConfigError),
      bodyLimit: r.integer('BODY_LIMIT', 65_536, { min: 1_024 }),
      dbPath: r.optional('DB_PATH') || './data/flags.db',
      dbBackupDir: r.optional('DB_BACKUP_DIR') || undefined,
      apiKeys: Config.#parseApiKeys(r.required('FLAGS_API_KEYS'), environments),
      environments,
      rateLimitMax: r.integer('RATE_LIMIT_MAX', 1_200, { min: 1 }),
      historyRetentionDays: r.integer('HISTORY_RETENTION_DAYS', 365, { min: 1 }),
      maxValueBytes: r.integer('MAX_VALUE_BYTES', 16_384, { min: 64 }),
      protectedEnvs: Config.#subset(r.list('PROTECTED_ENVS'), environments, 'PROTECTED_ENVS'),
      actorKeys,
      actorSigningKey: actorSigningKey || null,
      approvalTtlHours: r.integer('APPROVAL_TTL_HOURS', 72, { min: 1, max: 8_760 }),
      approverRole: Config.#parseRole(r.optional('APPROVER_ROLE') || 'admin'),
      staleAfterDays: r.integer('STALE_AFTER_DAYS', 30, { min: 1, max: 3_650 }),
    });
  }

  /** @param {string} raw @returns {KeyRole} */
  static #parseRole(raw) {
    if (!CoreApiKeyAuth.ROLES.includes(/** @type {any} */ (raw))) throw new ConfigError(`APPROVER_ROLE must be one of ${CoreApiKeyAuth.ROLES.join(', ')}`);
    return /** @type {KeyRole} */ (raw);
  }

  /** @param {string[]} list @param {string[]} environments @param {string} name */
  static #subset(list, environments, name) {
    for (const e of list) if (!environments.includes(e)) throw new ConfigError(`${name} names "${e}", which is not in FLAGS_ENVIRONMENTS`);
    return [...new Set(list)];
  }

  /** @param {string} raw */
  static #parseEnvironments(raw) {
    const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
    if (list.length === 0) throw new ConfigError('FLAGS_ENVIRONMENTS must list at least one environment');
    for (const e of list) if (!Config.ENV_PATTERN.test(e)) throw new ConfigError(`FLAGS_ENVIRONMENTS entry "${e}" must match [a-z][a-z0-9-]{0,31}`);
    if (new Set(list).size !== list.length) throw new ConfigError('FLAGS_ENVIRONMENTS entries must be unique');
    return list;
  }

  /**
   * Parse `id:secret[:role[:env+env]]`. Role (the platform scheme, core `ApiKeyAuth.ROLES`) defaults to `readwrite`, environments to all.
   * @param {string} raw
   * @param {string[]} environments
   * @returns {ApiKey[]}
   */
  static #parseApiKeys(raw, environments) {
    return parseApiKeys(raw, 'FLAGS_API_KEYS', { roles: [...CoreApiKeyAuth.ROLES], scopeValidate: (e) => environments.includes(e), scopeNoun: 'environment', minSecretLength: Config.MIN_SECRET_LENGTH })
      .map(({ id, secret, role, scopes }) => ({ id, secret, role: /** @type {KeyRole} */ (role), envs: scopes }));
  }
}
