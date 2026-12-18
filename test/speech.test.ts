import assert from 'node:assert/strict';
import { test } from 'node:test';
import { saveSpeech, saveVoice, speakable, speechView } from '../src/voice.ts';
import { fakeSpeech, openStore } from './support.ts';

test('Markdown turns into plain sentences to read aloud, without code and with links by their text', () => {
  assert.equal(speakable([
    '## Your week',
    '',
    'You have **three** meetings and _one_ trip, in my_notes.md. See [the calendar](https://example.com/cal) or https://www.example.com/a/b?c=d.',
    '',
    '```sh',
    'rm -rf /tmp/x',
    '```',
    '- Call Ada about `report.txt`',
    '1. [ ] Book the train 🚆',
    '> Remember the umbrella',
    '',
    '| Day | Plan |',
    '|-----|:----:|',
    '| Mon | Gym |',
    '---',
    '<b>Done</b>!',
  ].join('\n')), [
    'Your week.',
    'You have three meetings and one trip, in my_notes.md. See the calendar or example.com.',
    'Call Ada about report.txt.',
    'Book the train.',
    'Remember the umbrella.',
    'Day, Plan.',
    'Mon, Gym.',
    'Done!',
  ].join('\n'));
  assert.equal(speakable('```js\nonly(code);\n```'), '', 'nothing is left to read');
  assert.equal(speakable('Open https://example.com/a, then wait.'), 'Open example.com, then wait.');

  const long = speakable('This sentence is read aloud. '.repeat(300));
  assert.ok(long.length <= 4096, 'one request takes it');
  assert.match(long, /aloud\.\nThe rest is written in the chat\.$/, 'it stops at the end of a sentence');
});

test('replies are read aloud through any service with OpenAI’s speech API, and the same service shares one key', async () => {
  const service = await fakeSpeech();
  const store = openStore();

  await assert.rejects(saveSpeech(store, { model: 'kokoro', voice: 'af_heart' }), /starts with https:\/\//, 'with no address of its own or to borrow');
  await saveVoice(store, { url: service.url, key: 'sk-voice', model: 'whisper' });
  await assert.rejects(saveSpeech(store, { model: 'kokoro' }), /Name a voice/);
  await assert.rejects(saveSpeech(store, { model: 'kokoro', voice: 'nope' }), /400: Voice nope not found/);
  assert.equal(speechView(store), undefined, 'a setting that fails is not kept');

  await saveSpeech(store, { model: 'kokoro', voice: 'af_heart' });
  assert.deepEqual(service.spoken().at(-1), { model: 'kokoro', voice: 'af_heart', input: 'Ready.', response_format: 'mp3' }, 'saving tries it once');
  assert.equal(service.requests.at(-1)!.auth, 'Bearer sk-voice', 'the address of speech to text, with its key');
  assert.deepEqual(speechView(store), { url: service.url, model: 'kokoro', voice: 'af_heart', key: false });

  await saveSpeech(store, { url: `${service.url}/` });
  assert.equal(service.requests.at(-1)!.auth, undefined, 'the key stays with the address it was given for');
  await saveSpeech(store, { key: 'sk-speech', voice: 'coral' });
  assert.equal(service.requests.at(-1)!.auth, 'Bearer sk-speech');
  assert.deepEqual(speechView(store), { url: `${service.url}/`, model: 'kokoro', voice: 'coral', key: true });
  store.db.close();
  service.close();
});
