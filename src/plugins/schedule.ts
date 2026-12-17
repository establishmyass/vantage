import type { Plugin } from '../plugins.ts';
import { localTime } from '../agent.ts';
import type { Store } from '../store.ts';

const MIGRATIONS = [`
  CREATE TABLE jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    prompt TEXT NOT NULL,
    next_at INTEGER NOT NULL,
    every_ms INTEGER
  ) STRICT;
  CREATE INDEX jobs_by_time ON jobs(next_at);
`];

export type Job = { id: number; sessionId: string; prompt: string; nextAt: number; everyMs: number | null };
const COLUMNS = 'id, session_id AS sessionId, prompt, next_at AS nextAt, every_ms AS everyMs';

export const listJobs = (store: Store): Job[] =>
  store.db.prepare(`SELECT ${COLUMNS} FROM jobs ORDER BY next_at`).all() as Job[];

export const cancelJob = (store: Store, id: number): boolean =>
  store.db.prepare('DELETE FROM jobs WHERE id = ?').run(id).changes > 0;

/**
 * Puts due jobs in their chats' inboxes and returns those chats. Moving a job on and delivering its prompt commit
 * together, so a crash can neither lose nor repeat one. Runs missed while the server was down become one late run.
 */
export function fireDue(store: Store, now = Date.now()): string[] {
  return store.transaction(() => {
    const due = store.db.prepare(`SELECT ${COLUMNS} FROM jobs WHERE next_at <= ? ORDER BY next_at`).all(now) as Job[];
    for (const job of due) {
      if (job.everyMs) {
        const missed = Math.floor((now - job.nextAt) / job.everyMs);
        store.db.prepare('UPDATE jobs SET next_at = ? WHERE id = ?').run(job.nextAt + (missed + 1) * job.everyMs, job.id);
      } else cancelJob(store, job.id);
      store.enqueue(job.sessionId, `[Scheduled task ${job.id}] ${job.prompt}`, 'Scheduled task');
    }
    return [...new Set(due.map((job) => job.sessionId))];
  });
}

export const schedule: Plugin = {
  name: 'schedule',
  setup({ store, agent, setTools, every }) {
    store.migrate('schedule', MIGRATIONS);
    every(5_000, () => fireDue(store).forEach((sessionId) => agent.wake(sessionId)));
    const describe = (job: Job) =>
      `#${job.id}: next at ${localTime(store, new Date(job.nextAt))}${job.everyMs ? `, then every ${job.everyMs / 60_000} min` : ''}. ${job.prompt}`;
    setTools([
      {
        name: 'schedule_create',
        safe: true,
        chatOnly: true,
        description: 'Wake yourself up later in this chat with a prompt, once or on repeat. Use it for monitoring, reminders and recurring work. Give `at`, `every_minutes`, or both (first run at `at`, then repeating). Each run costs a model call, so use the interval the user names. If they name none, pick the longest one that still does the job.',
        input: {
          type: 'object',
          additionalProperties: false,
          required: ['prompt'],
          anyOf: [{ required: ['at'] }, { required: ['every_minutes'] }],
          properties: {
            prompt: { type: 'string', minLength: 1, description: 'What to do then. Write it for a reader with no other context.' },
            at: { type: 'string', description: 'ISO 8601 time with a UTC offset, such as 2026-01-31T09:00:00+08:00' },
            every_minutes: { type: 'integer', minimum: 1 },
          },
        },
        async run({ prompt, at, every_minutes }: { prompt: string; at?: string; every_minutes?: number }, { sessionId }) {
          const everyMs = every_minutes ? every_minutes * 60_000 : null;
          const nextAt = at ? Date.parse(at) : Date.now() + everyMs!;
          // Without an offset, a server in UTC would quietly run it at the wrong hour.
          if (Number.isNaN(nextAt) || (at && !/(Z|[+-]\d\d:?\d\d)$/.test(at))) throw new Error('`at` must be an ISO 8601 time that ends in Z or an offset such as +08:00.');
          if (nextAt < Date.now() - 60_000) throw new Error(`That time has passed. It is now ${localTime(store)}.`);
          const job = store.db.prepare(`INSERT INTO jobs (session_id, prompt, next_at, every_ms) VALUES (?, ?, ?, ?) RETURNING ${COLUMNS}`)
            .get(sessionId, prompt, nextAt, everyMs) as Job;
          return `Scheduled ${describe(job)}`;
        },
      },
      {
        name: 'schedule_list',
        safe: true,
        chatOnly: true,
        description: 'List every scheduled task, in all chats.',
        input: { type: 'object', additionalProperties: false, properties: {} },
        run: async () => listJobs(store).map(describe).join('\n') || 'Nothing is scheduled.',
      },
      {
        name: 'schedule_cancel',
        safe: true,
        chatOnly: true,
        description: 'Cancel a scheduled task by its number.',
        input: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'integer' } } },
        async run({ id }: { id: number }) {
          if (!cancelJob(store, id)) throw new Error(`There is no scheduled task #${id}.`);
          return `Cancelled #${id}.`;
        },
      },
    ]);
  },
};
