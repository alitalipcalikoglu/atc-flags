import { Ids } from '@atc-web/atc-service-core/ids';
/** JSON Schemas for the HTTP surface. */
export class Schemas {
  /** Bounds shared by the POST `context.attrs` schema and the GET `attrs.*` query form. */
  static ATTRS_MAX = 32;
  static ATTR_NAME = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;

  static key = { type: 'string', pattern: '^[a-z0-9]+([.\\-_][a-z0-9]+)*$', maxLength: 80 };
  /** Opaque list cursor (core `Cursor`); its content is checked when it is decoded. */
  static cursor = { type: 'string', minLength: 1, maxLength: 512 };
  static env = { type: 'string', pattern: '^[a-z][a-z0-9-]{0,31}$' };
  static kind = { type: 'string', enum: ['boolean', 'string', 'number', 'json'] };
  static tags = { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 40 } };
  static description = { type: 'string', maxLength: 500 };
  /** Values are checked against the flag's kind in the domain layer; here anything JSON is accepted. */
  static any = {};

  /**
   * @param {string[]} required
   * @param {Record<string, object>} properties
   */
  static body(required, properties) {
    return { type: 'object', additionalProperties: false, required, properties };
  }

  /** Shapes are checked in depth by the domain layer (ValueCheck); the wire schema bounds sizes only. */
  static prerequisites = { type: 'array', maxItems: 10, items: { type: 'object' } };
  static variations = { type: 'array', maxItems: 10, items: { type: 'object' } };

  static create = Schemas.body(['key', 'kind'], { key: Schemas.key, kind: Schemas.kind, description: Schemas.description, tags: Schemas.tags, value: Schemas.any, offValue: Schemas.any, enabled: { type: 'boolean' }, prerequisites: Schemas.prerequisites });
  static patchFlag = { type: 'object', additionalProperties: false, minProperties: 1, properties: { description: Schemas.description, tags: Schemas.tags, archived: { type: 'boolean' }, reshuffle: { type: 'boolean' }, prerequisites: Schemas.prerequisites } };
  static patchEnv = {
    type: 'object', additionalProperties: false, minProperties: 1,
    properties: { enabled: { type: 'boolean' }, value: Schemas.any, offValue: Schemas.any, percentage: { type: 'integer', minimum: 0, maximum: 100 }, rules: { type: 'array', maxItems: 100 }, variations: Schemas.variations },
  };
  static createSegment = Schemas.body(['key'], { key: Schemas.key, description: Schemas.description, rules: { type: 'array', maxItems: 100 } });
  static patchSegment = { type: 'object', additionalProperties: false, minProperties: 1, properties: { description: Schemas.description, rules: { type: 'array', maxItems: 100 } } };
  static segmentsQuery = { type: 'object', additionalProperties: false, properties: { q: { type: 'string', minLength: 1, maxLength: 120 }, limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|1[0-9][0-9]|200)$' }, cursor: Schemas.cursor } };
  static copyEnv = Schemas.body(['to'], { to: Schemas.env });

  static keyParams = { type: 'object', properties: { key: Schemas.key }, required: ['key'] };
  static keyEnvParams = { type: 'object', properties: { key: Schemas.key, env: Schemas.env }, required: ['key', 'env'] };
  static envParams = { type: 'object', properties: { env: Schemas.env }, required: ['env'] };

  static listQuery = {
    type: 'object', additionalProperties: false,
    properties: {
      q: { type: 'string', minLength: 1, maxLength: 120 }, tag: { type: 'string', minLength: 1, maxLength: 40 }, kind: Schemas.kind,
      archived: { type: 'string', enum: ['true', 'false'] }, stale: { type: 'string', enum: ['true'] },
      limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|1[0-9][0-9]|200)$' }, cursor: Schemas.cursor,
    },
  };

  static changeParams = { type: 'object', properties: { id: { type: 'string', pattern: Ids.pattern('chg') } }, required: ['id'] };
  static changesQuery = { type: 'object', additionalProperties: false, properties: { status: { type: 'string', enum: ['pending', 'approved', 'rejected', 'expired'] }, key: Schemas.key, segment: Schemas.key, limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|100)$' }, cursor: Schemas.cursor } };
  static rejectChange = { type: ['object', 'null'], additionalProperties: false, properties: { note: { type: 'string', maxLength: 500 } } };
  static historyQuery = { type: 'object', additionalProperties: false, properties: { limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|100)$' }, cursor: Schemas.cursor } };

  static context = {
    type: 'object', additionalProperties: false,
    properties: {
      userId: { type: 'string', minLength: 1, maxLength: 128 }, email: { type: 'string', minLength: 3, maxLength: 254 },
      attrs: { type: 'object', maxProperties: Schemas.ATTRS_MAX, additionalProperties: { type: 'string', maxLength: 128 }, propertyNames: { pattern: Schemas.ATTR_NAME.source } },
    },
  };
  static evaluateBody = Schemas.body(['env'], { env: Schemas.env, context: Schemas.context, keys: { type: 'array', maxItems: 200, items: Schemas.key }, details: { type: 'boolean' } });
  /** GET form: `?env=prod&userId=u1&email=&attrs.plan=pro&keys=a,b&details=true` (attrs.* accepted via additionalProperties). */
  static evaluateQuery = {
    type: 'object', additionalProperties: { type: 'string', maxLength: 128 }, required: ['env'],
    properties: { env: Schemas.env, userId: { type: 'string', minLength: 1, maxLength: 128 }, email: { type: 'string', maxLength: 254 }, keys: { type: 'string', maxLength: 4_000 }, details: { type: 'string', enum: ['true', 'false'] } },
  };
}
