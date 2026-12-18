import type { Store } from './store.ts';

/**
 * Speech to text through any service with the OpenAI transcription API: OpenAI itself, Groq, or a Whisper server of
 * the user's own. The voice in the app and voice notes in Telegram both come here.
 */

export type Voice = { url: string; key: string; model: string };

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

/** Saves the service after one short test, so a wrong address or key shows up now rather than mid-sentence. */
export async function saveVoice(store: Store, change: { url?: string; key?: string; model?: string }): Promise<void> {
  const saved = voiceSetup(store);
  const url = change.url?.trim() || saved?.url || '';
  if (!/^https?:$/.test(URL.parse(url)?.protocol ?? '')) throw new Error('The address starts with https://, such as https://api.openai.com/v1.');
  const voice = { url, model: change.model?.trim() || saved?.model || '', key: change.key?.trim() || (saved?.url === url ? saved.key : '') };
  if (!voice.model) throw new Error('Name a model, such as gpt-4o-mini-transcribe or whisper-large-v3-turbo.');
  const previous = store.secret('voice');
  store.setSecret('voice', JSON.stringify(voice));
  try {
    // A quarter second of silence: enough for the service to check the key and the model.
    await transcribe(store, silence(), 'audio/wav');
  } catch (error) {
    store.setSecret('voice', previous ?? '');
    throw error;
  }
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
