import { setTimeout as sleep } from 'node:timers/promises';
import { MAX_PICTURE, pictureType, readWorkspaceFile, saveUpload } from './files.ts';
import { errorText, log } from './log.ts';
import { telegramCall, type Notifier } from './notify.ts';
import type { Approval } from './permissions.ts';
import type { Plugin } from './plugins.ts';
import type { ImageBlock } from './types.ts';
import { speakMessage, speechSetup, SPOKEN, transcribe } from './voice.ts';

/**
 * Talk to the bot from Telegram. Messages from the paired account go to one chat, which /new replaces, and the bot's
 * replies come back. Every question and approval arrives with buttons to answer it, and files go both ways.
 */

type Message = {
  message_id: number; chat: { id: number; type: string }; text?: string; caption?: string;
  photo?: { file_id: string }[]; document?: { file_id: string; file_name?: string }; voice?: { file_id: string; mime_type?: string };
  reply_to_message?: { message_id: number };
};
type Update = { update_id: number; message?: Message; callback_query?: { id: string; data?: string; message?: Message } };

const POLL_SECONDS = 25;
const MAX_TEXT = 4000;
const HELP = 'Write or speak here to talk to Vantage, and send pictures or files. /new starts a new chat, /stop stops the bot in this one. Questions and alerts come here too.';

