import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { Mode } from './permissions.ts';
import type { Persona } from './persona.ts';
import type { Vault } from './vault.ts';
import type { Effort, ImageBlock, Message, Picture, Protocol, Session, StoredMessage, ToolSpec, Usage } from './types.ts';

/** Append-only: to change the schema, add an entry. `PRAGMA user_version` records how many have run. */
export const MIGRATIONS = [
  `
  CREATE TABLE connections (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    protocol TEXT NOT NULL CHECK (protocol IN ('anthropic', 'responses', 'chat')),
    base_url TEXT NOT NULL,
    auth TEXT NOT NULL CHECK (auth IN ('key', 'chatgpt')),
    secret BLOB NOT NULL,
    context_limit INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    model TEXT NOT NULL,
    running INTEGER NOT NULL DEFAULT 0,
    resumes INTEGER NOT NULL DEFAULT 0,
    prefix TEXT,
    context_from INTEGER NOT NULL DEFAULT 0,
    context_tokens INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    at INTEGER NOT NULL,
    body TEXT NOT NULL
  ) STRICT;
  CREATE INDEX messages_by_session ON messages(session_id, id);

  CREATE TABLE inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    text TEXT NOT NULL
  ) STRICT;

  CREATE TABLE usage (
    session_id TEXT NOT NULL,
    model TEXT NOT NULL,
    at INTEGER NOT NULL,
    input INTEGER NOT NULL,
    output INTEGER NOT NULL,
    cached INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX usage_by_time ON usage(at);

  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  CREATE TABLE secrets (key TEXT PRIMARY KEY, value BLOB NOT NULL) STRICT;
  CREATE TABLE logins (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT;
  `,
  `
  ALTER TABLE sessions ADD COLUMN auto INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN mode TEXT;
  ALTER TABLE sessions ADD COLUMN agent_session TEXT;
  ALTER TABLE inbox ADD COLUMN label TEXT;
  `,
  `ALTER TABLE inbox ADD COLUMN image TEXT;`,
  // The one bot there was until now, made from the settings that described it.
  `
  CREATE TABLE bots (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    persona TEXT NOT NULL,
    instructions TEXT NOT NULL,
    mode TEXT,
    model TEXT,
    tools TEXT,
    created_at INTEGER NOT NULL
  ) STRICT;
  INSERT INTO bots (id, name, persona, instructions, model, created_at)
    SELECT lower(hex(randomblob(16))), iif(persona = 'amadeus', 'Amadeus', 'Vantage'), iif(persona = 'amadeus', 'amadeus', 'blank'), coalesce(instructions, ''),
      iif(auto = 'off' AND (connection LIKE 'agent:%' OR connection IN (SELECT id FROM connections)), json_object('connectionId', connection, 'model', coalesce(model, '')), NULL),
      unixepoch() * 1000
    FROM (SELECT
      (SELECT value FROM settings WHERE key = 'persona') AS persona,
      (SELECT value FROM settings WHERE key = 'instructions') AS instructions,
      (SELECT value FROM settings WHERE key = 'auto_model') AS auto,
      (SELECT value FROM settings WHERE key = 'last_connection') AS connection,
      (SELECT value FROM settings WHERE key = 'last_model') AS model);
  ALTER TABLE sessions ADD COLUMN bot_id TEXT REFERENCES bots(id);
  UPDATE sessions SET bot_id = (SELECT id FROM bots);
  `,
  `ALTER TABLE sessions ADD COLUMN effort TEXT;`,
];

/** The pictures in a message's tool results, counted from its first. Apart from the messages, so that reading a long chat stays quick. */
const PICTURES = [`
  CREATE TABLE pictures (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    n INTEGER NOT NULL,
    media_type TEXT NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (message_id, n)
  ) STRICT;
`];

/** The message with each picture in its tool results changed. */
function withPictures(message: Message, change: (picture: Picture, n: number) => Picture): Message {
  if (message.role !== 'user') return message;
  let n = 0;
  return { ...message, content: message.content.map((block) => (block.type === 'tool_result' && block.images ? { ...block, images: block.images.map((picture) => change(picture, n++)) } : block)) };
}

export type Connection = {
  id: string;
  label: string;
  protocol: Protocol;
  baseUrl: string;
  auth: 'key' | 'chatgpt';
  contextLimit: number;
};

