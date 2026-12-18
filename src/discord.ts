import { randomBytes } from 'node:crypto';
import { errorText, log } from './log.ts';
import type { Channels, Notifier } from './notify.ts';
import type { Plugin } from './plugins.ts';
import { monospaceTables, pieces, surface, type Attachment, type Button } from './surface.ts';

/**
 * Talk to the bot from Discord: direct messages to a bot of the user's own, received over the Gateway and answered
 * over REST. What all chat apps share is in surface.ts.
 */

type File = { filename: string; url: string; size?: number; content_type?: string };
type Message = {
  id: string; channel_id: string; guild_id?: string; author: { id: string; bot?: boolean }; content: string;
  attachments?: File[]; message_reference?: { message_id?: string };
};
type Interaction = { id: string; token: string; type: number; data?: { custom_id?: string }; user?: { id: string }; member?: { user: { id: string } } };
type Payload = { op: number; d: any; s?: number | null; t?: string | null };

const MAX_TEXT = 2000;
const DIRECT_MESSAGES = 1 << 12;
/** Privileged, so it is turned on in the Developer Portal. Direct messages carry their text without it, for now. */
const MESSAGE_CONTENT = 1 << 15;
const COMPONENT = 3;
/** Close codes after which connecting again fails the same way until something changes. */
const FATAL = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

