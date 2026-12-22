/** What a key press looks like to DevTools. Pages read `keyCode`, which is the key's Windows code. */
type Stroke = { key: string; code: string; keyCode: number };

/** Keys that type nothing, or that have a code of their own beside what they type. */
const NAMED: Record<string, number> = {
  Backspace: 8, Tab: 9, Enter: 13, Shift: 16, Control: 17, Alt: 18, Escape: 27, PageUp: 33, PageDown: 34, End: 35, Home: 36,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46, Meta: 91,
  ...Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`F${index + 1}`, 112 + index])),
};
/** The keys of a US keyboard besides its letters: what each types alone and with Shift, its name and its code. */
const SYMBOLS: [string, string, number][] = [
  ...[')', '!', '@', '#', '$', '%', '^', '&', '*', '('].map((shifted, digit): [string, string, number] => [`${digit}${shifted}`, `Digit${digit}`, 48 + digit]),
  [' ', 'Space', 32], [';:', 'Semicolon', 186], ['=+', 'Equal', 187], [',<', 'Comma', 188], ['-_', 'Minus', 189], ['.>', 'Period', 190], ['/?', 'Slash', 191],
  ['`~', 'Backquote', 192], ['[{', 'BracketLeft', 219], ['\\|', 'Backslash', 220], [']}', 'BracketRight', 221], ['\'"', 'Quote', 222],
];
const MODIFIERS: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
/** Other names people and models use. */
const ALIASES: Record<string, string> = {
  ctrl: 'Control', cmd: 'Meta', command: 'Meta', option: 'Alt', return: 'Enter', esc: 'Escape', del: 'Delete', space: ' ', spacebar: ' ',
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', pgup: 'PageUp', pgdn: 'PageDown',
};
const BY_NAME = new Map(Object.keys(NAMED).map((name) => [name.toLowerCase(), name]));

function stroke(key: string): Stroke {
  if (key in NAMED) return { key, code: key, keyCode: NAMED[key]! };
  if (/^[a-z]$/i.test(key)) return { key, code: `Key${key.toUpperCase()}`, keyCode: key.toUpperCase().charCodeAt(0) };
  // A character no key of this layout types has no code. Sending its character code instead would press some other key: "." is Delete.
  const [, code = '', keyCode = 0] = SYMBOLS.find(([types]) => types.includes(key)) ?? [];
  return { key, code, keyCode };
}

/** The DevTools events for pressing a key and letting it go. `code` is the physical key, when it is known. */
export function press(key: string, modifiers = 0, code?: string): object[] {
  const known = stroke(key);
  // Ctrl or Cmd with a letter is a shortcut, not text.
  const text = key in NAMED || modifiers & 6 ? (key === 'Enter' ? '\r' : undefined) : key;
  const common = { key, code: code || known.code, modifiers, windowsVirtualKeyCode: known.keyCode, nativeVirtualKeyCode: known.keyCode };
  return [{ type: text ? 'keyDown' : 'rawKeyDown', ...common, ...(text && { text, unmodifiedText: text }) }, { type: 'keyUp', ...common }];
}

/** The events for text typed key by key. A line break is Enter. */
export const typing = (text: string): object[] =>
  [...text.replaceAll('\r\n', '\n')].flatMap((character) => press({ '\n': 'Enter', '\t': 'Tab' }[character] ?? character));

/** The events for a combination such as "Control+Shift+K", or undefined if it names a key there is not. */
export function combination(keys: string): object[] | undefined {
  // The last plus of "Control++" is the key itself.
  const parts = keys.split(/\+(?=.)/).map((part) => part.trim() || ' ');
  const names = parts.map((part) => ALIASES[part.toLowerCase()] ?? BY_NAME.get(part.toLowerCase()) ?? part);
  const last = names.pop()!;
  if (names.some((name) => !(name in MODIFIERS)) || (!(last in NAMED) && [...last].length !== 1)) return undefined;
  const modifiers = names.reduce((sum, name) => sum | MODIFIERS[name]!, 0);
  return press(modifiers & 8 && /^[a-z]$/.test(last) ? last.toUpperCase() : last, modifiers);
}
