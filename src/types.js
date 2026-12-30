/**
 * Shared JSDoc typedefs for the flags service. No runtime exports.
 */

/** @typedef {'read'|'write'|'readwrite'|'admin'} KeyRole */

/**
 * @typedef {object} ApiKey
 * @property {string} id
 * @property {string} secret
 * @property {KeyRole} role
 * @property {string[]|null} envs   Environments this key may read/write; null = all.
 */

/**
 * Plain values accepted by the `Config` constructor.
 * @typedef {object} ConfigValues
 * @property {number} port
 * @property {string} host
 * @property {string} logLevel
 * @property {number} trustProxyHops  Reverse proxies in front of this service; 0 = none.
 * @property {{ certPath: string, keyPath: string }|null} tls
 * @property {number} auditDrainMs  Budget for delivering the audit backlog at shutdown (`AUDIT_DRAIN_MS`).
 * @property {{ url: string, apiKey: string }|null} audit   Audit service to forward events to; null = off.
 * @property {{ url: string, apiKey: string, timeoutMs: number }|null} webhookOut  atc-webhook-out target for events; null = off.
 * @property {number} bodyLimit
 * @property {string} dbPath
 * @property {string} [dbBackupDir]
 * @property {ApiKey[]} apiKeys
 * @property {string[]} environments
 * @property {number} rateLimitMax
 * @property {number} historyRetentionDays
 * @property {number} maxValueBytes
 * @property {string[]} protectedEnvs  Environments where every change needs a second person's approval.
 * @property {string[]} actorKeys      Keys whose X-Actor header names the person acting (the console).
 * @property {string|null} actorSigningKey  Shared secret the X-Actor header must be signed with (`X-Actor-Signature`); set with ACTOR_KEYS.
 * @property {number} approvalTtlHours  Pending change requests expire after this many hours (`APPROVAL_TTL_HOURS`).
 * @property {KeyRole} approverRole     Role a key (and a signed actor) needs to approve a change (`APPROVER_ROLE`).
 * @property {number} staleAfterDays    A flag not evaluated, or fully on everywhere, for this long is stale (`STALE_AFTER_DAYS`).
 */

/** @typedef {import('./config.js').Config} Config */

/** @typedef {'boolean'|'string'|'number'|'json'} FlagKind */

/**
 * Who is asking. Every field optional; percentage rollouts need an id.
 * @typedef {object} Context
 * @property {string} [userId]
 * @property {string} [email]
 * @property {Record<string, string>} [attrs]
 */

/** @typedef {{ userIds?: string[], emails?: string[], attrs?: Record<string, string[]> }} Match */

/**
 * A targeting rule: the first rule whose `match` fits the context (and whose `segment`, when named,
 * contains it) decides the value. At least one of `match`, `segment` is present.
 * @typedef {object} Rule
 * @property {string} id
 * @property {string} [name]
 * @property {Match} [match]
 * @property {string} [segment]   Key of a segment the context must be in.
 * @property {unknown} value
 */

/**
 * A segment rule: a match without a value; a context in any rule's match is in the segment.
 * @typedef {object} SegmentRule
 * @property {string} id
 * @property {string} [name]
 * @property {Match} match
 */

/**
 * One multivariate variation: contexts inside the rollout are split by `weight` (all weights sum to 100).
 * @typedef {object} Variation
 * @property {string} key
 * @property {unknown} value
 * @property {number} weight
 */

/**
 * A flag this flag depends on: it must evaluate on (and, when given, to `variation`) in the same environment.
 * @typedef {object} Prerequisite
 * @property {string} flagKey
 * @property {string} [variation]
 */

/**
 * State of one flag in one environment.
 * @typedef {object} EnvState
 * @property {boolean} enabled
 * @property {unknown} value       Served when enabled and inside the rollout.
 * @property {unknown} offValue    Served when disabled or outside the rollout.
 * @property {number} percentage   0..100 share of identified contexts that receive `value`.
 * @property {Rule[]} rules
 * @property {Variation[]} variations   Empty for a plain flag; otherwise contexts inside the rollout are split by weight.
 */

/**
 * @typedef {object} FlagRow
 * @property {string} key
 * @property {FlagKind} kind
 * @property {string} description
 * @property {string} tags          JSON array.
 * @property {number} archived
 * @property {string} rollout_salt
 * @property {string} prerequisites  JSON array of {@link Prerequisite}.
 * @property {string} created_by
 * @property {number} created_at
 * @property {number} updated_at
 */

/**
 * @typedef {object} EnvRow
 * @property {string} key
 * @property {string} env
 * @property {number} enabled
 * @property {string} value        JSON.
 * @property {string} off_value    JSON.
 * @property {number} percentage
 * @property {string} rules        JSON.
 * @property {string} variations   JSON.
 * @property {number} version
 * @property {string} updated_by
 * @property {number} updated_at
 */

/**
 * @typedef {object} SegmentRow
 * @property {string} key
 * @property {string} description
 * @property {string} rules        JSON array of {@link SegmentRule}.
 * @property {number} version
 * @property {string} created_by
 * @property {number} created_at
 * @property {string} updated_by
 * @property {number} updated_at
 */

/**
 * @typedef {object} HistoryRow
 * @property {number} id
 * @property {string} key
 * @property {string|null} env
 * @property {string} action
 * @property {string} actor
 * @property {string|null} before   JSON.
 * @property {string|null} after    JSON.
 * @property {number} at
 */

/**
 * @typedef {object} Evaluation
 * @property {unknown} value
 * @property {'disabled'|'rule'|'rollout'|'excluded'|'default'|'missing'|'variation'|'prerequisite'} reason
 * @property {string} [ruleId]
 * @property {string} [variation]     The variation served (reason `variation`).
 * @property {string} [prerequisite]  The prerequisite that failed (reason `prerequisite`).
 */

/** @typedef {import('fastify').FastifyBaseLogger} Logger */

export {};