/** Calls Discord's REST API. A body of FormData goes as it is, for files. */
export async function discordCall<T = unknown>(api: string, token: string, method: string, path: string, body?: object, signal = AbortSignal.timeout(15_000)): Promise<T> {
  const form = body instanceof FormData;
  const response = await fetch(`${api}${path}`, {
    method, signal, body: form ? body : body && JSON.stringify(body),
    headers: { authorization: `Bot ${token}`, 'user-agent': 'DiscordBot (https://example.com/vantage, 0.2)', ...body && !form ? { 'content-type': 'application/json' } : {} },
  });
  const answer = response.status === 204 ? {} : await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Discord answered: ${(answer as { message?: string }).message ?? response.status}`);
  return answer as T;
}

/** Checks a bot token with Discord, and makes the code the user sends the bot to pair. */
export async function discordSetup(api: string, token: string, saved?: Channels['discord']): Promise<NonNullable<Channels['discord']>> {
  if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw new Error('A bot token has two dots in it. Get one in the Developer Portal, under Bot, Reset Token.');
  if (saved?.token === token) return saved;
  const app = await discordCall<{ id: string; name: string; bot?: { username: string } }>(api, token, 'GET', '/applications/@me');
  return { token, bot: app.bot?.username ?? app.name, app: app.id, pairing: randomBytes(8).toString('hex') };
}

/** Text shown as written, since a card often holds a command. */
const literal = (text: string) => text.replace(/[\\*_~`|]/g, '\\$&').replace(/^([#>-])/gm, '\\$1');

/** Buttons in rows of five, which is all a row holds. */
const rows = (buttons: Button[]) => Array.from({ length: Math.ceil(buttons.length / 5) }, (_, row) => ({
  type: 1,
  components: buttons.slice(row * 5, row * 5 + 5).map(({ text, id, url }) => ({ type: 2, label: text.slice(0, 80), ...url ? { style: 5, url } : { style: 2, custom_id: id } })),
}));

export const discord = (notifier: Notifier, origin: string): Plugin => surface(notifier, origin, 'discord', 'Discord', (core) => {
  const config = () => core.config()!;
  const call = <T = unknown>(method: string, path: string, body?: object, signal = core.timeout()) =>
    discordCall<T>(notifier.discordApi, config().token, method, path, body, signal);
  // Nobody gets pinged by what the bot writes.
  const post = (body: object) => call<{ id: string }>('POST', `/channels/${config().chatId}/messages`, { allowed_mentions: { parse: [] }, ...body });
  const owner = (id?: string) => !!id && id === config().user;

  const file = (file: File): Attachment => ({
    name: file.filename, type: file.content_type, size: file.size,
    fetch: async () => {
      const response = await fetch(file.url, { signal: core.timeout(120_000) });
      if (!response.ok) throw new Error('Discord did not hand over the file.');
      return Buffer.from(await response.arrayBuffer());
    },
  });

  const message = async (message: Message) => {
    if (message.guild_id || message.author.bot) return;
    const text = message.content.trim();
    if (!owner(message.author.id)) return void await core.pair(text, { user: message.author.id, chatId: message.channel_id });
    await core.receive({ text, replyTo: message.message_reference?.message_id, files: (message.attachments ?? []).map(file) });
  };
  const interaction = async (interaction: Interaction) => {
    if (interaction.type !== COMPONENT || !owner((interaction.user ?? interaction.member?.user)?.id)) return;
    // Discord wants an answer within three seconds. A short note only the owner sees says what was chosen.
    const answer = core.tap(interaction.data?.custom_id ?? '') ?? 'This was already answered.';
    await call('POST', `/interactions/${interaction.id}/${interaction.token}/callback`, { type: 4, data: { content: answer, flags: 64 } });
  };

  return {
    async send(text) {
      for (const piece of pieces(monospaceTables(text), MAX_TEXT)) await post({ content: piece });
    },
    async sendFile(name, data) {
      const form = new FormData();
      form.set('payload_json', JSON.stringify({ attachments: [{ id: 0, filename: name }] }));
      form.set('files[0]', new Blob([new Uint8Array(data)]), name);
      await call('POST', `/channels/${config().chatId}/messages`, form, core.timeout(120_000));
    },
    // The dots show for ten seconds.
    typing: () => call('POST', `/channels/${config().chatId}/typing`),
    typingMs: 8000,
    card: async (text, buttons) => (await post({ content: literal(text).slice(0, MAX_TEXT), components: rows(buttons) })).id,
    clear: (id) => call('PATCH', `/channels/${config().chatId}/messages/${id}`, { components: [] }),
    async run() {
      let token = '';
      let session: { id: string; url: string } | undefined;
      let seq: number | null = null;
      while (!core.closed.aborted) {
        const setup = core.config();
        core.ready();
        if (!setup) {
          await core.pause(5000);
          continue;
        }
        if (setup.token !== token) [token, session, seq] = [setup.token, undefined, null];
        let beat: NodeJS.Timeout | undefined;
        try {
          const url = session?.url ?? (await call<{ url: string }>('GET', '/gateway/bot')).url;
          let acked = true;
          const code = await core.listen(`${url}/?v=10&encoding=json`, () => core.config()?.token === token, (payload: Payload, socket) => {
            const send = (op: number, d: unknown) => socket.send(JSON.stringify({ op, d }));
            const heartbeat = () => {
              // No acknowledgement since the last one means the link is dead. Any code but 1000 keeps the session.
              if (!acked) return socket.close(4000);
              acked = false;
              send(1, seq);
            };
            if (payload.s) seq = payload.s;
            if (payload.op === 10) {
              const every = payload.d.heartbeat_interval as number;
              beat = setTimeout(() => {
                heartbeat();
                beat = setInterval(heartbeat, every);
              }, every * Math.random());
              if (session) send(6, { token, session_id: session.id, seq });
              else send(2, { token, intents: DIRECT_MESSAGES | MESSAGE_CONTENT, properties: { os: 'linux', browser: 'vantage', device: 'vantage' } });
            }
            if (payload.op === 11) acked = true;
            if (payload.op === 1) send(1, seq);
            if (payload.op === 9 && !payload.d) session = undefined;
            if (payload.op === 7 || payload.op === 9) socket.close(4000);
            if (payload.t === 'READY') session = { id: payload.d.session_id, url: payload.d.resume_gateway_url };
            if (payload.t === 'MESSAGE_CREATE') void message(payload.d).catch((error) => log('warn', 'discord.message_failed', { error: errorText(error) }));
            if (payload.t === 'INTERACTION_CREATE') void interaction(payload.d).catch((error) => log('warn', 'discord.tap_failed', { error: errorText(error) }));
          });
          clearInterval(beat);
          if (FATAL.has(code)) {
            core.context.setNote(code === 4014
              ? 'Turn on Message Content Intent in the Developer Portal, under Bot. Vantage tries again every few minutes.'
              : `Discord turned the connection down (${code}). Check the bot token.`);
            session = undefined;
            for (let wait = 0; wait < 60 && core.config()?.token === token; wait++) await core.pause(5000);
            continue;
          }
          if (code === 4007 || code === 4009) session = undefined;
          // Discord asks for a pause of one to five seconds before a new session. A resume can go sooner.
          await core.pause(session ? 1000 : 1000 + Math.random() * 4000);
        } catch (error) {
          clearInterval(beat);
          if (core.closed.aborted) return;
          core.context.setNote(errorText(error));
          log('warn', 'discord.connect_failed', { error: errorText(error) });
          await core.pause(10_000);
        }
      }
    },
  };
});
