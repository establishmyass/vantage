import { randomBytes } from 'node:crypto';
import { createTransport } from 'nodemailer';
import { errorText, log } from './log.ts';
import type { Plugin } from './plugins.ts';
import type { Store } from './store.ts';

// Tells the user, wherever they are, when the bot needs them: a question or approval, an error, or a stop.

export type Alert = { kind: 'waiting' | 'error' | 'blocked' | 'security' | 'update'; title: string; text: string; sessionId?: string };

export type Channels = {
  email?: { host: string; port: number; user: string; password: string; from: string; to: string };
  /** Gets JSON. `text` and `content` carry the message, which is what Slack and Discord read. */
  webhook?: { url: string };
  /** Through Twilio. */
  sms?: { sid: string; token: string; from: string; to: string };
  /** A bot the user made with @BotFather. It works once they send it the pairing code from their own account. */
  telegram?: { token: string; bot: string; chatId?: number; pairing?: string };
  /** A Slack app in Socket Mode. It works once the user sends it the pairing code in a direct message. */
  slack?: { appToken: string; botToken: string; bot: string; team: string; user?: string; chatId?: string; pairing?: string };
  /** A Discord bot, paired the same way as Slack. */
  discord?: { token: string; bot: string; app: string; user?: string; chatId?: string; pairing?: string };
};
export type Channel = keyof Channels;
export const CHANNELS: Channel[] = ['email', 'webhook', 'sms', 'telegram', 'slack', 'discord'];
/** Apps the user chats with the bot in. Each answers only the paired account, at `chatId`, and shows questions as cards. */
export type ChatChannel = 'telegram' | 'slack' | 'discord';
const CHATS: Channel[] = ['telegram', 'slack', 'discord'];

