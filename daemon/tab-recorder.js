import { EventEmitter } from 'node:events';

/**
 * TabRecorder
 *
 * TODO (Phase 4): Subscribe to Page.* CDP events (frameNavigated,
 * loadEventFired, etc.) on each attached target and write page_visit rows
 * to the database.  Emits 'visit-started' / 'visit-ended' events consumed
 * by downstream modules that need the current page_visit_id.
 *
 * Emits:
 *   'visit-started' — { targetId, pageVisitId, url }
 *   'visit-ended'   — { targetId, pageVisitId }
 */
export class TabRecorder extends EventEmitter {
  /**
   * @param {{ capture: object }} config
   * @param {import('better-sqlite3').Database} db
   */
  constructor(config, db) {
    super();
    this.config = config;
    this.db = db;
  }

  // TODO Phase 4: attach CDP Page domain listeners per target
}
