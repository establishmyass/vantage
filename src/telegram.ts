import { errorText, log } from './log.ts';
import { telegramCall, type Notifier } from './notify.ts';
import type { Plugin } from './plugins.ts';
import { monospaceTables, pieces, surface, type Attachment } from './surface.ts';
import { SPOKEN } from './voice.ts';

/** Talk to the bot from Telegram, through its Bot API and long polling. What all chat apps share is in surface.ts. */

type Message = {
  message_id: number; chat: { id: number; type: string }; text?: string; caption?: string;
  photo?: { file_id: string }[]; document?: { file_id: string; file_name?: string }; voice?: { file_id: string; mime_type?: string };
  reply_to_message?: { message_id: number };
};
type Update = { update_id: number; message?: Message; callback_query?: { id: string; data?: string; message?: Message } };

const POLL_SECONDS = 25;
const MAX_TEXT = 4000;

/** The Markdown the bot writes, as the little HTML Telegram shows. Tables become aligned columns, since it has none. */
export function telegramHtml(markdown: string): string {
  const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return monospaceTables(markdown).split(/(```[\s\S]*?```)/g).map((part) => {
    if (/^```[\s\S]*```$/.test(part)) return `<pre>${escape(part.slice(3, -3).replace(/^[\w+-]*\n/, ''))}</pre>`;
    return escape(part)
      .replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
      .replace(/^#{1,6} (.+)$/gm, '<b>$1</b>')
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s"]+)\)/g, '<a href="$2">$1</a>');
  }).join('');
}

export const telegram = (notifier: Notifier, origin: string): Plugin => surface(notifier, origin, 'telegram', 'Telegram', (core) => {
  const config = () => core.config()!;
  const call = <T = unknown>(method: string, body: object, signal = core.timeout()) =>
    telegramCall<T>(notifier.telegramApi, config().token, method, body, signal);
  const send = (text: string, extra: object = {}) =>
    call<Message>('sendMessage', { chat_id: config().chatId, text, link_preview_options: { is_disabled: true }, ...extra });

  const file = (fileId: string, name: string, type?: string): Attachment => ({
    name, type,
    fetch: async () => {
      const found = await call<{ file_path?: string }>('getFile', { file_id: fileId });
      const response = await fetch(`${notifier.telegramApi}/file/bot${config().token}/${found.file_path}`, { signal: core.timeout(120_000) });
      if (!found.file_path || !response.ok) throw new Error('Telegram did not hand over the file.');
      return Buffer.from(await response.arrayBuffer());
    },
  });

  const handle = async (update: Update) => {
    const setup = config();
    const query = update.callback_query;
    if (query) {
      if (query.message?.chat.id !== setup.chatId) return;
      await call('answerCallbackQuery', { callback_query_id: query.id, text: core.tap(query.data ?? '') ?? 'This was already answered.' });
      return;
    }
    const message = update.message;
    if (!message || message.chat.type !== 'private') return;
    const text = message.text ?? message.caption ?? '';
    if (message.chat.id !== setup.chatId) {
      if (text.startsWith('/start ')) await core.pair(text.slice('/start '.length), { chatId: message.chat.id });
      return;
    }
    const files = [];
    if (message.photo?.length) files.push(file(message.photo.at(-1)!.file_id, `telegram-${message.message_id}.jpg`));
    if (message.document) files.push(file(message.document.file_id, message.document.file_name ?? `telegram-${message.message_id}`));
    await core.receive({
      text, files, replyTo: message.reply_to_message?.message_id,
      voice: message.voice && file(message.voice.file_id, 'voice', message.voice.mime_type ?? 'audio/ogg'),
    });
  };

  return {
    async send(text) {
      for (const piece of pieces(text, MAX_TEXT)) await send(telegramHtml(piece), { parse_mode: 'HTML' }).catch(() => send(piece));
    },
    async sendFile(name, data) {
      const form = new FormData();
      form.set('chat_id', String(config().chatId));
      form.set('document', new Blob([new Uint8Array(data)]), name);
      const response = await fetch(`${notifier.telegramApi}/bot${config().token}/sendDocument`, { method: 'POST', body: form, signal: core.timeout(120_000) });
      if (!response.ok) log('warn', 'telegram.file_failed', { status: response.status });
    },
    async sendVoice(audio) {
      const form = new FormData();
      form.set('chat_id', String(config().chatId));
      form.set('voice', new Blob([new Uint8Array(audio)], { type: SPOKEN.opus }), 'reply.ogg');
      const response = await fetch(`${notifier.telegramApi}/bot${config().token}/sendVoice`, { method: 'POST', body: form, signal: core.timeout(120_000) });
      if (!response.ok) log('warn', 'telegram.voice_failed', { status: response.status });
    },
    typing: () => call('sendChatAction', { chat_id: config().chatId, action: 'typing' }),
    typingMs: 4500,
    card: async (text, buttons) => (await send(text, {
      reply_markup: { inline_keyboard: buttons.map(({ text, id, url }) => [url ? { text, url } : { text, callback_data: id }]) },
    })).message_id,
    clear: (messageId) => call('editMessageReplyMarkup', { chat_id: config().chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } }),
    async run() {
      let offset = 0;
      let token = '';
      while (!core.closed.aborted) {
        const setup = core.config();
        try {
          core.ready();
          if (!setup) {
            await core.pause(5000);
            continue;
          }
          if (setup.token !== token) [token, offset] = [setup.token, 0];
          const updates = await call<Update[]>('getUpdates', { offset, timeout: POLL_SECONDS, allowed_updates: ['message', 'callback_query'] },
            core.timeout((POLL_SECONDS + 15) * 1000));
          for (const update of updates) {
            offset = update.update_id + 1;
            await handle(update).catch((error) => log('warn', 'telegram.update_failed', { error: errorText(error) }));
          }
        } catch (error) {
          if (core.closed.aborted) return;
          core.context.setNote(errorText(error));
          log('warn', 'telegram.poll_failed', { error: errorText(error) });
          await core.pause(10_000);
        }
      }
    },
  };
});
