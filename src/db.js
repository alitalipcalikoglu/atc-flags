import { Database as CoreDatabase } from '@atc-web/atc-service-core/db';

/** SQLite connection with schema migrations applied on open. */
export class Database extends CoreDatabase {
  static MIGRATIONS = [
    `
    CREATE TABLE flags (
      key          TEXT PRIMARY KEY,
      kind         TEXT NOT NULL CHECK (kind IN ('boolean', 'string', 'number', 'json')),
      description  TEXT NOT NULL DEFAULT '',
      tags         TEXT NOT NULL DEFAULT '[]',
      archived     INTEGER NOT NULL DEFAULT 0,
      rollout_salt TEXT NOT NULL,
      created_by   TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL
    );

    CREATE TABLE flag_envs (
      key         TEXT NOT NULL REFERENCES flags(key) ON DELETE CASCADE,
      env         TEXT NOT NULL,
      enabled     INTEGER NOT NULL DEFAULT 0,
      value       TEXT NOT NULL,
      off_value   TEXT NOT NULL,
      percentage  INTEGER NOT NULL DEFAULT 100,
      rules       TEXT NOT NULL DEFAULT '[]',
      version     INTEGER NOT NULL DEFAULT 1,
      updated_by  TEXT NOT NULL,
      updated_at  INTEGER NOT NULL,
      PRIMARY KEY (key, env)
    );
    CREATE INDEX flag_envs_env ON flag_envs (env);

    -- One counter per environment, bumped on every change; the snapshot ETag.
    CREATE TABLE env_versions (
      env     TEXT PRIMARY KEY,
      version INTEGER NOT NULL DEFAULT 0
    );

    -- Lifetime evaluation counts per environment, flushed from memory every few seconds.
    CREATE TABLE eval_counts (
      env   TEXT PRIMARY KEY,
      total INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE history (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      key     TEXT NOT NULL,
      env     TEXT,
      action  TEXT NOT NULL,
      actor   TEXT NOT NULL,
      before  TEXT,
      after   TEXT,
      at      INTEGER NOT NULL
    );
    CREATE INDEX history_key ON history (key, id DESC);
    CREATE INDEX history_at ON history (at);
    `,
    `
    -- Two-person rule: a change to a protected environment waits here until a different person approves it.
    CREATE TABLE changes (
      id            TEXT PRIMARY KEY,
      flag_key      TEXT NOT NULL,
      env           TEXT NOT NULL,
      kind          TEXT NOT NULL CHECK (kind IN ('update', 'copy')),
      payload       TEXT NOT NULL,
      base_updated  INTEGER NOT NULL,  -- version of the environment state when requested
      status        TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
      requested_by  TEXT NOT NULL,
      requested_at  INTEGER NOT NULL,
      decided_by    TEXT,
      decided_at    INTEGER,
      note          TEXT
    );
    CREATE INDEX changes_status ON changes (status, requested_at DESC);
    CREATE INDEX changes_flag ON changes (flag_key, requested_at DESC);
    `,
    `
    -- Flag-level changes (archive, reshuffle, delete) go through approval too; SQLite cannot widen a CHECK, so the table is rebuilt.
    CREATE TABLE changes_v2 (
      id            TEXT PRIMARY KEY,
      flag_key      TEXT NOT NULL,
      env           TEXT NOT NULL,
      kind          TEXT NOT NULL CHECK (kind IN ('update', 'copy', 'flag')),
      payload       TEXT NOT NULL,
      base_updated  INTEGER NOT NULL,
      status        TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
      requested_by  TEXT NOT NULL,
      requested_at  INTEGER NOT NULL,
      decided_by    TEXT,
      decided_at    INTEGER,
      note          TEXT
    );
    INSERT INTO changes_v2 SELECT id, flag_key, env, kind, payload, base_updated, status, requested_by, requested_at, decided_by, decided_at, note FROM changes;
    DROP TABLE changes;
    ALTER TABLE changes_v2 RENAME TO changes;
    CREATE INDEX changes_status ON changes (status, requested_at DESC);
    CREATE INDEX changes_flag ON changes (flag_key, requested_at DESC);
    `,
    `
    -- Prerequisites (flag-level), multivariate variations (per environment), segments, approval expiry, stale tracking.
    ALTER TABLE flags ADD COLUMN prerequisites TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE flag_envs ADD COLUMN variations TEXT NOT NULL DEFAULT '[]';

    -- Named audiences shared by flag rules ("segment": key): match-only rules, any of which places a context in the segment.
    CREATE TABLE segments (
      key         TEXT PRIMARY KEY,
      description TEXT NOT NULL DEFAULT '',
      rules       TEXT NOT NULL DEFAULT '[]',
      version     INTEGER NOT NULL DEFAULT 1,
      created_by  TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      updated_by  TEXT NOT NULL,
      updated_at  INTEGER NOT NULL
    );

    -- When each flag was last evaluated (any environment, snapshot included); the stale-flag signal.
    CREATE TABLE flag_evals (
      key     TEXT PRIMARY KEY REFERENCES flags(key) ON DELETE CASCADE,
      last_at INTEGER NOT NULL
    );

    -- Pending approvals expire (APPROVAL_TTL_HOURS); SQLite cannot widen a CHECK, so the table is rebuilt once more.
    CREATE TABLE changes_v3 (
      id            TEXT PRIMARY KEY,
      flag_key      TEXT NOT NULL,
      env           TEXT NOT NULL,
      kind          TEXT NOT NULL CHECK (kind IN ('update', 'copy', 'flag')),
      payload       TEXT NOT NULL,
      base_updated  INTEGER NOT NULL,
      status        TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
      requested_by  TEXT NOT NULL,
      requested_at  INTEGER NOT NULL,
      expires_at    INTEGER,
      decided_by    TEXT,
      decided_at    INTEGER,
      note          TEXT
    );
    INSERT INTO changes_v3 (id, flag_key, env, kind, payload, base_updated, status, requested_by, requested_at, decided_by, decided_at, note)
      SELECT id, flag_key, env, kind, payload, base_updated, status, requested_by, requested_at, decided_by, decided_at, note FROM changes;
    DROP TABLE changes;
    ALTER TABLE changes_v3 RENAME TO changes;
    CREATE INDEX changes_status ON changes (status, requested_at DESC);
    CREATE INDEX changes_flag ON changes (flag_key, requested_at DESC);
    CREATE INDEX changes_expiry ON changes (status, expires_at);
    `,
    `
    -- Segment rule changes are reviewed too when a flag rule references the segment (kind 'segment'); the CHECK widens by rebuild.
    CREATE TABLE changes_v4 (
      id            TEXT PRIMARY KEY,
      flag_key      TEXT NOT NULL,
      env           TEXT NOT NULL,
      kind          TEXT NOT NULL CHECK (kind IN ('update', 'copy', 'flag', 'segment')),
      payload       TEXT NOT NULL,
      base_updated  INTEGER NOT NULL,
      status        TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
      requested_by  TEXT NOT NULL,
      requested_at  INTEGER NOT NULL,
      expires_at    INTEGER,
      decided_by    TEXT,
      decided_at    INTEGER,
      note          TEXT
    );
    INSERT INTO changes_v4 SELECT id, flag_key, env, kind, payload, base_updated, status, requested_by, requested_at, expires_at, decided_by, decided_at, note FROM changes;
    DROP TABLE changes;
    ALTER TABLE changes_v4 RENAME TO changes;
    CREATE INDEX changes_status ON changes (status, requested_at DESC);
    CREATE INDEX changes_flag ON changes (flag_key, requested_at DESC);
    CREATE INDEX changes_expiry ON changes (status, expires_at);
    `,
    `
    -- Digest of each segment's rules a pending change references, as they were when it was requested.
    ALTER TABLE changes ADD COLUMN segment_pins TEXT NOT NULL DEFAULT '{}';
    `,
    `
    -- Rejected and expired segment changes were logged under the bare key, in the history of a flag that
    -- happens to have the same one; they belong to the segment's.
    UPDATE history SET key = 'segment:' || key
      WHERE action IN ('change.rejected', 'change.expired') AND key NOT LIKE 'segment:%'
        AND json_extract(after, '$.change') IN (SELECT id FROM changes WHERE kind = 'segment');
    `,
  ];
}
