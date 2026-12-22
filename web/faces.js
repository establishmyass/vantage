// The bots' faces. One flat shape in one colour with two eyes, and the eyes tell how the bot is doing: they blink when
// it has nothing to do, look about while it works, open wide when it waits for you, and close when all is quiet.

/** Each shape is a path in a square of 100, how far its corners are rounded, and where its eyes sit. */
const SHAPES = {
  // The mark: a V cut into the top of a round head leaves two ears.
  vee: ['M22 20 50 44 78 20V60C78 76 66 84 50 84S22 76 22 60Z', 18, 50, 59],
  drop: ['M50 7C57 7 61 13 65 21 74 38 89 47 89 65 89 83 71 93 50 93S11 83 11 65C11 47 26 38 35 21 39 13 43 7 50 7Z', 0, 50, 58],
  pebble: ['M17 34C28 13 60 6 79 23 98 41 94 73 72 85 48 98 18 88 10 65 7 54 11 44 17 34Z', 0, 54, 46],
  arch: ['M18 54C18 32 32 18 50 18S82 32 82 54V82H18Z', 16, 50, 48],
  clover: ['M50 20A23 23 0 1 1 80 50 23 23 0 1 1 50 80 23 23 0 1 1 20 50 23 23 0 1 1 50 20Z', 0, 50, 48],
  bean: ['M10 45C10 21 32 9 51 18 62 24 69 26 77 20 91 14 98 42 91 62 81 88 46 97 25 80 14 71 10 59 10 45Z', 0, 46, 50],
  gem: ['M50 20 77 36V64L50 80 23 64V36Z', 24, 50, 48],
  star: ['M50 17 60 38 83 41 66 57 70 80 50 69 30 80 34 57 17 41 40 38Z', 20, 50, 53],
};
const COLOURS = { coral: '#ff6a55', amber: '#ffab2e', leaf: '#5fc46b', teal: '#17bfa6', sky: '#3f9dff', violet: '#a283ff', pink: '#ff6fae', sand: '#c08a55' };

const svg = (tag, attributes) => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
};

const hash = (text) => [...text].reduce((sum, char) => Math.imul(sum ^ char.charCodeAt(0), 16777619) >>> 0, 2166136261);

/** The first bot wears the mark, in ink. The others get a shape and a colour from their id, and none is used twice until all are. */
export function looksOf(bots) {
  const [shapes, colours] = [Object.keys(SHAPES).slice(1), Object.keys(COLOURS)];
  const used = { shape: [], colour: [] };
  const pick = (kind, names, seed) => {
    const round = used[kind].slice(Math.floor(used[kind].length / names.length) * names.length);
    const free = names.filter((name) => !round.includes(name));
    const name = free[seed % free.length];
    used[kind].push(name);
    return name;
  };
  return new Map(bots.map(({ id }, index) => [id, index === 0 ? MARK
    : { shape: pick('shape', shapes, hash(id)), tilt: (hash(`${id}-`) % 25) - 12, colour: COLOURS[pick('colour', colours, hash(`${id}.`))] }]));
}
export const MARK = { shape: 'vee', colour: 'currentColor' };

/** Draws a face. `mood` is idle, working, waiting or asleep, and can be changed later through data-mood. */
export function face({ shape, colour, tilt = 0 }, size, mood = 'idle') {
  const [path, round, x, y] = SHAPES[shape];
  const node = svg('svg', { class: 'face', viewBox: '0 0 100 100', width: size, height: size, 'aria-hidden': 'true', 'data-mood': mood });
  const eyes = svg('g', { class: 'eyes' });
  for (const side of [-1, 1]) eyes.append(svg('rect', { x: x + side * 11 - 4.5, y: y - 10, width: 9, height: 20, rx: 4.5 }));
  const head = svg('g', { transform: `rotate(${tilt} 50 50)` });
  head.append(svg('path', { d: path, fill: colour, stroke: colour, 'stroke-width': round, 'stroke-linejoin': 'round' }), eyes);
  node.append(head);
  return node;
}