/** What a session's requests start with. Frozen per context window: see ARCHITECTURE.md, "Append-only history". */
export type Prefix = { system: string; tools: ToolSpec[] };

export type Bot = {
  id: string;
  name: string;
  persona: Persona;
  instructions: string;
  /** Null follows the setting for every chat. */
  mode: Mode | null;
  /** What its new chats start on. Null lets Vantage pick. */
  model: { connectionId: string; model: string } | null;
  /** The plugins and add-ons it may use. Null is all of them, including ones added later. */
  tools: string[] | null;
  createdAt: number;
};
type BotRow = Omit<Bot, 'model' | 'tools'> & { model: string | null; tools: string | null };
const toBot = (row: BotRow): Bot => ({ ...row, model: row.model ? JSON.parse(row.model) : null, tools: row.tools ? JSON.parse(row.tools) : null });
const BOT_COLUMNS = 'id, name, persona, instructions, mode, model, tools, created_at AS createdAt';

/** The conversation an agent keeps on its side, and the last of our messages it knows about. */
export type AgentSession = { agent: string; id: string; seen: number };

type SessionRow = {
  id: string; title: string; connection_id: string; model: string; auto: number; mode: string | null; effort: Effort | null; bot_id: string; running: number; updated_at: number;
};

const toSession = (row: SessionRow): Session => ({
  id: row.id,
  title: row.title,
  connectionId: row.connection_id,
  model: row.model,
  auto: row.auto === 1,
  mode: row.mode,
  effort: row.effort,
  botId: row.bot_id,
  running: row.running === 1,
  updatedAt: row.updated_at,
});

const CONNECTION_COLUMNS = 'id, label, protocol, base_url AS baseUrl, auth, context_limit AS contextLimit';
// A chat that an older version made after a rollback has no bot, and belongs to the first.
const SESSION_COLUMNS = `id, title, connection_id, model, auto, mode, effort, coalesce(bot_id, (SELECT id FROM bots ORDER BY created_at, rowid LIMIT 1)) AS bot_id, running, updated_at`;

export class Store {
  readonly db: DatabaseSync;
  #vault: Vault;

  constructor(path: string, vault: Vault) {
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.#vault = vault;
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
    this.migrate('main', MIGRATIONS);
    this.migrate('pictures', PICTURES);
  }