/** The Markdown the bot writes, as the little HTML Telegram shows. */
export function telegramHtml(markdown: string): string {
  const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return markdown.split(/(```[\s\S]*?```)/g).map((part) => {
    if (/^```[\s\S]*```$/.test(part)) return `<pre>${escape(part.slice(3, -3).replace(/^[\w+-]*\n/, ''))}</pre>`;
    return escape(part)
      .replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
      .replace(/^#{1,6} (.+)$/gm, '<b>$1</b>')
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s"]+)\)/g, '<a href="$2">$1</a>');
  }).join('');
}

/** Pieces short enough for one Telegram message, cut at a line where there is one. */
function pieces(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest) {
    let cut = rest.length <= MAX_TEXT ? rest.length : rest.lastIndexOf('\n', MAX_TEXT);
    if (cut < MAX_TEXT / 2) cut = Math.min(rest.length, MAX_TEXT);
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  return out;
}

export const telegram = (notifier: Notifier, origin: string): Plugin => ({
  name: 'telegram',
  setup({ store, agent, permissions, dataDir, onClose, setNote }) {
    const closed = new AbortController();
    const pause = (ms: number) => sleep(ms, undefined, { signal: closed.signal }).catch(() => {});
    let typing: NodeJS.Timeout | undefined;
    onClose(() => {
      closed.abort();
      clearInterval(typing);
    });
    const config = () => notifier.channels().telegram;
    const call = <T = unknown>(method: string, body: object, signal = AbortSignal.any([closed.signal, AbortSignal.timeout(30_000)])) =>
      telegramCall<T>(notifier.telegramApi, config()!.token, method, body, signal);
    const send = (text: string, extra: object = {}) =>
      call<Message>('sendMessage', { chat_id: config()!.chatId, text, link_preview_options: { is_disabled: true }, ...extra });

    /** The chat Telegram talks to, made when there is none. */
    const chat = (fresh = false): string => {
      const id = store.setting('telegram_session');
      if (!fresh && id && store.session(id)) return id;
      const created = store.createSession('', '', { auto: true, title: 'Telegram' });
      store.setSetting('telegram_session', created.id);
      agent.events.emit('sessions');
      return created.id;
    };

    // After a voice note, the reply the bot ends on comes as a voice note too. One send after another keeps them in order.
    let voiced: { reply?: number } | undefined;
    let outbox: Promise<unknown> = Promise.resolve();
    const later = (work: () => Promise<unknown>) => {
      outbox = outbox.then(work).catch((error) => log('warn', 'telegram.reply_failed', { error: errorText(error) }));
    };

    // Replies go back as they come. Files the bot links to go as files, since a link needs a signed-in browser.
    agent.events.on('session', (sessionId, event) => {
      if (!config()?.chatId || sessionId !== store.setting('telegram_session')) return;
      if (event.type === 'running') {
        clearInterval(typing);
        const show = () => void call('sendChatAction', { chat_id: config()?.chatId, action: 'typing' }).catch(() => {});
        if (event.running) typing = setInterval(show, 4500);
        if (event.running) show();
        const spoken = !event.running && voiced?.reply;
        if (spoken) {
          voiced = undefined;
          later(() => speak(spoken).catch((error) => send(`No voice note this time. ${errorText(error)}`)));
        }
      }
      if (event.type !== 'message' || event.message.message.role !== 'assistant') return;
      const text = event.message.message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n\n').trim();
      if (text) later(() => reply(text));
      if (text && voiced) voiced.reply = event.message.id;
    });
    const reply = async (text: string) => {
      for (const piece of pieces(text)) await send(telegramHtml(piece), { parse_mode: 'HTML' }).catch(() => send(piece));
      for (const [, path] of text.matchAll(/\]\(\/api\/files\/([^)\s]+)\)/g)) {
        const name = decodeURIComponent(path!);
        const form = new FormData();
        form.set('chat_id', String(config()!.chatId));
        form.set('document', new Blob([new Uint8Array(await readWorkspaceFile(dataDir, name))]), name.split('/').at(-1));
        const response = await fetch(`${notifier.telegramApi}/bot${config()!.token}/sendDocument`, { method: 'POST', body: form, signal: closed.signal });
        if (!response.ok) log('warn', 'telegram.file_failed', { status: response.status });
      }
    };

    const speak = async (messageId: number) => {
      const form = new FormData();
      form.set('chat_id', String(config()!.chatId));
      form.set('voice', new Blob([new Uint8Array(await speakMessage(store, messageId, 'opus'))], { type: SPOKEN.opus }), 'reply.ogg');
      const response = await fetch(`${notifier.telegramApi}/bot${config()!.token}/sendVoice`, { method: 'POST', body: form, signal: AbortSignal.any([closed.signal, AbortSignal.timeout(120_000)]) });
      if (!response.ok) log('warn', 'telegram.voice_failed', { status: response.status });
    };

    // Each button stands for one answer to one question. The numbers start again after a restart, as do the questions.
    const choices = new Map<string, { approval: string; option: string }>();
    const cards = new Map<number, Approval>();
    let next = 0;
    permissions.events.on('asked', (approval) => {
      if (!config()?.chatId) return;
      const verb = { question: 'asks', permission: 'wants to use', secret: 'asks for a secret' }[approval.kind];
      const link = origin && [{ text: 'Open in Vantage', url: `${origin}/#/c/${approval.sessionId}` }];
      const buttons = approval.kind === 'secret' ? [] : approval.options.slice(0, 8).map((option) => {
        const data = `a:${next++}`;
        choices.set(data, { approval: approval.id, option });
        return [{ text: option, callback_data: data }];
      });
      const text = [`${approval.source} ${verb}: ${approval.title}`, approval.detail.slice(0, 3000), approval.reason,
        approval.kind === 'question' ? 'Tap an answer, or reply to this message with your own.' : '',
        approval.kind === 'secret' ? 'Enter it in Vantage, never here.' : ''].filter(Boolean).join('\n\n');
      void send(text, { reply_markup: { inline_keyboard: link ? [...buttons, link] : buttons } })
        .then((message) => cards.set(message.message_id, approval), (error) => log('warn', 'telegram.card_failed', { error: errorText(error) }));
    });
    // A card answered anywhere loses its buttons.
    permissions.events.on('changed', () => {
      const waiting = new Set(permissions.waiting().map((approval) => approval.id));
      for (const [messageId, approval] of cards) {
        if (waiting.has(approval.id)) continue;
        cards.delete(messageId);
        void call('editMessageReplyMarkup', { chat_id: config()?.chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } }).catch(() => {});
      }
    });

    const fetchFile = async (fileId: string): Promise<Buffer> => {
      const file = await call<{ file_path?: string }>('getFile', { file_id: fileId });
      const response = await fetch(`${notifier.telegramApi}/file/bot${config()!.token}/${file.file_path}`, { signal: AbortSignal.any([closed.signal, AbortSignal.timeout(120_000)]) });
      if (!file.file_path || !response.ok) throw new Error('Telegram did not hand over the file.');
      return Buffer.from(await response.arrayBuffer());
    };
    const download = async (fileId: string, name: string): Promise<{ path: string; size: number; image?: ImageBlock }> => {
      const data = await fetchFile(fileId);
      const path = await saveUpload(dataDir, name, data);
      const mediaType = pictureType(path);
      return { path, size: data.length, image: mediaType && data.length <= MAX_PICTURE ? { type: 'image', mediaType, path, data: data.toString('base64') } : undefined };
    };

    const handle = async (update: Update) => {
      const setup = config()!;
      const query = update.callback_query;
      if (query) {
        if (query.message?.chat.id !== setup.chatId) return;
        const choice = choices.get(query.data ?? '');
        const open = choice && permissions.waiting().some((approval) => approval.id === choice.approval);
        if (open) permissions.answer(choice.approval, choice.option);
        await call('answerCallbackQuery', { callback_query_id: query.id, text: open ? choice.option : 'This was already answered.' });
        return;
      }
      const message = update.message;
      if (!message || message.chat.type !== 'private') return;
      let text = message.text ?? message.caption ?? '';
      if (message.chat.id !== setup.chatId) {
        // Anyone can find the bot. Only the account that sends the code from Settings gets to use it.
        if (!setup.chatId && setup.pairing && text === `/start ${setup.pairing}`) {
          notifier.save('telegram', { ...setup, chatId: message.chat.id, pairing: undefined });
          setNote(`Paired with @${setup.bot}`);
          await send(`Paired. ${HELP}`);
        }
        return;
      }
      if (text === '/new') {
        chat(true);
        return void await send('A new chat starts here.');
      }
      if (text === '/stop') {
        agent.stop(chat());
        return void await send('Stopped.');
      }
      if (text === '/start' || text === '/help') return void await send(HELP);
      if (message.voice) {
        try {
          text = await transcribe(store, await fetchFile(message.voice.file_id), message.voice.mime_type ?? 'audio/ogg');
        } catch (error) {
          return void await send(errorText(error));
        }
        if (!text) return void await send('I could not make out any words.');
      }
      const card = message.reply_to_message && cards.get(message.reply_to_message.message_id);
      if (card?.kind === 'question' && permissions.waiting().some((approval) => approval.id === card.id)) {
        permissions.answer(card.id, text);
        return;
      }
      const files = [];
      if (message.photo?.length) files.push(await download(message.photo.at(-1)!.file_id, `telegram-${message.message_id}.jpg`));
      if (message.document) files.push(await download(message.document.file_id, message.document.file_name ?? `telegram-${message.message_id}`));
      voiced = message.voice && speechSetup(store) ? {} : undefined;
      if (text || files.length) agent.send(chat(), text, files);
    };

    void (async () => {
      let offset = 0;
      let token = '';
      while (!closed.signal.aborted) {
        const setup = config();
        try {
          if (!setup) {
            setNote('Off');
            await pause(5000);
            continue;
          }
          if (setup.token !== token) [token, offset] = [setup.token, 0];
          setNote(setup.chatId ? `Paired with @${setup.bot}` : `Waiting for the pairing code at @${setup.bot}`);
          const updates = await call<Update[]>('getUpdates', { offset, timeout: POLL_SECONDS, allowed_updates: ['message', 'callback_query'] },
            AbortSignal.any([closed.signal, AbortSignal.timeout((POLL_SECONDS + 15) * 1000)]));
          for (const update of updates) {
            offset = update.update_id + 1;
            await handle(update).catch((error) => log('warn', 'telegram.update_failed', { error: errorText(error) }));
          }
        } catch (error) {
          if (closed.signal.aborted) return;
          setNote(errorText(error));
          log('warn', 'telegram.poll_failed', { error: errorText(error) });
          await pause(10_000);
        }
      }
    })();
  },
});
