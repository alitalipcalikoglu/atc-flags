/**
 * Periodic jobs: the retention purge (change-history rows older than the window; decided change
 * requests) runs once at start and then hourly; the approval sweep (pending change requests past
 * `APPROVAL_TTL_HOURS` become `expired`) runs every minute. Flags and their states are kept.
 */
export class Maintenance {
  static INTERVAL_MS = 3_600_000;
  static SWEEP_MS = 60_000;

  /**
   * @param {object} deps
   * @param {import('./store/history-store.js').HistoryStore} deps.history
   * @param {import('./domain/change-requests.js').ChangeRequests|null} [deps.changes]
   * @param {import('./types.js').Logger} deps.log
   * @param {{ historyRetentionDays: number }} deps.options
   */
  constructor({ history, changes = null, log, options }) {
    this.history = history;
    this.changes = changes;
    this.log = log;
    this.options = options;
    /** @type {NodeJS.Timeout|null} */
    this.timer = null;
    /** @type {NodeJS.Timeout|null} */
    this.sweeper = null;
  }

  start() {
    if (this.timer) return;
    this.run();
    this.timer = setInterval(() => this.run(), Maintenance.INTERVAL_MS);
    this.timer.unref();
    this.sweeper = setInterval(() => this.sweep(), Maintenance.SWEEP_MS);
    this.sweeper.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.sweeper) clearInterval(this.sweeper);
    this.timer = null;
    this.sweeper = null;
  }

  /** Expire lapsed change requests. @param {number} [now] @returns {number|null} How many, or null when it failed. */
  sweep(now = Date.now()) {
    try {
      const expired = this.changes?.expire(now) ?? 0;
      if (expired) this.log.info({ expired }, 'approval sweep expired pending change requests');
      return expired;
    } catch (err) {
      this.log.error({ err }, 'approval sweep failed');
      return null;
    }
  }

  /** @param {number} [now] */
  run(now = Date.now()) {
    this.sweep(now);
    try {
      const before = now - this.options.historyRetentionDays * 86_400_000;
      const deleted = this.history.purge(before);
      if (deleted) this.log.info({ deleted }, 'retention purge removed history rows');
      const changes = this.changes?.purge(before) ?? 0;
      if (changes) this.log.info({ deleted: changes }, 'retention purge removed decided change requests');
      return deleted;
    } catch (err) {
      this.log.error({ err }, 'maintenance failed');
      return null;
    }
  }
}
