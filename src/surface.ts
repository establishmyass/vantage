import { setTimeout as sleep } from 'node:timers/promises';
import { MAX_PICTURE, MAX_UPLOAD, pictureType, readWorkspaceFile, saveUpload } from './files.ts';
import { errorText, log } from './log.ts';
import type { ChatChannel, Channels, Notifier } from './notify.ts';
import type { Approval } from './permissions.ts';
import type { Plugin, PluginContext } from './plugins.ts';
import type { ImageBlock } from './types.ts';
import { speakMessage, speechSetup, transcribe } from './voice.ts';

/**
 * What every chat app shares. Messages from the paired account go to one chat, which /new replaces, and the bot's
 * replies come back. Every question and approval arrives with buttons to answer it, and files go both ways. Each app
 * is an adapter that only carries messages.
 */

export type Button = { text: string; id?: string; url?: string };
/** A file someone sent. It is fetched only once it is known to come from the owner. */
export type Attachment = { name: string; type?: string; size?: number; fetch: () => Promise<Buffer> };
export type Incoming = { text: string; files?: Attachment[]; voice?: Attachment; replyTo?: string | number };

export type Adapter = {
  /** Markdown from the bot, split and shaped the way the app shows it. */
  send(text: string): Promise<unknown>;
  sendFile(name: string, data: Buffer): Promise<unknown>;
  /** A spoken reply as a voice message, in Ogg Opus. Apps without one get an MP3 file. */
  sendVoice?: (audio: Buffer) => Promise<unknown>;
  /** A message with buttons. Returns what the app knows it by, which replies to it carry. */
  card(text: string, buttons: Button[]): Promise<string | number>;
  /** Takes the buttons off a card. */
  clear(ref: string | number, text: string): Promise<unknown>;
  /** Shows that the bot is writing, again every `typingMs` while it works. */
  typing?: () => Promise<unknown>;
  typingMs?: number;
  /** Takes in messages until the plugin closes. */
  run(): Promise<void>;
};

export type Core<C extends ChatChannel> = {
  context: PluginContext;
  config(): Channels[C] | undefined;
  /** Aborts when the plugin closes. */
  closed: AbortSignal;
  /** Aborts when the plugin closes or after `ms`. */
  timeout(ms?: number): AbortSignal;
  pause(ms: number): Promise<void>;
  /** Shows in Settings whether the app is paired. */
  ready(): void;
  /** Makes the sender the owner, if nobody is yet and the code is the one Settings shows. */
  pair(code: string, owner: Partial<NonNullable<Channels[C]>>): Promise<void>;
  /** A message from the owner. */
  receive(message: Incoming): Promise<void>;
  /** The owner tapped a button. Returns the answer, or nothing when the question was already answered. */
  tap(id: string): string | undefined;
  /** A WebSocket of JSON, open until it closes, the plugin closes, or `current` turns false. Resolves with the close code. */
  listen(url: string, current: () => boolean, receive: (data: any, socket: WebSocket) => void): Promise<number>;
};

export const HELP = 'Write or speak here to talk to Vantage, and send pictures or files. /new starts a new chat, /stop stops the bot in this one. Questions and alerts come here too.';

/** Pieces short enough for one message, cut at a line where there is one. */
export function pieces(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest) {
    let cut = rest.length <= max ? rest.length : rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = Math.min(rest.length, max);
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  return out;
}

/** A header row, a row of dashes, and the rows below, each with a pipe. */
const TABLE = /^[^\n]*\|[^\n]*\n(?=[^\n]*\|)(?=[^\n]*-)[ |:-]+(?=\n|$)(?:\n[^\n]*\|[^\n]*)*/gm;

