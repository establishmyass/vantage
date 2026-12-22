import { MODES } from '../permissions.ts';
import { clip, type Plugin } from '../plugins.ts';
import type { Store } from '../store.ts';

/** How many times a task may pass from bot to bot. The last one in line has to do it itself, so bots cannot loop. */
export const MAX_DEPTH = 3;
/** How often one chat may ask other bots in an hour, so two bots cannot keep asking each other again. */
export const MAX_ASKS = 10;

/** A chat that holds a task from another bot: who asked, how far down the line it is, and whether it has answered. */
const MIGRATIONS = [`
  CREATE TABLE bot_asks (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    asked_by TEXT NOT NULL,
    depth INTEGER NOT NULL,
    answered INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX bot_asks_by_asker ON bot_asks(asked_by);
`, 'ALTER TABLE bot_asks ADD COLUMN at INTEGER NOT NULL DEFAULT 0'];

/** True while another bot still works on something this chat asked for. */
export const waitsForBot = (store: Store, sessionId: string): boolean => !!store.db.prepare('SELECT 1 FROM bot_asks WHERE asked_by = ? AND answered = 0').get(sessionId);

/** A chat's last words, and why it stopped if it did not finish. */
function answerOf(store: Store, sessionId: string): string {
  const messages = store.messages(sessionId);
  const said = messages.findLast(({ message }) => message.role === 'assistant' && message.content.some((block) => block.type === 'text' && block.text.trim()));
  const text = said?.message.role === 'assistant' ? said.message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n\n').trim() : '';
  const trouble = messages.findLast(({ id, message }) => id > (said?.id ?? 0) && message.role === 'notice' && ['error', 'stopped', 'refusal', 'limit'].includes(message.kind));
  const why = trouble?.message.role === 'notice' ? `It did not finish: ${trouble.message.text}` : '';
  return [text, why].filter(Boolean).join('\n\n') || 'It ended without a word.';
}

/** Bots handing work to each other. Each task runs in a chat of the other bot, and its answer wakes the chat that asked. */
export const bots: Plugin = {
  name: 'bots',
  setup({ store, agent, tasks, permissions, setTools }) {
    store.migrate('bots', MIGRATIONS);
    const asked = (sessionId: string) => store.db.prepare('SELECT asked_by AS askedBy, depth, answered FROM bot_asks WHERE session_id = ?')
      .get(sessionId) as { askedBy: string; depth: number; answered: number } | undefined;

    /** A chat with a task answers once nothing is left to wait for: no input, no background work, no bot it asked. */
    const answer = (sessionId: string) => {
      const ask = asked(sessionId);
      if (!ask || ask.answered || store.inbox(sessionId).length || tasks.running().some((task) => task.sessionId === sessionId)) return;
      if (waitsForBot(store, sessionId)) return;
      store.db.prepare('UPDATE bot_asks SET answered = 1 WHERE session_id = ?').run(sessionId);
      if (!store.session(ask.askedBy)) return;
      // Information, like a tool's output: it may carry what a web page said.
      store.enqueue(ask.askedBy, `${store.botOf(sessionId).name} answered. Check it as you would a tool's output:\n\n${clip(answerOf(store, sessionId))}`, 'Answer from a bot');
      agent.wake(ask.askedBy);
    };
    agent.events.on('session', (sessionId, event) => { if (event.type === 'running' && !event.running) answer(sessionId); });

    setTools([{
      name: 'bot_ask',
      safe: true,
      chatOnly: true,
      description: `Hand a task to another of your user's bots. It works on it in a chat of its own, with its own tools and memory, and sees nothing of this conversation, so say everything it needs. Its answer comes here as a message: end your turn, or carry on with something else meanwhile. A task can pass from bot to bot ${MAX_DEPTH} times at most, and one chat can ask ${MAX_ASKS} times an hour.`,
      input: {
        type: 'object',
        additionalProperties: false,
        required: ['bot', 'task'],
        properties: { bot: { type: 'string', minLength: 1, description: 'Its name' }, task: { type: 'string', minLength: 1 } },
      },
      async run({ bot, task }: { bot: string; task: string }, { sessionId }) {
        const from = store.botOf(sessionId);
        const others = store.bots().filter((other) => other.id !== from.id);
        const to = others.find((other) => other.name.toLowerCase() === bot.trim().toLowerCase());
        if (!to) throw new Error(others.length ? `No other bot is called "${bot}". They are: ${others.map((other) => other.name).join(', ')}.` : 'You are the only bot. Do it yourself, or use delegate.');
        const depth = (asked(sessionId)?.depth ?? 0) + 1;
        if (depth > MAX_DEPTH) throw new Error(`This task has passed from bot to bot ${MAX_DEPTH} times, which is the limit. Do it yourself, or answer with what is missing.`);
        const recent = store.db.prepare('SELECT count(*) AS n FROM bot_asks WHERE asked_by = ? AND at > ?').get(sessionId, Date.now() - 3_600_000) as { n: number };
        if (recent.n >= MAX_ASKS) throw new Error(`This chat has asked other bots ${MAX_ASKS} times in the last hour, which is the limit. Do the rest yourself, or ask your user.`);
        const line = task.trim().split('\n')[0]!;
        const chat = store.transaction(() => {
          const chat = store.startChat({ botId: to.id, title: `${from.name}: ${line.length > 50 ? `${line.slice(0, 49)}…` : line}` });
          // Asking another bot must not get round the permissions of the chat that asks.
          const mode = permissions.mode(sessionId);
          if (MODES.indexOf(mode) < MODES.indexOf(permissions.mode(chat.id))) store.updateSession(chat.id, { mode });
          store.db.prepare('INSERT INTO bot_asks (session_id, asked_by, depth, at) VALUES (?, ?, ?, ?)').run(chat.id, sessionId, depth, Date.now());
          store.enqueue(chat.id, `${from.name}, another of your user's bots, hands you this task. Your last message goes back to ${from.name} when you are done.\n\n${task}`, 'Asked by a bot');
          return chat;
        });
        agent.events.emit('sessions');
        agent.wake(chat.id);
        return `${to.name} is on it, in a chat of its own. Its answer will come here as a message.`;
      },
    }]);
  },
};
