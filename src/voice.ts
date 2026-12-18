import type { Store } from './store.ts';
import type { Message } from './types.ts';

/**
 * Speech both ways, through any service with OpenAI's audio API. Speech to text: OpenAI itself, Groq, or a Whisper
 * server of the user's own. Text to speech: OpenAI, or Kokoro-FastAPI and other servers that copy its API. The voice
 * in the app and voice notes in Telegram both come here.
 */

export type Voice = { url: string; key: string; model: string };
export type Speech = { url: string; key: string; model: string; voice: string };

/** What each recorder sends, and the file name the service needs to know the format. */
const FORMATS: Record<string, string> = {
  'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
};
export const MAX_AUDIO = 25_000_000;

export const voiceSetup = (store: Store): Voice | undefined => JSON.parse(store.secret('voice') || 'null') ?? undefined;

/** The settings page sees the address and model, never the key. */
export const voiceView = (store: Store) => {
  const voice = voiceSetup(store);
  return voice && { url: voice.url, model: voice.model, key: !!voice.key };
};

export async function transcribe(store: Store, audio: Buffer, type: string): Promise<string> {
  const voice = voiceSetup(store);
  if (!voice) throw new Error('Speech to text is not set up. Set it up under Settings, Tools, Voice.');
  const format = FORMATS[type.split(';')[0]!.trim()];
  if (!format) throw new Error(`Recordings in ${type} cannot be turned into text here.`);
  const form = new FormData();
  form.set('model', voice.model);
  form.set('file', new Blob([new Uint8Array(audio)], { type }), `voice.${format}`);
  const response = await fetch(`${voice.url.replace(/\/+$/, '')}/audio/transcriptions`, {
    method: 'POST', body: form, signal: AbortSignal.timeout(120_000), headers: voice.key ? { authorization: `Bearer ${voice.key}` } : {},
  });
  const body = await response.json().catch(() => ({})) as { text?: string; error?: { message?: string } };
  if (!response.ok) throw new Error(`The speech service answered ${response.status}${body.error?.message ? `: ${body.error.message}` : ''}.`);
  return (body.text ?? '').trim();
}

const checkAddress = (url: string) => {
  if (!/^https?:$/.test(URL.parse(url)?.protocol ?? '')) throw new Error('The address starts with https://, such as https://api.openai.com/v1.');
};

/** Saves a service after one short test, so a wrong address or key shows up now rather than mid-sentence. */
async function saveTried(store: Store, name: string, setup: object, test: () => Promise<unknown>): Promise<void> {
  const previous = store.secret(name);
  store.setSecret(name, JSON.stringify(setup));
  try {
    await test();
  } catch (error) {
    store.setSecret(name, previous ?? '');
    throw error;
  }
}

export async function saveVoice(store: Store, change: { url?: string; key?: string; model?: string }): Promise<void> {
  const saved = voiceSetup(store);
  const url = change.url?.trim() || saved?.url || '';
  checkAddress(url);
  const voice = { url, model: change.model?.trim() || saved?.model || '', key: change.key?.trim() || (saved?.url === url ? saved.key : '') };
  if (!voice.model) throw new Error('Name a model, such as gpt-4o-mini-transcribe or whisper-large-v3-turbo.');
  // A quarter second of silence: enough for the service to check the key and the model.
  await saveTried(store, 'voice', voice, () => transcribe(store, silence(), 'audio/wav'));
}

function silence(): Buffer {
  const samples = 4000;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16_000, 24);
  wav.writeUInt32LE(32_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  return wav;
}

// Text to speech

/** The formats asked for: MP3 plays in every browser, and Telegram wants OGG with Opus for a voice note. */
export const SPOKEN = { mp3: 'audio/mpeg', opus: 'audio/ogg' } as const;
/** The longest text read aloud. OpenAI takes 4,096 characters in one request. */
const MAX_SPOKEN = 4000;
/** Replies whose audio is kept, newest first, so playing one again costs nothing. */
const KEEP_SPOKEN = 200;
const SPOKEN_TABLE = [`CREATE TABLE speech (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  format TEXT NOT NULL,
  audio BLOB NOT NULL,
  PRIMARY KEY (message_id, format)
) STRICT`];

export const speechSetup = (store: Store): Speech | undefined => JSON.parse(store.secret('speech') || 'null') ?? undefined;

/** One service for both directions takes one key: the one saved with speech to text. */
const speechKey = (store: Store, speech: Speech) => {
  const voice = voiceSetup(store);
  return speech.key || (voice?.url === speech.url ? voice.key : '');
};

export const speechView = (store: Store) => {
  const speech = speechSetup(store);
  return speech && { url: speech.url, model: speech.model, voice: speech.voice, key: !!speech.key };
};