/** Markdown tables as aligned columns in a code block, for apps that show no tables. */
export function monospaceTables(markdown: string): string {
  return markdown.split(/(```[\s\S]*?```)/g).map((part, index) => (index % 2 ? part : part.replace(TABLE, (table) => {
    const rows = table.split('\n').filter((_, line) => line !== 1)
      .map((line) => line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim().replace(/\*\*|`/g, '')));
    // shortcut: widths count characters, so wide letters such as Chinese push their row out of line.
    const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]?.length ?? 0)));
    return `\`\`\`\n${rows.map((row) => widths.map((width, column) => (row[column] ?? '').padEnd(width)).join('  ').trimEnd()).join('\n')}\n\`\`\``;
  }))).join('');
}

export function surface<C extends ChatChannel>(notifier: Notifier, origin: string, channel: C, title: string, connect: (core: Core<C>) => Adapter): Plugin {
  return {
    name: channel,
    setup(context) {
      const { store, agent, permissions, dataDir, onClose, setNote } = context;
      const closed = new AbortController();
      let typing: NodeJS.Timeout | undefined;
      onClose(() => {
        closed.abort();
        clearInterval(typing);
        notifier.chats.delete(channel);
      });
      const config = () => notifier.channels()[channel];
      // After a voice message, the reply the bot ends on is spoken too. One send after another keeps them in order.
      let voiced: { reply?: number } | undefined;
      let outbox: Promise<unknown> = Promise.resolve();
      const later = (work: () => Promise<unknown>) => {
        outbox = outbox.then(work).catch((error) => log('warn', `${channel}.reply_failed`, { error: errorText(error) }));
      };
      const paired = () => !!config()?.chatId;

      /** The chat this app talks to, with the first bot, made when there is none. */
      const chat = (fresh = false): string => {
        const id = store.setting(`${channel}_session`);
        if (!fresh && id && store.session(id)) return id;
        const created = store.startChat({ title });
        store.setSetting(`${channel}_session`, created.id);
        agent.events.emit('sessions');
        return created.id;
      };

      const download = async (file: Attachment): Promise<{ path: string; size: number; image?: ImageBlock }> => {
        const data = await file.fetch();
        const path = await saveUpload(dataDir, file.name, data);
        const mediaType = pictureType(path);
        return { path, size: data.length, image: mediaType && data.length <= MAX_PICTURE ? { type: 'image', mediaType, path, data: data.toString('base64') } : undefined };
      };

      // Each button stands for one answer to one question. The numbers start again after a restart, as do the questions.
      const choices = new Map<string, { approval: string; option: string }>();
      const cards = new Map<string | number, { approval: Approval; text: string }>();
      let next = 0;
      const open = (id: string) => permissions.waiting().some((approval) => approval.id === id);

      const core: Core<C> = {
        context,
        config,
        closed: closed.signal,
        timeout: (ms = 30_000) => AbortSignal.any([closed.signal, AbortSignal.timeout(ms)]),
        pause: (ms) => sleep(ms, undefined, { signal: closed.signal }).catch(() => {}),
        ready() {
          const setup = config();
          setNote(!setup ? 'Off' : setup.chatId ? `Paired with @${setup.bot}` : `Waiting for the pairing code at @${setup.bot}`);
        },
        async pair(code, owner) {
          // Anyone can find the bot. Only the account that sends the code from Settings gets to use it.
          const setup = config();
          if (!setup || setup.chatId || !setup.pairing || code.trim() !== setup.pairing) return;
          notifier.save(channel, { ...setup, ...owner, pairing: undefined });
          core.ready();
          await adapter.send(`Paired. ${HELP}`);
        },
        async receive({ text, files = [], voice, replyTo }) {
          if (text === '/new') {
            // The old chat may still be running, and its end no longer reaches this app.
            clearInterval(typing);
            voiced = undefined;
            chat(true);
            return void await adapter.send('A new chat starts here.');
          }
          if (text === '/stop') {
            agent.stop(chat());
            return void await adapter.send('Stopped.');
          }
          if (text === '/start' || text === '/help') return void await adapter.send(HELP);
          // A recording on its own is a voice message. Telegram marks them, the other apps send an audio file.
          const spoken = voice ?? (!text && files.length === 1 && files[0]!.type?.startsWith('audio/') ? files[0] : undefined);
          if (spoken) {
            try {
              text = await transcribe(store, await spoken.fetch(), spoken.type ?? 'audio/ogg');
            } catch (error) {
              return void await adapter.send(errorText(error));
            }
            if (!text) return void await adapter.send('I could not make out any words.');
            files = files.filter((file) => file !== spoken);
          }
          const card = replyTo === undefined ? undefined : cards.get(replyTo);
          if (card?.approval.kind === 'question' && open(card.approval.id)) return permissions.answer(card.approval.id, text);
          if (files.some((file) => (file.size ?? 0) > MAX_UPLOAD)) return void await adapter.send(`Files up to ${MAX_UPLOAD / 1e6} MB come through here.`);
          const saved = [];
          for (const file of files) saved.push(await download(file));
          voiced = spoken && speechSetup(store) ? {} : undefined;
          if (text || saved.length) agent.send(chat(), text, saved);
        },
        tap(id) {
          const choice = choices.get(id);
          if (!choice || !open(choice.approval)) return undefined;
          permissions.answer(choice.approval, choice.option);
          return choice.option;
        },
        listen: (url, current, receive) => new Promise((resolve) => {
          const socket = new WebSocket(url);
          const stop = () => socket.close();
          const watch = setInterval(() => current() || stop(), 2000);
          closed.signal.addEventListener('abort', stop);
          socket.onmessage = (event) => {
            try {
              receive(JSON.parse(String(event.data)), socket);
            } catch (error) {
              log('warn', `${channel}.event_failed`, { error: errorText(error) });
            }
          };
          socket.onclose = (event) => {
            clearInterval(watch);
            closed.signal.removeEventListener('abort', stop);
            resolve(event.code);
          };
        }),
      };
      const adapter = connect(core);
      notifier.chats.set(channel, adapter.send);

      // Replies go back as they come. Files the bot links to go as files, since a link needs a signed-in browser.
      agent.events.on('session', (sessionId, event) => {
        if (!paired() || sessionId !== store.setting(`${channel}_session`)) return;
        if (event.type === 'running' && adapter.typing) {
          clearInterval(typing);
          const show = () => void adapter.typing!().catch(() => {});
          if (event.running) typing = setInterval(show, adapter.typingMs ?? 5000);
          if (event.running) show();
        }
        const spoken = event.type === 'running' && !event.running && voiced?.reply;
        if (spoken) {
          voiced = undefined;
          later(() => speak(spoken).catch((error) => adapter.send(`No spoken reply this time. ${errorText(error)}`)));
        }
        if (event.type !== 'message' || event.message.message.role !== 'assistant') return;
        const text = event.message.message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n\n').trim();
        if (text) later(() => reply(text));
        if (text && voiced) voiced.reply = event.message.id;
      });
      const speak = async (messageId: number) => {
        if (adapter.sendVoice) await adapter.sendVoice(await speakMessage(store, messageId, 'opus'));
        else await adapter.sendFile('reply.mp3', await speakMessage(store, messageId, 'mp3'));
      };
      const reply = async (text: string) => {
        await adapter.send(text);
        for (const [, path] of text.matchAll(/\]\(\/api\/files\/([^)\s]+)\)/g)) {
          const name = decodeURIComponent(path!);
          await adapter.sendFile(name.split('/').at(-1)!, await readWorkspaceFile(dataDir, name))
            .catch((error) => log('warn', `${channel}.file_failed`, { error: errorText(error) }));
        }
      };

      permissions.events.on('asked', (approval) => {
        if (!paired()) return;
        const verb = { question: 'asks', permission: 'wants to use', secret: 'asks for a secret' }[approval.kind];
        const buttons: Button[] = approval.kind === 'secret' ? [] : approval.options.slice(0, 8).map((option) => {
          const id = `a:${next++}`;
          choices.set(id, { approval: approval.id, option });
          return { text: option, id };
        });
        if (origin) buttons.push({ text: 'Open in Vantage', url: `${origin}/#/c/${approval.sessionId}` });
        const text = [`${approval.source} ${verb}: ${approval.title}`, approval.detail.slice(0, 3000), approval.detail.length > 3000 && `This is cut here. Read the other ${approval.detail.length - 3000} characters in Vantage before you answer.`, approval.reason,
          approval.kind === 'question' ? 'Tap an answer, or reply to this message with your own.' : '',
          approval.kind === 'secret' ? 'Enter it in Vantage, never here.' : ''].filter(Boolean).join('\n\n');
        void adapter.card(text, buttons)
          .then((ref) => cards.set(ref, { approval, text }), (error) => log('warn', `${channel}.card_failed`, { error: errorText(error) }));
      });
      // A card answered anywhere loses its buttons.
      permissions.events.on('changed', () => {
        const waiting = new Set(permissions.waiting().map((approval) => approval.id));
        for (const [ref, card] of cards) {
          if (waiting.has(card.approval.id)) continue;
          cards.delete(ref);
          void adapter.clear(ref, card.text).catch(() => {});
        }
      });

      void adapter.run();
    },
  };
}