/** Calls the Telegram Bot API. The token is part of the address, so it never goes into an error or a log. */
export async function telegramCall<T>(api: string, token: string, method: string, body: object = {}, signal = AbortSignal.timeout(TIMEOUT_MS)): Promise<T> {
  const response = await fetch(`${api}/bot${token}/${method}`, { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const answer = await response.json().catch(() => ({})) as { ok?: boolean; result?: T; description?: string };
  if (!answer.ok) throw new Error(`Telegram answered: ${answer.description ?? response.status}`);
  return answer.result as T;
}

/** Checks a bot token with Telegram, and makes the code that pairs the bot with the user's account. */
export async function telegramSetup(api: string, token: string, saved?: Channels['telegram']): Promise<NonNullable<Channels['telegram']>> {
  if (!/^\d+:[\w-]{30,}$/.test(token)) throw new Error('A bot token looks like 123456789:AAH… and comes from @BotFather in Telegram.');
  if (saved?.token === token) return saved;
  const me = await telegramCall<{ username: string }>(api, token, 'getMe');
  return { token, bot: me.username, pairing: randomBytes(12).toString('base64url') };
}

const HEADINGS: Record<Alert['kind'], string> = {
  waiting: 'Waiting for you', error: 'Something went wrong', blocked: 'Stuck', security: 'Sign-in attempt', update: 'News',
};
/** The same alert for the same chat at most this often, so a burst of questions sends one message. */
const QUIET_MS = 2 * 60_000;
const TIMEOUT_MS = 15_000;

export class Notifier {
  #store: Store;
  #origin: string;
  #sent = new Map<string, number>();

  readonly telegramApi: string;
  readonly slackApi: string;
  readonly discordApi: string;
  /** How each chat app that is running sends a message. */
  readonly chats = new Map<Channel, (text: string) => Promise<unknown>>();

  constructor(store: Store, origin: string, telegramApi = 'https://api.telegram.org', slackApi = 'https://slack.com/api', discordApi = 'https://discord.com/api/v10') {
    this.#store = store;
    this.#origin = origin;
    this.telegramApi = telegramApi;
    this.slackApi = slackApi;
    this.discordApi = discordApi;
  }

  /** Stored sealed, passwords and all, so one setting holds everything. */
  channels(): Channels {
    return JSON.parse(this.#store.secret('alerts') ?? '{}') as Channels;
  }

  /** What the web app may see. Passwords, tokens and the webhook's path never leave the server. */
  view() {
    const { email, webhook, sms, telegram, slack, discord } = this.channels();
    const chat = (setup?: { bot: string; chatId?: unknown; pairing?: string }) => setup && { bot: setup.bot, paired: !!setup.chatId, pairing: setup.chatId ? undefined : setup.pairing };
    return {
      email: email && { host: email.host, port: email.port, user: email.user, from: email.from, to: email.to },
      webhook: webhook && { url: `${new URL(webhook.url).origin}/…` },
      sms: sms && { sid: sms.sid, from: sms.from, to: sms.to },
      telegram: chat(telegram),
      slack: slack && { ...chat(slack), team: slack.team },
      discord: discord && { ...chat(discord), app: discord.app },
    };
  }

  /** Saves a channel, or turns it off with null. Secret fields left empty keep the saved value. */
  save<C extends Channel>(channel: C, config: Channels[C] | null): void {
    const channels = this.channels();
    if (config) channels[channel] = config;
    else delete channels[channel];
    this.#store.setSecret('alerts', JSON.stringify(channels));
  }

  async test(channel: Channel): Promise<void> {
    await this.#send(channel, { kind: 'waiting', title: 'Test', text: 'Alerts from Vantage reach you here.' });
  }

  /** Sends to every channel that is set up. Never throws: an alert that cannot go out is logged. */
  alert(alert: Alert): 'sent' | 'quiet' | 'off' {
    const key = `${alert.kind}:${alert.sessionId ?? ''}`;
    const now = Date.now();
    if (now - (this.#sent.get(key) ?? 0) < QUIET_MS) return 'quiet';
    const configured = this.channels();
    const channels = (Object.keys(configured) as Channel[]).filter((channel) => !CHATS.includes(channel) || (configured[channel] as { chatId?: unknown }).chatId);
    if (!channels.length) return 'off';
    this.#sent.set(key, now);
    for (const channel of channels) {
      // A chat app gets the question itself, with buttons to answer it, so a second message would only repeat it.
      if (CHATS.includes(channel) && alert.kind === 'waiting') continue;
      this.#send(channel, alert).catch((error) => log('warn', 'alert.failed', { channel, error: errorText(error) }));
    }
    return 'sent';
  }

  async #send(channel: Channel, alert: Alert): Promise<void> {
    const config = this.channels()[channel];
    if (!config) throw new Error('This channel is not set up.');
    const subject = `Vantage: ${HEADINGS[alert.kind]}`;
    const link = alert.sessionId && this.#origin ? `${this.#origin}/#/c/${alert.sessionId}` : this.#origin;
    const body = [alert.title, alert.text.slice(0, 1500), link].filter(Boolean).join('\n\n');
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    if (channel === 'email') {
      const email = config as NonNullable<Channels['email']>;
      await createTransport({
        host: email.host, port: email.port, secure: email.port === 465,
        auth: email.user ? { user: email.user, pass: email.password } : undefined,
        connectionTimeout: TIMEOUT_MS, greetingTimeout: TIMEOUT_MS, socketTimeout: TIMEOUT_MS,
      }).sendMail({ from: email.from, to: email.to, subject, text: body });
    } else if (channel === 'webhook') {
      const { url } = config as NonNullable<Channels['webhook']>;
      const text = `${subject}\n${body}`;
      await check(await fetch(url, {
        method: 'POST', signal, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: alert.kind, title: alert.title, message: alert.text, sessionId: alert.sessionId, url: link, text, content: text.slice(0, 2000) }),
      }));
    } else if (CHATS.includes(channel)) {
      const send = this.chats.get(channel);
      if (!send || !(config as { chatId?: unknown }).chatId) throw new Error('Pair your account first, as Settings shows, so the bot knows who you are.');
      await send(`${subject}\n\n${body}`);
    } else {
      const sms = config as NonNullable<Channels['sms']>;
      // One SMS segment holds 160 characters, so keep it to a couple of them.
      const text = `${subject}: ${alert.title}`.slice(0, 250) + (link ? `\n${link}` : '');
      await check(await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sms.sid}/Messages.json`, {
        method: 'POST', signal,
        headers: { authorization: `Basic ${Buffer.from(`${sms.sid}:${sms.token}`).toString('base64')}` },
        body: new URLSearchParams({ To: sms.to, From: sms.from, Body: text }),
      }));
    }
  }
}

async function check(response: Response): Promise<void> {
  if (response.ok) return;
  const detail = await response.text().catch(() => '');
  const message = (() => { try { return (JSON.parse(detail) as { message?: string }).message; } catch { return undefined; } })();
  throw new Error(`The server answered ${response.status}${message ? `: ${message}` : ''}.`);
}

/** Lets the bot reach the user on its own initiative, such as when a scheduled check finds something. */
export const notifyTool = (notifier: Notifier): Plugin => ({
  name: 'notify',
  setup({ setTools }) {
    setTools([{
      name: 'notify_user',
      safe: true,
      description: 'Alert the user by email, webhook, text message, Telegram, Slack or Discord, through the channels they set up under Settings, Alerts. For news they should hear about while away from the chat: a scheduled check that found something, an opportunity with a deadline, a long job that finished. Not for ordinary replies, which they read in the chat.',
      input: {
        type: 'object', additionalProperties: false, required: ['title', 'text'],
        properties: { title: { type: 'string', minLength: 1, maxLength: 120 }, text: { type: 'string', minLength: 1, maxLength: 1500 } },
      },
      async run({ title, text }: { title: string; text: string }, { sessionId }) {
        const result = notifier.alert({ kind: 'update', title, text, sessionId });
        if (result === 'off') return 'Not sent: the user has no alert channels set up. Tell them in the chat instead.';
        if (result === 'quiet') return 'Not sent: this chat sent an alert less than two minutes ago. Put this in the next one, or in the chat.';
        return 'Sent.';
      },
    }]);
  },
});
