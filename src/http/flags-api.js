import { readFileSync } from 'node:fs';
import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { createErrorHandler, registerInfo, registerOpenApi, registerProbes, registerRequestContext, requestOptions } from '@atc-web/atc-service-core/fastify';
import { Idempotency } from '@atc-web/atc-service-core/idempotency';
import { Cursor, Page } from '@atc-web/atc-service-core/pagination';
import { Ids } from '@atc-web/atc-service-core/ids';
import { ApiKeyAuth as CoreApiKeyAuth } from '@atc-web/atc-service-core/auth';
import { ActorToken } from '../domain/actor-token.js';
import { FlagError } from '../domain/errors.js';
import { ApiKeyAuth } from './api-key-auth.js';
import { ChangeRequests } from '../domain/change-requests.js';
import { Schemas } from './schemas.js';
import { Views } from './views.js';
import { AuditMetrics } from '../audit-metrics.js';

/** @typedef {import('../config.js').Config} Config */
/** @typedef {import('../domain/flag-service.js').FlagService} FlagService */
/** @typedef {import('../types.js').Context} Context */
/** @typedef {import('fastify').FastifyInstance} FastifyInstance */
/** @typedef {import('fastify').FastifyRequest} FastifyRequest */
/** @typedef {import('fastify').FastifyReply} FastifyReply */

/**
 * HTTP surface: management of flags (write role) and evaluation/snapshots (read role). Keys may
 * be scoped to environments; a scoped key never sees another environment's state.
 */
export class FlagsApi {
  static READY_CACHE_MS = 10_000;

  /**
   * @param {object} deps
   * @param {Config} deps.config
   * @param {FlagService} deps.service
   * @param {import('../domain/segment-service.js').SegmentService} deps.segmentService
   * @param {import('../store/flag-store.js').FlagStore} deps.flags
   * @param {import('../store/history-store.js').HistoryStore} deps.history
   * @param {import('../db.js').Database} deps.db
   * @param {string} deps.version
   * @param {import('../types.js').Logger} [deps.logger]
   * @param {import('@atc-web/atc-service-core/audit').AuditClient} [deps.audit]
   * @param {import('../events/event-publisher.js').EventPublisher} [deps.publisher]
   */
  constructor({ config, audit, publisher, service, segmentService, flags, history, db, version, logger }) {
    this.config = config;
    this.audit = audit;
    this.publisher = publisher ?? null;
    this.service = service;
    this.segmentService = segmentService;
    this.flags = flags;
    this.history = history;
    this.db = db;
    this.version = version;
    this.logger = logger;
    this.auth = new ApiKeyAuth(config.apiKeys);
    this.changes = new ChangeRequests({ db, service, segments: segmentService, protectedEnvs: config.protectedEnvs, ttlMs: config.approvalTtlHours * 3_600_000 });
  }

