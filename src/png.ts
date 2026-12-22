import { crc32, deflateSync, inflateSync } from 'node:zlib';

/** A picture as rows of red, green and blue, a byte each. */
export type Pixels = { width: number; height: number; data: Uint8Array };
export type Region = { x: number; y: number; width: number; height: number };
/** What differs between two pictures: the box around it, and the blocks of `BLOCK` by `BLOCK` pixels it touches. */
export type Difference = { box: Region; blocks: Set<number> };

const SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const BLOCK = 16;
/** Smaller steps in one colour are rounding, which no eye sees. */
const VISIBLE = 12;
/** A text cursor is this wide at most. */
const CARET = 3;
/** And no cursor is shorter than this. A comma that was a full stop is, and it changes a price. */
const CARET_HEIGHT = 8;

/** Reads the kind of PNG Chromium writes for a screenshot: eight bits a colour, not interlaced. */
export function decodePng(file: Buffer): Pixels {
  let width = 0;
  let height = 0;
  let channels = 0;
  const parts: Buffer[] = [];
  for (let at = SIGNATURE.length; at + 12 <= file.length; at += file.readUInt32BE(at) + 12) {
    const type = file.toString('latin1', at + 4, at + 8);
    const body = file.subarray(at + 8, at + 8 + file.readUInt32BE(at));
    if (type === 'IDAT') parts.push(body);
    if (type !== 'IHDR') continue;
    width = body.readUInt32BE(0);
    height = body.readUInt32BE(4);
    channels = { 2: 3, 6: 4 }[body[9]!] ?? 0;
    if (body[8] !== 8 || body[12] !== 0) channels = 0;
  }
  if (!channels) throw new Error('This is not a picture Vantage can read.');
  const raw = inflateSync(Buffer.concat(parts));
  const stride = width * channels;
  const data = new Uint8Array(width * height * 3);
  let above = new Uint8Array(stride);
  let row = new Uint8Array(stride);
  for (let y = 0, from = 0, to = 0; y < height; y++) {
    const filter = raw[from++]!;
    for (let i = 0; i < stride; i++) {
      const left = i < channels ? 0 : row[i - channels]!;
      const up = above[i]!;
      let guess = 0;
      if (filter === 1) guess = left;
      else if (filter === 2) guess = up;
      else if (filter === 3) guess = (left + up) >> 1;
      else if (filter === 4) {
        const corner = i < channels ? 0 : above[i - channels]!;
        const [a, b, c] = [Math.abs(up - corner), Math.abs(left - corner), Math.abs(left + up - 2 * corner)];
        guess = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      row[i] = raw[from++]! + guess;
    }
    for (let i = 0; i < stride; i += channels, to += 3) {
      data[to] = row[i]!;
      data[to + 1] = row[i + 1]!;
      data[to + 2] = row[i + 2]!;
    }
    [above, row] = [row, above];
  }
  return { width, height, data };
}

export function encodePng({ width, height, data }: Pixels): Buffer {
  const chunk = (type: string, body: Buffer) => {
    const named = Buffer.concat([Buffer.from(type, 'latin1'), body]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(body.length);
    sum.writeUInt32BE(crc32(named));
    return Buffer.concat([size, named, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const [from, to] = [y * stride, y * (stride + 1)];
    // Each byte as its distance from the pixel to the left, which packs far smaller than the colours themselves.
    raw[to] = 1;
    for (let i = 0; i < stride; i++) raw[to + 1 + i] = data[from + i]! - (i < 3 ? 0 : data[from + i - 3]!);
  }
  return Buffer.concat([SIGNATURE, chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** A part of a picture, `scale` times as large, with the steps between its pixels smoothed. */
export function enlarge({ width, data }: Pixels, region: Region, scale: number): Pixels {
  const wide = Math.round(region.width * scale);
  const high = Math.round(region.height * scale);
  const out = new Uint8Array(wide * high * 3);
  /** The two source rows or columns a new one lies between, and how far it is towards the second. */
  const between = (at: number, size: number) => {
    const exact = Math.min(Math.max((at + 0.5) / scale - 0.5, 0), size - 1);
    const first = Math.floor(exact);
    return [first, Math.min(first + 1, size - 1), exact - first] as const;
  };
  for (let y = 0, to = 0; y < high; y++) {
    const [top, bottom, down] = between(y, region.height);
    for (let x = 0; x < wide; x++) {
      const [left, right, across] = between(x, region.width);
      const at = (row: number, column: number) => ((region.y + row) * width + region.x + column) * 3;
      const [a, b, c, d] = [at(top, left), at(top, right), at(bottom, left), at(bottom, right)];
      for (let i = 0; i < 3; i++) {
        const upper = data[a + i]! * (1 - across) + data[b + i]! * across;
        const lower = data[c + i]! * (1 - across) + data[d + i]! * across;
        out[to++] = upper * (1 - down) + lower * down;
      }
    }
  }
  return { width: wide, height: high, data: out };
}

/**
 * What a person would see change from `a` to `b`, inside `within` and leaving out the blocks in `skip`. A change
 * shaped like a text cursor is that cursor blinking, so it does not count. The two pictures have the same size.
 */
export function difference(a: Pixels, b: Pixels, within: Region = { x: 0, y: 0, width: a.width, height: a.height }, skip?: Set<number>): Difference | undefined {
  const blocks = new Set<number>();
  const across = Math.ceil(a.width / BLOCK);
  let [left, top, right, bottom] = [Infinity, Infinity, -1, -1];
  for (let y = Math.max(within.y, 0); y < Math.min(within.y + within.height, a.height); y++) {
    for (let x = Math.max(within.x, 0); x < Math.min(within.x + within.width, a.width); x++) {
      const i = (y * a.width + x) * 3;
      if (Math.abs(a.data[i]! - b.data[i]!) <= VISIBLE && Math.abs(a.data[i + 1]! - b.data[i + 1]!) <= VISIBLE && Math.abs(a.data[i + 2]! - b.data[i + 2]!) <= VISIBLE) continue;
      const block = Math.floor(y / BLOCK) * across + Math.floor(x / BLOCK);
      if (skip?.has(block)) continue;
      blocks.add(block);
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = y;
    }
  }
  // Cut off by the edge of what is compared, a cursor may look as short as a comma.
  const tall = bottom - top + 1 >= CARET_HEIGHT || top <= within.y || bottom >= within.y + within.height - 1;
  return right < 0 || (right - left < CARET && tall) ? undefined : { box: { x: left, y: top, width: right - left + 1, height: bottom - top + 1 }, blocks };
}