  /**
   * Runs a component's migrations once each. Plugins use this to own their tables. A migration may only add things:
   * when an upgrade fails, the previous version has to run on the database the new one left behind.
   */
  migrate(component: string, migrations: string[]): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS migrations (component TEXT PRIMARY KEY, applied INTEGER NOT NULL) STRICT');
    const row = this.db.prepare('SELECT applied FROM migrations WHERE component = ?').get(component);
    const applied = Number(row?.applied ?? 0);
    migrations.slice(applied).forEach((sql, index) => {
      this.transaction(() => {
        this.db.exec(sql);
        this.db.prepare('INSERT OR REPLACE INTO migrations VALUES (?, ?)').run(component, applied + index + 1);
      });
    });
  }

  transaction<T>(work: () => T): T {
    if (this.db.isTransaction) return work();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // Connections are immutable: a new key is a new connection, so stored reasoning never reaches another account.

  connections(): Connection[] {
    return this.db.prepare(`SELECT ${CONNECTION_COLUMNS} FROM connections ORDER BY created_at`).all() as Connection[];
  }

  connection(id: string): Connection | undefined {
    return this.db.prepare(`SELECT ${CONNECTION_COLUMNS} FROM connections WHERE id = ?`).get(id) as Connection | undefined;
  }

  addConnection(connection: Omit<Connection, 'id'>, secret: string): Connection {
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO connections VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, connection.label, connection.protocol, connection.baseUrl, connection.auth,
        this.#vault.seal(`connection:${id}`, secret), connection.contextLimit, Date.now());
    return { id, ...connection };
  }

  /** Bots that started their chats on it go back to letting Vantage pick. */
  deleteConnection(id: string): void {
    this.transaction(() => {
      this.db.prepare("UPDATE bots SET model = NULL WHERE model ->> '$.connectionId' = ?").run(id);
      this.db.prepare('DELETE FROM connections WHERE id = ?').run(id);
    });
  }

  connectionSecret(id: string): string {
    const row = this.db.prepare('SELECT secret FROM connections WHERE id = ?').get(id) as { secret: Uint8Array } | undefined;
    if (!row) throw new Error('This model connection no longer exists. Pick another one for this chat.');
    return this.#vault.open(`connection:${id}`, row.secret);
  }

  setConnectionSecret(id: string, secret: string): void {
    this.db.prepare('UPDATE connections SET secret = ? WHERE id = ?').run(this.#vault.seal(`connection:${id}`, secret), id);
  }

  // Bots. The oldest is the first: new chats, Telegram and chats without a bot of their own go to it.

  bots(): Bot[] {
    return (this.db.prepare(`SELECT ${BOT_COLUMNS} FROM bots ORDER BY created_at, rowid`).all() as BotRow[]).map(toBot);
  }

  bot(id: string): Bot | undefined {
    const row = this.db.prepare(`SELECT ${BOT_COLUMNS} FROM bots WHERE id = ?`).get(id) as BotRow | undefined;
    return row && toBot(row);
  }

  /** The bot a chat belongs to, or the first if the chat is gone. */
  botOf(sessionId: string): Bot {
    const id = this.session(sessionId)?.botId;
    return (id && this.bot(id)) || this.bots()[0]!;
  }

  addBot(bot: Omit<Bot, 'id' | 'createdAt'>): Bot {
    const id = randomUUID();
    this.db.prepare('INSERT INTO bots (id, name, persona, instructions, created_at) VALUES (?, ?, ?, ?, ?)').run(id, bot.name, bot.persona, bot.instructions, Date.now());
    return this.updateBot(id, bot);
  }

  updateBot(id: string, change: Partial<Omit<Bot, 'id' | 'createdAt'>>): Bot {
    const bot = { ...this.bot(id)!, ...change };
    this.db.prepare('UPDATE bots SET name = ?, persona = ?, instructions = ?, mode = ?, model = ?, tools = ? WHERE id = ?')
      .run(bot.name, bot.persona, bot.instructions, bot.mode ?? null, bot.model ? JSON.stringify(bot.model) : null, bot.tools ? JSON.stringify(bot.tools) : null, id);
    return bot;
  }

  /** Its chats go on with the first bot that is left, so nothing the user wrote is lost. There is always one bot. */
  deleteBot(id: string): void {
    this.transaction(() => {
      const heir = this.bots().find((bot) => bot.id !== id);
      if (!heir) throw new Error('There has to be at least one bot. Add another before you delete this one.');
      this.db.prepare('UPDATE sessions SET bot_id = ? WHERE bot_id = ?').run(heir.id, id);
      this.db.prepare('DELETE FROM bots WHERE id = ?').run(id);
    });
  }

  // Sessions

  /** The last thing said in a chat, by either side, as one line. */
  lastWords(sessionId: string): string {
    const rows = this.db.prepare('SELECT body FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT 12').all(sessionId) as { body: string }[];
    for (const { body } of rows) {
      const message = JSON.parse(body) as Message;
      const said = message.role === 'notice' ? undefined : message.content.findLast((block) => block.type === 'text' && block.text.trim());
      if (said?.type === 'text') return said.text.replace(/[*`#|>]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
    }
    return '';
  }

  sessions(): Session[] {
    return (this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions ORDER BY updated_at DESC`).all() as SessionRow[]).map(toSession);
  }

  session(id: string): Session | undefined {
    const row = this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = ?`).get(id) as SessionRow | undefined;
    return row && toSession(row);
  }

  createSession(connectionId: string, model: string, { title = 'New chat', auto = false, mode, effort, botId }: { title?: string; auto?: boolean; mode?: string; effort?: Effort; botId?: string } = {}): Session {
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO sessions (id, title, connection_id, model, auto, mode, effort, bot_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, title, connectionId, model, Number(auto), mode ?? null, effort ?? null, botId ?? this.bots()[0]!.id, Date.now());
    return this.session(id)!;
  }

  /** A chat with a bot, the first if none is named, on the bot's model or on one Vantage picks. */
  startChat({ botId, ...options }: { botId?: string; title?: string; mode?: string; effort?: Effort } = {}): Session {
    const bot = (botId && this.bot(botId)) || this.bots()[0]!;
    return this.createSession(bot.model?.connectionId ?? '', bot.model?.model ?? '', { ...options, auto: !bot.model, botId: bot.id });
  }

  updateSession(id: string, change: { title?: string; connectionId?: string; model?: string; auto?: boolean; mode?: string; effort?: Effort }): void {
    this.db
      .prepare(`UPDATE sessions SET title = coalesce(?, title), connection_id = coalesce(?, connection_id), model = coalesce(?, model),
        auto = coalesce(?, auto), mode = coalesce(?, mode), effort = coalesce(?, effort) WHERE id = ?`)
      .run(change.title ?? null, change.connectionId ?? null, change.model ?? null, change.auto === undefined ? null : Number(change.auto), change.mode ?? null, change.effort ?? null, id);
  }

  deleteSession(id: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  setRunning(id: string, running: boolean): void {
    this.db.prepare('UPDATE sessions SET running = ?, resumes = CASE WHEN ? THEN resumes ELSE 0 END WHERE id = ?')
      .run(Number(running), Number(running), id);
  }

  /** Counts boot-time resumes since the run last finished, so a run that kills the process cannot loop forever. */
  countResume(id: string): number {
    return Number(this.db.prepare('UPDATE sessions SET resumes = resumes + 1 WHERE id = ? RETURNING resumes').get(id)?.resumes);
  }

  /** The run got somewhere, so earlier restarts no longer count against it. */
  clearResumes(id: string): void {
    this.db.prepare('UPDATE sessions SET resumes = 0 WHERE id = ?').run(id);
  }

  agentSession(id: string): AgentSession | undefined {
    const row = this.db.prepare('SELECT agent_session FROM sessions WHERE id = ?').get(id) as { agent_session: string | null } | undefined;
    return row?.agent_session ? JSON.parse(row.agent_session) : undefined;
  }

  setAgentSession(id: string, value: AgentSession | null): void {
    this.db.prepare('UPDATE sessions SET agent_session = ? WHERE id = ?').run(value && JSON.stringify(value), id);
  }

  prefix(id: string): Prefix | undefined {
    const row = this.db.prepare('SELECT prefix FROM sessions WHERE id = ?').get(id) as { prefix: string | null } | undefined;
    return row?.prefix ? JSON.parse(row.prefix) : undefined;
  }

  setPrefix(id: string, prefix: Prefix): void {
    this.db.prepare('UPDATE sessions SET prefix = ? WHERE id = ?').run(JSON.stringify(prefix), id);
  }

  contextTokens(id: string): number {
    return Number(this.db.prepare('SELECT context_tokens FROM sessions WHERE id = ?').get(id)?.context_tokens ?? 0);
  }

  // Messages

  /** Returns the message as it is kept, with its pictures' bytes set aside. */
  append(sessionId: string, given: Message): StoredMessage {
    const at = Date.now();
    const pictures: Picture[] = [];
    const message = withPictures(given, (picture) => { pictures.push(picture); return { ...picture, data: '' }; });
    return this.transaction(() => {
      const { lastInsertRowid } = this.db
        .prepare('INSERT INTO messages (session_id, at, body) VALUES (?, ?, ?)')
        .run(sessionId, at, JSON.stringify(message));
      pictures.forEach(({ mediaType, data }, n) => this.db.prepare('INSERT INTO pictures VALUES (?, ?, ?, ?)').run(lastInsertRowid, n, mediaType, Buffer.from(data, 'base64')));
      this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(at, sessionId);
      return { id: Number(lastInsertRowid), at, message };
    });
  }

  messages(sessionId: string, afterId = 0): StoredMessage[] {
    const rows = this.db
      .prepare('SELECT id, at, body FROM messages WHERE session_id = ? AND id > ? ORDER BY id')
      .all(sessionId, afterId) as { id: number; at: number; body: string }[];
    return rows.map((row) => ({ id: row.id, at: row.at, message: JSON.parse(row.body) }));
  }

  /** Everything the model should still see: messages since the last compaction. */
  contextMessages(sessionId: string): StoredMessage[] {
    const row = this.db.prepare('SELECT context_from FROM sessions WHERE id = ?').get(sessionId);
    return this.messages(sessionId, Number(row?.context_from ?? 0));
  }

  /** One picture out of a message's tool results. */
  picture(messageId: number, n: number): { mediaType: string; bytes: Uint8Array } | undefined {
    return this.db.prepare('SELECT media_type AS mediaType, data AS bytes FROM pictures WHERE message_id = ? AND n = ?').get(messageId, n) as { mediaType: string; bytes: Uint8Array } | undefined;
  }

  /** The message with its pictures' bytes, as a model needs it. */
  withPictures({ id, message }: StoredMessage): Message {
    return withPictures(message, (picture, n) => ({ ...picture, data: Buffer.from(this.picture(id, n)?.bytes ?? []).toString('base64') }));
  }

  /** Starts a new context window holding only `message`. Older messages stay in the transcript. */
  restartContext(sessionId: string, message: Message): StoredMessage {
    return this.transaction(() => {
      const stored = this.append(sessionId, message);
      this.db
        .prepare('UPDATE sessions SET context_from = ?, context_tokens = 0, prefix = NULL WHERE id = ?')
        .run(stored.id - 1, sessionId);
      return stored;
    });
  }

  // The inbox holds user input until the run reaches a point where it can legally join the history.

  /** `label` marks input that came from Vantage itself, such as a scheduled task, and not from the user's keyboard. */
  enqueue(sessionId: string, text: string, label?: string, image?: ImageBlock): void {
    this.db.prepare('INSERT INTO inbox (session_id, text, label, image) VALUES (?, ?, ?, ?)').run(sessionId, text, label ?? null, image ? JSON.stringify(image) : null);
  }

  /** A picture's `text` says what it is, for an agent that can only be handed words in the middle of its turn. */
  inbox(sessionId: string): { id: number; text: string; label: string | null; image?: ImageBlock }[] {
    const rows = this.db.prepare('SELECT id, text, label, image FROM inbox WHERE session_id = ? ORDER BY id').all(sessionId) as { id: number; text: string; label: string | null; image: string | null }[];
    return rows.map(({ image, ...row }) => (image ? { ...row, image: JSON.parse(image) as ImageBlock } : row));
  }

  dequeue(id: number): void {
    this.db.prepare('DELETE FROM inbox WHERE id = ?').run(id);
  }

  sessionsWithWork(): { id: string; running: boolean }[] {
    return (this.db
      .prepare('SELECT id, running FROM sessions WHERE running = 1 OR id IN (SELECT session_id FROM inbox)')
      .all() as { id: string; running: number }[]).map((row) => ({ id: row.id, running: row.running === 1 }));
  }

  recordUsage(sessionId: string, model: string, usage: Usage): void {
    this.db.prepare('INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?)')
      .run(sessionId, model, Date.now(), usage.input, usage.output, usage.cached);
  }

  setContextTokens(sessionId: string, usage: Usage): void {
    this.db.prepare('UPDATE sessions SET context_tokens = ? WHERE id = ?').run(usage.input + usage.output, sessionId);
  }

  tokensSince(at: number): number {
    return Number(this.db.prepare('SELECT coalesce(sum(input + output - cached), 0) AS total FROM usage WHERE at >= ?').get(at)!.total);
  }

  usageSince(at: number): { model: string; input: number; output: number; cached: number }[] {
    return this.db
      .prepare('SELECT model, sum(input) AS input, sum(output) AS output, sum(cached) AS cached FROM usage WHERE at >= ? GROUP BY model ORDER BY 2 DESC')
      .all(at) as { model: string; input: number; output: number; cached: number }[];
  }

  // Settings and secrets

  setting(key: string): string | undefined {
    return this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value as string | undefined;
  }

  setSetting(key: string, value: string): void {
    this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?)').run(key, value);
  }

  /** A limit the user set, or undefined, which means there is none. */
  limit(name: 'steps' | 'tokens'): number | undefined {
    return Number(this.setting(`limit_${name}`)) || undefined;
  }

  secret(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM secrets WHERE key = ?').get(key) as { value: Uint8Array } | undefined;
    return row && this.#vault.open(`secret:${key}`, row.value);
  }

  setSecret(key: string, value: string): void {
    this.db.prepare('INSERT OR REPLACE INTO secrets VALUES (?, ?)').run(key, this.#vault.seal(`secret:${key}`, value));
  }

  deleteSecret(key: string): void {
    this.db.prepare('DELETE FROM secrets WHERE key = ?').run(key);
  }

  /** The names of the secrets that start with `prefix`, without the prefix. */
  secretNames(prefix: string): string[] {
    return (this.db.prepare("SELECT key FROM secrets WHERE substr(key, 1, ?) = ? ORDER BY key").all(prefix.length, prefix) as { key: string }[])
      .map(({ key }) => key.slice(prefix.length));
  }
}