  /** @returns {Promise<FastifyInstance>} */
  async build() {
    const { config } = this;
    const app = Fastify({
      ...(config.tls ? { https: { cert: readFileSync(config.tls.certPath), key: readFileSync(config.tls.keyPath), minVersion: 'TLSv1.2' } } : {}),
      ...requestOptions({ logger: this.logger, logLevel: config.logLevel }),
      trustProxy: config.trustProxy,
      bodyLimit: config.bodyLimit,
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
    });
    registerRequestContext(app, { trustProxy: config.trustProxy });
    app.decorateRequest('apiKey', /** @type {any} */ (null));
    app.setErrorHandler(createErrorHandler(FlagError));
    app.addHook('onSend', AuditClient.hook(this.audit));
    app.setNotFoundHandler((_request, reply) => {
      reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'route not found' } });
    });
    app.addHook('onSend', async (_request, reply) => {
      reply.header('x-content-type-options', 'nosniff');
      if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
    });
    // Opt-in per route (config.idempotent): repeats with the same Idempotency-Key replay the first 2xx answer.
    Idempotency.register(app, { raw: this.db.raw });
    registerProbes(app, () => this.db.ping(), { cacheMs: FlagsApi.READY_CACHE_MS });
    registerOpenApi(app, new URL('../../openapi.yaml', import.meta.url));
    registerInfo(app, {
      service: 'atc-flags',
      version: this.version,
      capabilities: ['percentage-rollout', 'targeting-rules', 'snapshot-etag', 'prerequisites', 'segments', 'multivariate', 'approval-expiry', 'stale-flags'],
      schemaVersion: this.db.schemaVersion,
    });
    await app.register((api) => this.#registerV1(api), { prefix: '/v1' });
    await app.register((ops) => this.#registerMetrics(ops));
    return app;
  }


  /**
   * Environments a request may see: the key's scope intersected with what exists.
   * @param {FastifyRequest} request
   */
  #visibleEnvs(request) {
    const scope = request.apiKey.envs;
    return scope ? this.config.environments.filter((e) => scope.includes(e)) : this.config.environments;
  }

  /** @param {FastifyInstance} api */
  async #registerV1(api) {
    api.addHook('onRequest', this.auth.hook);
    await api.register(rateLimit, {
      max: this.config.rateLimitMax,
      timeWindow: '1 minute',
      keyGenerator: (request) => request.apiKey.id,
      errorResponseBuilder: (_request, context) => Object.assign(new Error(`rate limit exceeded, retry in ${context.after}`), { statusCode: 429, code: 'RATE_LIMITED' }),
    });
    const s = this.service;
    // Role checks run before validation so a wrong role is 403, not 400 (same placement as scheduler/webhook-out).
    const read = { preValidation: ApiKeyAuth.require('read') };
    const write = { preValidation: ApiKeyAuth.require('write') };
    const key = (/** @type {FastifyRequest} */ r) => /** @type {{ key: string }} */ (r.params).key;
    const env = (/** @type {FastifyRequest} */ r) => { const e = /** @type {{ env: string }} */ (r.params).env; s.assertEnv(e); ApiKeyAuth.assertEnv(r.apiKey, e); return e; };
    // A key in ACTOR_KEYS (the console) must name the person acting in X-Actor; the two-person rule compares
    // people, so such a key without a name could request as the key and approve as a person. The name is
    // trusted only with a signature under the shared ACTOR_SIGNING_KEY: the key alone cannot name anyone.
    const identify = (/** @type {FastifyRequest} */ r) => {
      if (!this.config.actorKeys.includes(r.apiKey.id)) return { actor: r.apiKey.id, role: /** @type {string} */ (r.apiKey.role) };
      const named = r.headers['x-actor'];
      if (typeof named !== 'string' || !/^[A-Za-z0-9._@-]{1,64}$/.test(named)) throw new FlagError('ACTOR_REQUIRED', 'this key is listed in ACTOR_KEYS and must send X-Actor (the person acting)');
      const signature = r.headers[ActorToken.HEADER];
      const claims = ActorToken.verify(/** @type {string} */ (this.config.actorSigningKey), Array.isArray(signature) ? signature[0] : signature, { actor: named, keyId: r.apiKey.id, now: Date.now() });
      if (!claims) throw new FlagError('ACTOR_SIGNATURE_INVALID', 'X-Actor must be signed with the shared ACTOR_SIGNING_KEY (X-Actor-Signature: t=<ms>[,r=<role>],v1=<hmac>) and be no older than five minutes');
      // The person's own role when the console signed it; the key's role otherwise.
      return { actor: `${r.apiKey.id}/${named}`, role: claims.role ?? /** @type {string} */ (r.apiKey.role) };
    };
    const actor = (/** @type {FastifyRequest} */ r) => identify(r).actor;
    // Approving needs APPROVER_ROLE of both the key and, when signed, the person behind it: a console viewer
    // cannot approve through the console's admin key.
    const approver = (/** @type {FastifyRequest} */ r) => {
      const who = identify(r);
      const allowed = CoreApiKeyAuth.GRANTS[this.config.approverRole] ?? [this.config.approverRole];
      if (!allowed.includes(/** @type {string} */ (r.apiKey.role)) || !allowed.includes(who.role)) throw new FlagError('APPROVER_ROLE_REQUIRED', `approving needs the ${this.config.approverRole} role (APPROVER_ROLE)`, { role: this.config.approverRole });
      return who.actor;
    };
    const stale = () => s.staleKeys();
    const flagView = (/** @type {FastifyRequest} */ r, /** @type {import('../types.js').FlagRow} */ f, /** @type {Set<string>} */ staleKeys) => Views.flag(f, this.flags.envsOf(f.key).filter((e) => this.#visibleEnvs(r).includes(e.env)), staleKeys.has(f.key));
    const full = (/** @type {FastifyRequest} */ r, /** @type {string} */ k) => flagView(r, s.get(k), stale());
    const changeView = (/** @type {import('../domain/change-requests.js').ChangeRow} */ c) => Views.change(c, this.changes.expiresAt(c));

    api.get('/environments', read, async (request) => ({ items: this.#visibleEnvs(request).map((e) => ({ env: e, version: this.flags.version(e) })), nextCursor: null }));

    // ---- flags
    api.post('/flags', { config: { idempotent: true, audit: AuditClient.route('atc-flags.flag.create', (_r, b) => ({ type: 'flag', id: b.flag.key })) }, ...write, schema: { body: Schemas.create } }, async (request, reply) => {
      const row = s.create(/** @type {any} */ (request.body), actor(request));
      reply.header('location', `/v1/flags/${row.key}`);
      return reply.code(201).send({ flag: full(request, row.key) });
    });

    api.get('/flags', { ...read, schema: { querystring: Schemas.listQuery } }, async (request) => {
      const q = /** @type {Record<string, string|undefined>} */ (request.query);
      const { items, nextCursor } = s.list({ q: q.q, tag: q.tag, kind: q.kind, archived: q.archived === undefined ? undefined : q.archived === 'true', stale: q.stale === 'true' }, { limit: q.limit ? Number(q.limit) : 50, cursor: q.cursor });
      const staleKeys = stale();
      return { items: items.map((f) => flagView(request, f, staleKeys)), nextCursor };
    });

    api.get('/flags/:key', { ...read, schema: { params: Schemas.keyParams } }, async (request) => ({ flag: full(request, key(request)) }));

    // Archiving, reshuffling, prerequisites and deleting change every environment at once, so with PROTECTED_ENVS
    // they are reviewed like a change to the first protected environment (the key must have access to it).
    const flagLevelRequest = (/** @type {FastifyRequest} */ r, /** @type {Record<string, unknown>} */ payload) => {
      const e = this.config.protectedEnvs[0];
      ApiKeyAuth.assertEnv(r.apiKey, e);
      return this.changes.request(key(r), e, 'flag', payload, actor(r));
    };
    api.patch('/flags/:key', { config: { audit: AuditClient.route('atc-flags.flag.update', (r) => ({ type: 'flag', id: /** @type {any} */ (r.params).key }), (r) => ({ patch: r.body })) }, ...write, schema: { params: Schemas.keyParams, body: Schemas.patchFlag } }, async (request, reply) => {
      const patch = /** @type {{ archived?: boolean, reshuffle?: boolean, prerequisites?: unknown, description?: string, tags?: string[] }} */ (request.body);
      if (this.config.protectedEnvs.length && (patch.archived !== undefined || patch.reshuffle || patch.prerequisites !== undefined)) {
        // Only the reviewed fields travel in the request; silently dropping a description or tags sent with them would lose them.
        if (patch.description !== undefined || patch.tags !== undefined) throw new FlagError('INVALID_VALUE', 'archived, reshuffle and prerequisites are reviewed in PROTECTED_ENVS; send description and tags in a separate request', { where: 'body' });
        return reply.code(202).send({ change: changeView(flagLevelRequest(request, { archived: patch.archived, reshuffle: patch.reshuffle, prerequisites: patch.prerequisites })) });
      }
      s.update(key(request), /** @type {any} */ (request.body), actor(request));
      return { flag: full(request, key(request)) };
    });

    api.delete('/flags/:key', { config: { audit: AuditClient.route('atc-flags.flag.delete', (r) => ({ type: 'flag', id: /** @type {any} */ (r.params).key })) }, ...write, schema: { params: Schemas.keyParams } }, async (request, reply) => {
      if (request.apiKey.envs) throw new FlagError('FORBIDDEN', 'an environment-scoped key cannot delete flags');
      const k = key(request);
      if (this.config.protectedEnvs.length) {
        s.get(k);
        return reply.code(202).send({ change: changeView(flagLevelRequest(request, { delete: true })) });
      }
      s.get(k);
      this.db.transaction(() => {
        this.changes.closeForFlag(k, actor(request), 'flag deleted', Date.now());
        s.remove(k, actor(request));
      });
      return reply.code(204).send();
    });

    api.get('/flags/:key/history', { ...read, schema: { params: Schemas.keyParams, querystring: Schemas.historyQuery } }, async (request) => {
      s.get(key(request));
      return this.#history(key(request), /** @type {any} */ (request.query));
    });

    api.get('/history', { ...read, schema: { querystring: Schemas.historyQuery } }, async (request) => this.#history(null, /** @type {any} */ (request.query)));

    // ---- environment state
    api.get('/flags/:key/envs/:env', { ...read, schema: { params: Schemas.keyEnvParams } }, async (request) => ({ env: env(request), state: Views.env(s.envState(key(request), env(request))) }));

    api.patch('/flags/:key/envs/:env', { config: { audit: AuditClient.route('atc-flags.env.update', (r) => ({ type: 'flag', id: /** @type {any} */ (r.params).key }), (r) => ({ env: /** @type {any} */ (r.params).env, patch: r.body })) }, ...write, schema: { params: Schemas.keyEnvParams, body: Schemas.patchEnv } }, async (request, reply) => {
      const e = env(request);
      if (this.changes.isProtected(e)) return reply.code(202).send({ change: changeView(this.changes.request(key(request), e, 'update', /** @type {any} */ (request.body), actor(request))) });
      return { env: e, state: Views.env(s.updateEnv(key(request), e, /** @type {any} */ (request.body), actor(request))) };
    });

    api.post('/flags/:key/envs/:env/copy', { config: { idempotent: true, audit: AuditClient.route('atc-flags.env.copy', (r) => ({ type: 'flag', id: /** @type {any} */ (r.params).key }), (r) => ({ env: /** @type {any} */ (r.params).env, ...(/** @type {object} */ (r.body ?? {})) })) }, ...write, schema: { params: Schemas.keyEnvParams, body: Schemas.copyEnv } }, async (request, reply) => {
      const to = /** @type {{ to: string }} */ (request.body).to;
      s.assertEnv(to);
      ApiKeyAuth.assertEnv(request.apiKey, to);
      if (this.changes.isProtected(to)) return reply.code(202).send({ change: changeView(this.changes.request(key(request), to, 'copy', { from: env(request) }, actor(request))) });
      return { env: to, state: Views.env(s.copyEnv(key(request), env(request), to, actor(request))) };
    });

    // ---- change requests (two-person rule on PROTECTED_ENVS)
    api.get('/changes', { ...read, schema: { querystring: Schemas.changesQuery } }, async (request) => {
      const q = /** @type {{ status?: any, key?: string, limit?: string, cursor?: string }} */ (request.query);
      const limit = q.limit ? Number(q.limit) : 50;
      const before = q.cursor ? Cursor.decode(q.cursor, FlagsApi.#isChangeCursor).id : undefined;
      const rows = this.changes.list({ status: q.status, key: q.key, envs: request.apiKey.envs ?? null, limit: limit + 1, before });
      const { items, nextCursor } = Page.of(rows, limit, (last) => ({ id: last.id }));
      return { items: items.map(changeView), nextCursor, protectedEnvs: this.config.protectedEnvs, approvalTtlHours: this.config.approvalTtlHours, approverRole: this.config.approverRole };
    });
    const change = (/** @type {FastifyRequest} */ r) => {
      const c = this.changes.get(/** @type {{ id: string }} */ (r.params).id);
      ApiKeyAuth.assertEnv(r.apiKey, c.env);
      if (c.kind === 'copy') ApiKeyAuth.assertEnv(r.apiKey, JSON.parse(c.payload).from); // the approver must be allowed to see the source too
      return c;
    };
    api.post('/changes/:id/approve', { config: { idempotent: true, audit: AuditClient.route('atc-flags.change.approve', (r) => ({ type: 'change', id: /** @type {any} */ (r.params).id })) }, ...write, schema: { params: Schemas.changeParams } }, async (request) => {
      const c = change(request);
      // Approving a delete deletes the flag in every environment: the same rule as DELETE itself.
      if (c.kind === 'flag' && request.apiKey.envs && JSON.parse(c.payload).delete) throw new FlagError('FORBIDDEN', 'an environment-scoped key cannot approve the deletion of a flag');
      const r = this.changes.approve(c.id, approver(request));
      return { change: changeView(r.change), env: c.env, state: r.state ? Views.env(r.state) : null };
    });
    api.post('/changes/:id/reject', { config: { idempotent: true, audit: AuditClient.route('atc-flags.change.reject', (r) => ({ type: 'change', id: /** @type {any} */ (r.params).id })) }, ...write, schema: { params: Schemas.changeParams, body: Schemas.rejectChange } }, async (request) => {
      const c = change(request);
      return { change: changeView(this.changes.reject(c.id, actor(request), /** @type {{ note?: string }} */ (request.body ?? {}).note ?? null)) };
    });

    // ---- segments (shared by every environment). With PROTECTED_ENVS a rule change to a segment that any flag
    // rule references is reviewed like a flag-level change (kind `segment`), so one key cannot retarget a protected
    // environment through the segment behind its rule. Unreferenced segments and descriptions change at once.
    const seg = this.segmentService;
    const segKey = (/** @type {FastifyRequest} */ r) => /** @type {{ key: string }} */ (r.params).key;
    const segWrite = (/** @type {FastifyRequest} */ r) => { if (r.apiKey.envs) throw new FlagError('FORBIDDEN', 'an environment-scoped key cannot change segments: they apply to every environment'); return actor(r); };
    api.post('/segments', { config: { idempotent: true, audit: AuditClient.route('atc-flags.segment.create', (_r, b) => ({ type: 'segment', id: b.segment.key })) }, ...write, schema: { body: Schemas.createSegment } }, async (request, reply) => {
      const row = seg.create(/** @type {any} */ (request.body), segWrite(request));
      reply.header('location', `/v1/segments/${row.key}`);
      return reply.code(201).send({ segment: Views.segment(row, []) });
    });
    api.get('/segments', { ...read, schema: { querystring: Schemas.segmentsQuery } }, async (request) => {
      const q = /** @type {{ q?: string, limit?: string, cursor?: string }} */ (request.query);
      const { items, nextCursor } = seg.list({ q: q.q }, { limit: q.limit ? Number(q.limit) : 50, cursor: q.cursor });
      return { items: items.map((row) => Views.segment(row, seg.usedBy(row.key))), nextCursor };
    });
    api.get('/segments/:key', { ...read, schema: { params: Schemas.keyParams } }, async (request) => ({ segment: Views.segment(seg.get(segKey(request)), seg.usedBy(segKey(request))) }));
    api.patch('/segments/:key', { config: { audit: AuditClient.route('atc-flags.segment.update', (r) => ({ type: 'segment', id: /** @type {any} */ (r.params).key }), (r) => ({ patch: r.body })) }, ...write, schema: { params: Schemas.keyParams, body: Schemas.patchSegment } }, async (request, reply) => {
      const patch = /** @type {{ description?: string, rules?: unknown }} */ (request.body);
      const who = segWrite(request);
      if (this.config.protectedEnvs.length && patch.rules !== undefined && seg.usedBy(segKey(request)).length) {
        if (patch.description !== undefined) throw new FlagError('INVALID_VALUE', 'rules of a referenced segment are reviewed in PROTECTED_ENVS; send the description in a separate request', { where: 'body' });
        return reply.code(202).send({ change: changeView(this.changes.request(segKey(request), this.config.protectedEnvs[0], 'segment', { rules: patch.rules }, who)) });
      }
      const row = seg.update(segKey(request), patch, who);
      return { segment: Views.segment(row, seg.usedBy(row.key)) };
    });
    api.delete('/segments/:key', { config: { audit: AuditClient.route('atc-flags.segment.delete', (r) => ({ type: 'segment', id: /** @type {any} */ (r.params).key })) }, ...write, schema: { params: Schemas.keyParams } }, async (request, reply) => {
      seg.remove(segKey(request), segWrite(request));
      return reply.code(204).send();
    });

    // ---- evaluation
    api.post('/evaluate', { ...read, schema: { body: Schemas.evaluateBody } }, async (request, reply) => {
      const b = /** @type {{ env: string, context?: Context, keys?: string[], details?: boolean }} */ (request.body);
      return this.#evaluate(reply, request, b.env, b.context ?? {}, b.keys, b.details === true);
    });

    api.get('/evaluate', { ...read, schema: { querystring: Schemas.evaluateQuery } }, async (request, reply) => {
      const q = /** @type {Record<string, string|undefined>} */ (request.query);
      /** @type {Context} */
      const ctx = {};
      if (q.userId) ctx.userId = q.userId;
      if (q.email) ctx.email = q.email;
      // The same bounds as the POST form's `context.attrs` (32 attributes, named like identifiers).
      const attrs = Object.entries(q).filter(([k, v]) => k.startsWith('attrs.') && v !== undefined);
      if (attrs.length > Schemas.ATTRS_MAX) throw new FlagError('INVALID_VALUE', `at most ${Schemas.ATTRS_MAX} attrs.* parameters`, { where: 'query' });
      for (const [k, v] of attrs) {
        const name = k.slice(6);
        if (!Schemas.ATTR_NAME.test(name)) throw new FlagError('INVALID_VALUE', `attribute name "${name}" must match ${Schemas.ATTR_NAME.source}`, { where: 'query' });
        (ctx.attrs ??= {})[name] = /** @type {string} */ (v);
      }
      return this.#evaluate(reply, request, /** @type {string} */ (q.env), ctx, q.keys ? q.keys.split(',').filter(Boolean) : undefined, q.details === 'true');
    });

    api.get('/snapshot/:env', { ...read, schema: { params: Schemas.envParams } }, async (request, reply) => {
      const e = env(request);
      const snap = s.snapshot(e);
      const etag = `"${e}-${snap.version}"`;
      reply.header('etag', etag).header('cache-control', 'private, max-age=0, must-revalidate');
      if (request.headers['if-none-match'] === etag) return reply.code(304).send();
      return snap;
    });

    api.get('/stats', read, async (request) => {
      const c = this.flags.counts();
      const visible = this.#visibleEnvs(request);
      return {
        flags: { total: c.total, archived: c.archived, stale: s.staleKeys().size },
        segments: this.segmentService.segments.count(),
        changes: { pending: this.changes.pendingCount() },
        environments: visible.map((e) => ({ env: e, version: this.flags.version(e), enabled: c.byEnv.find((x) => x.env === e)?.enabled ?? 0, evaluations: s.evaluationTotal(e) })),
      };
    });
  }

  /**
   * @param {FastifyReply} reply
   * @param {FastifyRequest} request
   * @param {string} env
   * @param {Context} ctx
   * @param {string[]|undefined} keys
   * @param {boolean} details
   */
  #evaluate(reply, request, env, ctx, keys, details) {
    this.service.assertEnv(env);
    ApiKeyAuth.assertEnv(request.apiKey, env);
    const { version, results } = this.service.evaluate(env, ctx, keys);
    reply.header('x-flags-version', String(version));
    if (details) return { env, version, flags: results };
    return { env, version, flags: Object.fromEntries(Object.entries(results).map(([k, r]) => [k, r.value])) };
  }

  /**
   * @param {string|null} key
   * @param {{ limit?: string, cursor?: string }} q
   */
  #history(key, q) {
    const limit = q.limit ? Number(q.limit) : 50;
    const beforeId = q.cursor ? Cursor.decode(q.cursor, FlagsApi.#isHistoryCursor).seq : undefined;
    const rows = this.history.list(key, { limit: limit + 1, beforeId });
    const { items, nextCursor } = Page.of(rows, limit, (last) => ({ seq: last.id }));
    return { items: items.map(Views.history), nextCursor };
  }

  static #CHANGE_ID = new RegExp(Ids.pattern('chg'));

  /**
   * Shape of the change list's opaque cursor: `{ id }` of the last change on the page.
   * @param {Record<string, unknown>} p
   * @returns {p is { id: string }}
   */
  static #isChangeCursor(p) {
    return typeof p.id === 'string' && FlagsApi.#CHANGE_ID.test(p.id);
  }

  /**
   * Shape of the history lists' opaque cursor: `{ seq }` of the last row on the page.
   * @param {Record<string, unknown>} p
   * @returns {p is { seq: number }}
   */
  static #isHistoryCursor(p) {
    return Number.isSafeInteger(p.seq) && /** @type {number} */ (p.seq) > 0;
  }

  /** @param {FastifyInstance} ops */
  #registerMetrics(ops) {
    ops.addHook('onRequest', this.auth.hook);
    ops.get('/metrics', { logLevel: 'warn', preValidation: ApiKeyAuth.require('read') }, async (_request, reply) => {
      const c = this.flags.counts();
      reply.type('text/plain; version=0.0.4; charset=utf-8');
      return [
        '# HELP flags_total Flags, by archive state.',
        '# TYPE flags_total gauge',
        `flags_total{state="active"} ${c.total - c.archived}`,
        `flags_total{state="archived"} ${c.archived}`,
        '# HELP flags_stale_total Active flags not evaluated, or fully on in every environment, for STALE_AFTER_DAYS.',
        '# TYPE flags_stale_total gauge',
        `flags_stale_total ${this.service.staleKeys().size}`,
        '# HELP flags_segments_total Segments defined.',
        '# TYPE flags_segments_total gauge',
        `flags_segments_total ${this.segmentService.segments.count()}`,
        '# HELP flags_changes_pending Change requests waiting for approval.',
        '# TYPE flags_changes_pending gauge',
        `flags_changes_pending ${this.changes.pendingCount()}`,
        '# HELP flags_enabled Enabled flags per environment.',
        '# TYPE flags_enabled gauge',
        ...c.byEnv.map((e) => `flags_enabled{env="${e.env}"} ${e.enabled}`),
        '# HELP flags_env_version Change counter per environment.',
        '# TYPE flags_env_version gauge',
        ...this.config.environments.map((e) => `flags_env_version{env="${e}"} ${this.flags.version(e)}`),
        '# HELP flags_evaluations_total Evaluation requests over the lifetime of the database, per environment.',
        '# TYPE flags_evaluations_total counter',
        ...this.config.environments.map((e) => `flags_evaluations_total{env="${e}"} ${this.service.evaluationTotal(e)}`),
        ...AuditMetrics.lines(this.audit),
        ...(this.publisher?.metricLines() ?? []),
        '# HELP flags_process_uptime_seconds Process uptime.',
        '# TYPE flags_process_uptime_seconds gauge',
        `flags_process_uptime_seconds ${process.uptime().toFixed(0)}`,
        '',
      ].join('\n');
    });
  }
}