/** Markdown as plain sentences to read aloud: code left out, links read by their text, and short enough for one request. */
export function speakable(markdown: string): string {
  const lines = markdown.replace(/```[\s\S]*?(?:```|$)/g, '\n').split('\n').map((raw) => {
    let line = raw.trim();
    // Rules under table headings and across the page.
    if (/^\|?[\s:|-]*-{3,}[\s:|-]*$/.test(line) || /^([*_])(\s*\1){2,}$/.test(line)) return '';
    line = line.replace(/^(?:>\s?)+/, '').replace(/^#{1,6}\s+(.*?)(?:\s+#+)?$/, '$1').replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '');
    if (line.startsWith('|')) line = line.split('|').map((cell) => cell.trim()).filter(Boolean).join(', ');
    line = line
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/<\/?[a-z][^<>\n]*>/gi, '')
      .replace(/\bhttps?:\/\/[^\s)<>]+?(?=[.,;:!?]*(?:[\s)<>]|$))/g, (url) => URL.parse(url)?.hostname.replace(/^www\./, '') ?? '')
      .replace(/(\*\*|__|~~)(.+?)\1/g, '$2')
      .replace(/(^|[^\w*])[*_]([^*_]+)[*_](?![\w*])/g, '$1$2')
      .replace(/[`*]|[\p{Extended_Pictographic}\u200D\uFE0F]/gu, '')
      .replace(/\s+/g, ' ')
      .trim();
    // Headings and list items become sentences of their own, rather than running into the next.
    return !line || /[.!?:;,…]["'”’)]*$/.test(line) ? line : `${line}.`;
  });
  const text = lines.filter(Boolean).join('\n');
  if (text.length <= MAX_SPOKEN) return text;
  const cut = text.slice(0, MAX_SPOKEN);
  const end = cut.search(/[.!?][^.!?]*$/);
  return `${cut.slice(0, end > MAX_SPOKEN / 2 ? end + 1 : MAX_SPOKEN)}\nThe rest is written in the chat.`;
}

async function synthesize(store: Store, input: string, format: keyof typeof SPOKEN): Promise<Buffer> {
  const speech = speechSetup(store);
  if (!speech) throw new Error('Reading aloud is not set up. Set it up under Settings, Tools, Voice.');
  const key = speechKey(store, speech);
  const response = await fetch(`${speech.url.replace(/\/+$/, '')}/audio/speech`, {
    method: 'POST', signal: AbortSignal.timeout(120_000),
    headers: { 'content-type': 'application/json', ...(key && { authorization: `Bearer ${key}` }) },
    body: JSON.stringify({ model: speech.model, voice: speech.voice, input, response_format: format }),
  });
  if (!response.ok) {
    // OpenAI puts the reason in `error`, Kokoro-FastAPI and other FastAPI servers in `detail`.
    const body = await response.json().catch(() => ({})) as { error?: { message?: string }; detail?: { message?: string } | string };
    const reason = body.error?.message ?? (typeof body.detail === 'string' ? body.detail : body.detail?.message);
    throw new Error(`The speech service answered ${response.status}${reason ? `: ${reason}` : ''}.`);
  }
  const audio = Buffer.from(await response.arrayBuffer());
  if (!audio.length || /json|text/.test(response.headers.get('content-type') ?? '')) throw new Error('The speech service sent back no audio. Check the address.');
  return audio;
}

/** A reply as audio, made once per reply and format. */
export async function speakMessage(store: Store, messageId: number, format: keyof typeof SPOKEN): Promise<Buffer> {
  store.migrate('speech', SPOKEN_TABLE);
  const kept = store.db.prepare('SELECT audio FROM speech WHERE message_id = ? AND format = ?').get(messageId, format) as { audio: Uint8Array } | undefined;
  if (kept) return Buffer.from(kept.audio);
  const row = store.db.prepare('SELECT body FROM messages WHERE id = ?').get(messageId) as { body: string } | undefined;
  const message = row && JSON.parse(row.body) as Message;
  if (message?.role !== 'assistant') throw new Error('There is no such reply.');
  const text = speakable(message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n\n'));
  if (!text) throw new Error('This reply has nothing to read aloud.');
  const audio = await synthesize(store, text, format);
  // The chat may have been deleted meanwhile.
  store.db.prepare('INSERT OR REPLACE INTO speech SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM messages WHERE id = ?)').run(messageId, format, audio, messageId);
  store.db.prepare('DELETE FROM speech WHERE message_id NOT IN (SELECT message_id FROM speech ORDER BY message_id DESC LIMIT ?)').run(KEEP_SPOKEN);
  return audio;
}

export async function saveSpeech(store: Store, change: { url?: string; key?: string; model?: string; voice?: string }): Promise<void> {
  const saved = speechSetup(store);
  const url = change.url?.trim() || saved?.url || voiceSetup(store)?.url || '';
  checkAddress(url);
  const speech = {
    url, model: change.model?.trim() || saved?.model || '', voice: change.voice?.trim() || saved?.voice || '',
    key: change.key?.trim() || (saved?.url === url ? saved.key : ''),
  };
  if (!speech.model) throw new Error('Name a model, such as kokoro for Kokoro-FastAPI or gpt-4o-mini-tts for OpenAI.');
  if (!speech.voice) throw new Error('Name a voice, such as af_heart for Kokoro-FastAPI or coral for OpenAI.');
  await saveTried(store, 'speech', speech, () => synthesize(store, 'Ready.', 'mp3'));
  // Replies kept in the old voice are read again in the new one.
  store.migrate('speech', SPOKEN_TABLE);
  store.db.exec('DELETE FROM speech');
}
