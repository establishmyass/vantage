import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { errorText, log } from './log.ts';
import type { Store } from './store.ts';

/**
 * The one place that decides whether an action may happen. The main chat's own tools, the agents it runs on and
 * every sub-agent all come through `allow`, so one setting means the same thing everywhere.
 */
export const MODES = ['ask', 'auto', 'full'] as const;
export type Mode = (typeof MODES)[number];

export type Action = {
  sessionId: string;
  /** Who wants to do it: "Vantage", or the name of an agent. */
  source: string;
  title: string;
  /** Exactly what would run, for the person deciding. */
  detail: string;
  /** What "don't ask again in this chat" would cover. */
  scope: string;
  signal: AbortSignal;
  /** Set when the same question must survive a restart. */
  id?: string;
};

export type Approval = {
  id: string; sessionId: string; source: string; kind: 'permission' | 'question' | 'secret';
  title: string; detail: string; options: string[]; reason: string; createdAt: number;
};
export type Verdict = { allowed: true } | { allowed: false; reason: string };
/** The user's own words for "Approve for me": what may go ahead without asking, and what never may. */
export type Rules = { allow: string[]; ask: string[] };
const MAX_RULES = 20;
const MAX_RULE = 300;
/** Looks at one action in "Approve for me". Anything but a clear yes goes to the user. */
export type Reviewer = (action: Action) => Promise<{ allow: boolean; reason: string }>;

export const ALLOW = 'Allow';
export const ALWAYS = 'Always in this chat';
export const DENY = 'Deny';
export const SAVED = 'Saved';
export const NOT_NOW = 'Not now';

const MIGRATIONS = [`
  CREATE TABLE approvals (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('permission', 'question')),
    title TEXT NOT NULL,
    detail TEXT NOT NULL,
    options TEXT NOT NULL,
    reason TEXT NOT NULL,
    scope TEXT NOT NULL,
    answer TEXT,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX approvals_by_session ON approvals(session_id);
  CREATE TABLE allowed (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    scope TEXT NOT NULL,
    PRIMARY KEY (session_id, scope)
  ) STRICT;
`, `
  CREATE TABLE approvals_next (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('permission', 'question', 'secret')),
    title TEXT NOT NULL,
    detail TEXT NOT NULL,
    options TEXT NOT NULL,
    reason TEXT NOT NULL,
    scope TEXT NOT NULL,
    answer TEXT,
    created_at INTEGER NOT NULL
  ) STRICT;
  INSERT INTO approvals_next SELECT * FROM approvals;
  DROP TABLE approvals;
  ALTER TABLE approvals_next RENAME TO approvals;
  CREATE INDEX approvals_by_session ON approvals(session_id);
`];

type Row = { id: string; sessionId: string; source: string; kind: Approval['kind']; title: string; detail: string; options: string; reason: string; scope: string; answer: string | null; createdAt: number };
const COLUMNS = 'id, session_id AS sessionId, source, kind, title, detail, options, reason, scope, answer, created_at AS createdAt';
/** Questions from an agent's process end with that process, so these are not kept across a restart. */
const PASSING = 'passing:';

export class Permissions {
  readonly events = new EventEmitter<{ changed: []; asked: [Approval] }>().setMaxListeners(0);
  reviewer: Reviewer | undefined;
  #store: Store;
  #waiting = new Map<string, (answer: string) => void>();

  constructor(store: Store) {
    this.#store = store;
    store.migrate('permissions', MIGRATIONS);
    store.db.prepare('DELETE FROM approvals WHERE id LIKE ?').run(`${PASSING}%`);
  }

