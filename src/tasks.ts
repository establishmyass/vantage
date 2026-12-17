import { EventEmitter } from 'node:events';
import { errorText, log } from './log.ts';
import type { Store } from './store.ts';

/**
 * Work with no time limit. A caller waits a moment for the result, and after that the work goes on in the
 * background while the chat gets a number to ask about. When it ends, the chat is woken up.
 */
export type Task = {
  id: number; sessionId: string; title: string; startedAt: number; endedAt: number | null;
  state: 'running' | 'done' | 'failed' | 'stopped' | 'lost'; output: string;
};

const MIGRATIONS = [`
  CREATE TABLE tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    state TEXT NOT NULL DEFAULT 'running',
    output TEXT NOT NULL DEFAULT ''
  ) STRICT;
`];
const COLUMNS = 'id, session_id AS sessionId, title, started_at AS startedAt, ended_at AS endedAt, state, output';
const MAX_KEPT = 100_000;

type Work = (signal: AbortSignal, report: (soFar: string) => void) => Promise<string>;

export class Tasks {
  readonly events = new EventEmitter<{ changed: [] }>().setMaxListeners(0);
  /** Set once the run loop exists. */
  wake: (sessionId: string) => void = () => {};
  #store: Store;
  #running = new Map<number, { controller: AbortController; output: () => string }>();
  #closing = false;

  constructor(store: Store) {
    this.#store = store;
    store.migrate('tasks', MIGRATIONS);
    // Background work dies with the process, and the chat that started it has to know.
    const lost = store.db.prepare(`SELECT ${COLUMNS} FROM tasks WHERE state = 'running'`).all() as Task[];
    store.transaction(() => lost.forEach((task) => {
      this.#end(task.id, 'lost', '');
      store.enqueue(task.sessionId, `[Background task ${task.id}] was cut off by a restart: ${task.title}`, 'Background task');
    }));
  }

  async run({ sessionId, title, waitMs, signal }: { sessionId: string; title: string; waitMs: number; signal: AbortSignal }, work: Work): Promise<string> {
    const controller = new AbortController();
    const stop = () => controller.abort(signal.reason);
    signal.throwIfAborted();
    signal.addEventListener('abort', stop, { once: true });
    let output = '';
    const result = work(controller.signal, (soFar) => { output = soFar; });
    const { promise: waited, resolve: giveUp } = Promise.withResolvers<'waited'>();
    const timer = setTimeout(() => giveUp('waited'), waitMs);
    try {
      const first = await Promise.race([result.then((text) => ({ text })), waited]);
      if (first !== 'waited') return first.text;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    }
    const id = Number(this.#store.db.prepare('INSERT INTO tasks (session_id, title, started_at) VALUES (?, ?, ?)')
      .run(sessionId, title.slice(0, 300), Date.now() - waitMs).lastInsertRowid);
    this.#running.set(id, { controller, output: () => output });
    this.events.emit('changed');
    void result.then((text) => this.#finish(id, sessionId, title, 'done', text), (error) => this.#finish(id, sessionId, title, 'failed', errorText(error)));
    return `Still running, so it went on in the background as task ${id}. You will get a message here when it ends, so do not wait for it: carry on with something else, or end your turn. Use task_output to look at it and task_stop to stop it.${output ? `\n\nOutput so far:\n${output.slice(-4000)}` : ''}`;
  }

  #finish(id: number, sessionId: string, title: string, state: 'done' | 'failed', text: string): void {
    const stopped = this.#running.get(id)?.controller.signal.aborted;
    this.#running.delete(id);
    // On shutdown the row stays as it is, and the next boot reports it as cut off.
    if (this.#closing || !this.#store.session(sessionId)) return;
    this.#end(id, stopped ? 'stopped' : state, text);
    this.events.emit('changed');
    if (stopped) return;
    log('info', 'task.ended', { task: id, session: sessionId, state });
    // What it printed is left out: it is information, and this message speaks with more authority than that.
    this.#store.enqueue(sessionId, `[Background task ${id}] ${state === 'done' ? 'finished' : 'failed'}: ${title.slice(0, 300)}\nRead the result with task_output.`, 'Background task');
    this.wake(sessionId);
  }

  #end(id: number, state: Task['state'], output: string): void {
    this.#store.db.prepare('UPDATE tasks SET state = ?, ended_at = ?, output = ? WHERE id = ?').run(state, Date.now(), output.slice(-MAX_KEPT), id);
  }

  get(id: number): Task | undefined {
    const task = this.#store.db.prepare(`SELECT ${COLUMNS} FROM tasks WHERE id = ?`).get(id) as Task | undefined;
    return task && { ...task, output: this.#running.get(id)?.output() ?? task.output };
  }

  running(): Omit<Task, 'output'>[] {
    return this.#store.db.prepare(`SELECT id, session_id AS sessionId, title, started_at AS startedAt, ended_at AS endedAt, state FROM tasks WHERE state = 'running' ORDER BY id`).all() as Omit<Task, 'output'>[];
  }

  stop(id: number): void {
    const task = this.#running.get(id);
    if (!task) throw new Error(`Task ${id} is not running.`);
    task.controller.abort(new Error('Stopped.'));
  }

  stopAll(sessionId: string): void {
    for (const task of this.running()) if (task.sessionId === sessionId) this.#running.get(task.id)?.controller.abort(new Error('Stopped.'));
  }

  close(): void {
    this.#closing = true;
    for (const { controller } of this.#running.values()) controller.abort(new Error('Vantage is stopping.'));
  }
}
