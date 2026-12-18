import { randomBytes } from 'node:crypto';
import { errorText, log } from './log.ts';
import type { Channels, Notifier } from './notify.ts';
import type { Plugin } from './plugins.ts';
import { pieces, surface, type Attachment, type Button } from './surface.ts';

/**
 * Talk to the bot from Slack: direct messages to a Slack app over Socket Mode, so the server needs no public address
 * for Slack to call. What all chat apps share is in surface.ts.
 */

type File = { name?: string; mimetype?: string; size?: number; url_private_download?: string };
type Event = { type?: string; channel_type?: string; subtype?: string; bot_id?: string; user?: string; channel?: string; text?: string; thread_ts?: string; files?: File[] };
type Envelope = { envelope_id?: string; type: string; payload?: any };

/** Calls Slack's Web API. Arguments go form-encoded, which every method takes. */
export async function slackCall<T = unknown>(api: string, token: string, method: string, body: Record<string, unknown> = {}, signal = AbortSignal.timeout(15_000)): Promise<T> {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(body)) if (value !== undefined) form.set(key, typeof value === 'string' ? value : JSON.stringify(value));
  const response = await fetch(`${api}/${method}`, { method: 'POST', signal, headers: { authorization: `Bearer ${token}` }, body: form });
  const answer = await response.json().catch(() => ({})) as T & { ok?: boolean; error?: string };
  if (!answer.ok) throw new Error(`Slack answered: ${answer.error ?? response.status}`);
  return answer;
}

/** Checks both tokens with Slack, and makes the code the user sends the app to pair. */
export async function slackSetup(api: string, appToken: string, botToken: string, saved?: Channels['slack']): Promise<NonNullable<Channels['slack']>> {
  if (!appToken.startsWith('xapp-')) throw new Error('The app-level token starts with xapp-. Make one under Basic Information, App-Level Tokens, with connections:write.');
  if (!botToken.startsWith('xoxb-')) throw new Error('The bot token starts with xoxb-. It is under OAuth & Permissions once the app is installed.');
  await slackCall(api, appToken, 'apps.connections.open');
  if (saved?.botToken === botToken) return { ...saved, appToken };
  const me = await slackCall<{ user: string; team: string }>(api, botToken, 'auth.test');
  // Letters and digits only, since Slack's editor turns some punctuation into formatting.
  return { appToken, botToken, bot: me.user, team: me.team, pairing: randomBytes(8).toString('hex') };
}

/** What someone typed, without the escapes and link brackets Slack adds. */
const typed = (text: string) =>
  text.replace(/<((?:https?|mailto):[^|>]+)(?:\|[^>]*)?>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();

/** A card as Block Kit. Its text is shown as written, since it often holds a command. */
const blocks = (text: string, buttons: Button[]) => [
  { type: 'section', text: { type: 'plain_text', text: text.slice(0, 3000) } },
  ...buttons.length ? [{
    type: 'actions',
    elements: buttons.map(({ text, id, url }) => ({ type: 'button', text: { type: 'plain_text', text: text.slice(0, 75) }, ...url ? { url } : { action_id: id, value: id } })),
  }] : [],
];

export const slack = (notifier: Notifier, origin: string): Plugin => surface(notifier, origin, 'slack', 'Slack', (core) => {
  const config = () => core.config()!;
  const call = <T = unknown>(method: string, body: Record<string, unknown>, signal = core.timeout()) =>
    slackCall<T>(notifier.slackApi, config().botToken, method, body, signal);
  const post = (body: Record<string, unknown>) => call<{ ts: string }>('chat.postMessage', { channel: config().chatId, unfurl_links: false, ...body });
  const owner = (id?: string) => !!id && id === config().user;

  const file = (file: File): Attachment => ({
    name: file.name ?? 'slack-file', type: file.mimetype, size: file.size,
    fetch: async () => {
      const response = await fetch(file.url_private_download ?? '', { headers: { authorization: `Bearer ${config().botToken}` }, signal: core.timeout(120_000) });
      if (!response.ok) throw new Error('Slack did not hand over the file.');
      return Buffer.from(await response.arrayBuffer());
    },
  });

  const handle = async ({ type, payload }: Envelope) => {
    if (type === 'interactive' && payload?.type === 'block_actions' && owner(payload.user?.id)) {
      for (const { value } of payload.actions ?? []) {
        if (value && !core.tap(value)) await call('chat.postEphemeral', { channel: config().chatId, user: config().user, text: 'This was already answered.' });
      }
    }
    // The app's own /new and /stop, since Slack keeps anything that starts with a slash for its commands.
    if (type === 'slash_commands' && owner(payload?.user_id)) await core.receive({ text: payload.command });
    const event: Event | undefined = type === 'events_api' ? payload?.event : undefined;
    if (event?.type !== 'message' || event.channel_type !== 'im' || event.bot_id || (event.subtype && event.subtype !== 'file_share')) return;
    const text = typed(event.text ?? '');
    if (!owner(event.user)) return void await core.pair(text, { user: event.user, chatId: event.channel });
    await core.receive({ text, replyTo: event.thread_ts, files: (event.files ?? []).map(file) });
  };

  return {
    async send(text) {
      // A markdown block shows headings, lists and tables. Plain text is the fallback, and what notifications show.
      for (const piece of pieces(text, 12_000)) await post({ text: piece, blocks: [{ type: 'markdown', text: piece }] }).catch(() => post({ text: piece }));
    },
    async sendFile(name, data) {
      const upload = await call<{ upload_url: string; file_id: string }>('files.getUploadURLExternal', { filename: name, length: data.length });
      const response = await fetch(upload.upload_url, { method: 'POST', body: new Uint8Array(data), signal: core.timeout(120_000) });
      if (!response.ok) throw new Error(`Slack did not take the file: ${response.status}.`);
      await call('files.completeUploadExternal', { files: [{ id: upload.file_id, title: name }], channel_id: config().chatId });
    },
    card: async (text, buttons) => (await post({ text, blocks: blocks(text, buttons) })).ts,
    clear: (ts, text) => call('chat.update', { channel: config().chatId, ts, text, blocks: blocks(text, []) }),
    async run() {
      while (!core.closed.aborted) {
        const setup = core.config();
        core.ready();
        if (!setup) {
          await core.pause(5000);
          continue;
        }
        try {
          const { url } = await slackCall<{ url: string }>(notifier.slackApi, setup.appToken, 'apps.connections.open', {}, core.timeout());
          // shortcut: a link that dies without closing goes unnoticed until this hourly reconnect. Add pings if that bites.
          const until = Date.now() + 3_600_000;
          await core.listen(url, () => core.config()?.appToken === setup.appToken && Date.now() < until, (envelope: Envelope, socket) => {
            // Slack sends an envelope again until it is acknowledged.
            if (envelope.envelope_id) socket.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
            if (envelope.type === 'disconnect') return socket.close();
            void handle(envelope).catch((error) => log('warn', 'slack.event_failed', { error: errorText(error) }));
          });
          await core.pause(1000);
        } catch (error) {
          if (core.closed.aborted) return;
          core.context.setNote(errorText(error));
          log('warn', 'slack.connect_failed', { error: errorText(error) });
          await core.pause(10_000);
        }
      }
    },
  };
});