  rules(): Rules {
    return { allow: [], ask: [], ...JSON.parse(this.#store.setting('rules') ?? '{}') as Partial<Rules> };
  }

  saveRules(rules: unknown): Rules {
    const list = (value: unknown, name: string): string[] => {
      if (!Array.isArray(value) || value.some((rule) => typeof rule !== 'string')) throw new Error(`"${name}" is a list of rules.`);
      const kept = [...new Set(value.map((rule: string) => rule.trim()).filter(Boolean))];
      if (kept.length > MAX_RULES) throw new Error(`Up to ${MAX_RULES} rules of each kind.`);
      if (kept.some((rule) => rule.length > MAX_RULE)) throw new Error(`Keep each rule under ${MAX_RULE} characters.`);
      return kept;
    };
    const { allow, ask } = (rules ?? {}) as Partial<Rules>;
    const saved = { allow: list(allow, 'allow'), ask: list(ask, 'ask') };
    this.#store.setSetting('rules', JSON.stringify(saved));
    return saved;
  }

  /** The chat's own mode, else its bot's, else the one set for everything. */
  mode(sessionId: string): Mode {
    const session = this.#store.session(sessionId);
    const chosen = session?.mode ?? (session && this.#store.bot(session.botId)?.mode) ?? this.#store.setting('mode');
    return MODES.find((mode) => mode === chosen) ?? 'full';
  }

  /** Switching a chat to full access also answers what it is waiting for, because that is what was just granted. */
  setMode(sessionId: string, mode: Mode): void {
    this.#store.updateSession(sessionId, { mode });
    if (mode !== 'full') return;
    for (const approval of this.waiting(sessionId)) if (approval.kind === 'permission') this.answer(approval.id, ALLOW);
  }

  async allow(action: Action): Promise<Verdict> {
    const mode = this.mode(action.sessionId);
    const remembered = this.#store.db.prepare('SELECT 1 FROM allowed WHERE session_id = ? AND scope = ?').get(action.sessionId, action.scope);
    if (mode === 'full' || remembered) return { allowed: true };
    let reason = '';
    if (mode === 'auto' && !(action.id && this.#row(action.id))) {
      try {
        if (!this.reviewer) throw new Error('No reviewer.');
        const verdict = await this.reviewer(action);
        log('info', 'permission.reviewed', { session: action.sessionId, scope: action.scope, allowed: verdict.allow });
        if (verdict.allow) return { allowed: true };
        reason = verdict.reason;
      } catch (error) {
        action.signal.throwIfAborted();
        log('warn', 'permission.review_failed', { session: action.sessionId, error: errorText(error) });
        reason = 'The automatic check did not work, so this one is yours to decide.';
      }
      // The user may have switched to full access while the review ran.
      if (this.mode(action.sessionId) === 'full') return { allowed: true };
    }
    const answer = await this.#ask({ ...action, kind: 'permission', options: [ALLOW, ALWAYS, DENY], reason });
    if (answer === ALWAYS) this.#store.db.prepare('INSERT OR IGNORE INTO allowed VALUES (?, ?)').run(action.sessionId, action.scope);
    return answer === DENY
      ? { allowed: false, reason: 'The user said no to this. Do not try it another way. Ask what they want, or carry on without it.' }
      : { allowed: true };
  }

  /**
   * Asks the user for a secret, named in `title`. The value never passes through here: the user's answer is saved
   * straight into the vault, and this only learns whether it was.
   */
  async secret(request: Omit<Action, 'scope' | 'detail'> & { why: string }): Promise<boolean> {
    const { why, ...action } = request;
    return (await this.#ask({ ...action, detail: why, scope: '', kind: 'secret', options: [SAVED, NOT_NOW], reason: '' })) === SAVED;
  }

  /** Puts a question to the user and waits as long as it takes. Works the same in every mode. */
  async question(question: Omit<Action, 'scope'> & { options: string[] }): Promise<string> {
    return this.#ask({ ...question, scope: '', kind: 'question', reason: '' });
  }

  waiting(sessionId?: string): Approval[] {
    const rows = this.#store.db.prepare(`SELECT ${COLUMNS} FROM approvals WHERE answer IS NULL ORDER BY created_at`).all() as Row[];
    return rows.filter((row) => !sessionId || row.sessionId === sessionId)
      .map(({ answer: _, scope: __, options, ...row }) => ({ ...row, options: JSON.parse(options) }));
  }

  answer(id: string, answer: string): void {
    const row = this.#row(id);
    if (!row || row.answer !== null) throw new Error('This has already been answered.');
    if (row.kind !== 'question' && !(JSON.parse(row.options) as string[]).includes(answer)) throw new Error('That is not one of the choices.');
    this.#store.db.prepare('UPDATE approvals SET answer = ? WHERE id = ?').run(answer, id);
    this.#waiting.get(id)?.(answer);
    this.events.emit('changed');
  }

  /** After a restart: true if this call never got past its question, so running it again cannot repeat anything. */
  isPending(id: string): boolean {
    const row = this.#row(id);
    return !!row && (row.answer === null || row.kind !== 'permission');
  }

  #row(id: string): Row | undefined {
    return this.#store.db.prepare(`SELECT ${COLUMNS} FROM approvals WHERE id = ?`).get(id) as Row | undefined;
  }

  async #ask(request: Action & Pick<Approval, 'kind' | 'options' | 'reason'>): Promise<string> {
    const { signal, sessionId } = request;
    signal.throwIfAborted();
    const id = request.id ?? `${PASSING}${randomUUID()}`;
    const known = this.#row(id);
    if (known?.answer != null) return known.answer;
    if (!known) {
      this.#store.db.prepare('INSERT INTO approvals (id, session_id, source, kind, title, detail, options, reason, scope, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, sessionId, request.source, request.kind, request.title, request.detail, JSON.stringify(request.options), request.reason, request.scope, Date.now());
      const { source, kind, title, detail, options, reason } = request;
      this.events.emit('asked', { id, sessionId, source, kind, title, detail, options, reason, createdAt: Date.now() });
    }
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    const abort = () => reject(signal.reason);
    this.#waiting.set(id, resolve);
    signal.addEventListener('abort', abort, { once: true });
    this.events.emit('changed');
    try {
      return await promise;
    } finally {
      this.#waiting.delete(id);
      signal.removeEventListener('abort', abort);
      if (id.startsWith(PASSING)) this.#store.db.prepare('DELETE FROM approvals WHERE id = ?').run(id);
      this.events.emit('changed');
    }
  }

  /** Drops questions nobody is waiting on any more, such as after Stop. A shutdown leaves them for the next boot. */
  forget(sessionId: string): void {
    for (const { id } of this.waiting(sessionId)) {
      if (!this.#waiting.has(id)) this.#store.db.prepare('DELETE FROM approvals WHERE id = ?').run(id);
    }
    this.events.emit('changed');
  }
}
