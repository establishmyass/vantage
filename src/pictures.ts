import type { ModelMessage, Picture, ToolResult } from './types.ts';

/**
 * What a model can be shown. A picture that a vendor turns down would block its chat for good, because history is
 * never changed, so a tool's pictures are checked before they join it. Sizes count base64, as the requests do.
 */
const MAX_SIZE = 5_000_000;
/** Anthropic takes no larger ones once a request holds more than 20. */
const MAX_SIDE = 3000;
/** What one turn may add. */
const TURN = { size: 8_000_000, count: 16 };
/** When a history is summarised. With one more turn it stays below 32 MB and 100 pictures, which every vendor takes. */
const FULL = { size: 18_000_000, count: 80 };

type Found = { mediaType: string; width: number; height: number };

/** The kind and size of a picture as its own bytes tell it, or undefined if it is none that models take, or is cut off. */
export function inspect(bytes: Buffer): Found | undefined {
  const found = header(bytes);
  const whole = found?.mediaType === 'image/png' ? bytes.includes('IEND') : found?.mediaType === 'image/webp' ? bytes.length >= bytes.readUInt32LE(4) + 8 : true;
  return found?.width && found.height && whole ? found : undefined;
}

function header(bytes: Buffer): Found | undefined {
  const name = (from: number, to: number) => bytes.toString('latin1', from, to);
  try {
    if (name(1, 4) === 'PNG') return { mediaType: 'image/png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    if (name(0, 4) === 'GIF8') return { mediaType: 'image/gif', width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
    if (name(0, 4) === 'RIFF' && name(8, 12) === 'WEBP') {
      const mediaType = 'image/webp';
      if (name(12, 16) === 'VP8X') return { mediaType, width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
      if (name(12, 16) === 'VP8L') return { mediaType, width: (bytes.readUInt32LE(21) & 0x3fff) + 1, height: ((bytes.readUInt32LE(21) >> 14) & 0x3fff) + 1 };
      return { mediaType, width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
    }
    if (bytes.readUInt16BE(0) !== 0xffd8) return undefined;
    // A JPEG is a row of segments, and the one that starts the frame holds the size.
    for (let at = 2; bytes[at] === 0xff; at += 2 + bytes.readUInt16BE(at + 2)) {
      const kind = bytes[at + 1]!;
      if (kind >= 0xc0 && kind <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(kind)) return { mediaType: 'image/jpeg', width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
    }
  } catch {
    // It ends before its size.
  }
  return undefined;
}

/** Keeps the pictures a model can be shown, up to what one turn may add. For one left out, the text says so. */
export function fitPictures(results: ToolResult[]): ToolResult[] {
  let size = 0;
  let count = 0;
  return results.map(({ images, ...result }) => {
    if (!images?.length) return result;
    const kept: Picture[] = [];
    const notes = images.flatMap(({ data }) => {
      const bytes = Buffer.from(data, 'base64');
      const found = inspect(bytes);
      const picture = bytes.toString('base64');
      const problem = !found ? 'it is not a whole PNG, JPEG, GIF or WebP'
        : picture.length > MAX_SIZE ? 'its file is too large'
        : Math.max(found.width, found.height) > MAX_SIDE ? `at ${found.width} by ${found.height} pixels it is too large`
        : count >= TURN.count || size + picture.length > TURN.size ? 'too many came at once'
        : undefined;
      if (problem) return [`[A picture was left out: ${problem}.]`];
      size += picture.length;
      count++;
      // Its own bytes say what it is. A vendor turns down one that calls itself something else.
      kept.push({ mediaType: found!.mediaType, data: picture });
      return [];
    });
    return { ...result, text: [result.text, ...new Set(notes)].join('\n'), ...(kept.length && { images: kept }) };
  });
}

/** Whether a history holds so many pictures that it needs a summary, however few tokens they are. */
export function fullOfPictures(messages: ModelMessage[]): boolean {
  const pictures = messages.flatMap((message) => (message.role === 'user' ? message.content : []))
    .flatMap((block) => (block.type === 'image' ? [block] : block.type === 'tool_result' ? block.images ?? [] : []));
  return pictures.length >= FULL.count || pictures.reduce((sum, { data }) => sum + data.length, 0) >= FULL.size;
}

/** The same history for a model that cannot see. */
export const inWordsOnly = (messages: ModelMessage[]): ModelMessage[] => messages.map((message) => (message.role === 'assistant' ? message : {
  ...message,
  content: message.content.map((block) => {
    if (block.type === 'image' && !block.path) return { type: 'context', text: '[A picture belongs here, but you cannot see pictures.]' };
    if (block.type === 'image') return { type: 'context', text: `The user attached a picture, which you cannot see. It is in the workspace at ${block.path}.` };
    if (block.type !== 'tool_result' || !block.images?.length) return block;
    const { images: _, ...result } = block;
    return { ...result, text: `${result.text}\n[A picture came with this, but you cannot see pictures. Work from text instead.]` };
  }),
}));

/** Takes the pictures out of what an agent reports about a call, in MCP's form and Anthropic's, so that their bytes never pass for text. */
export function takePictures(value: unknown, found: Picture[]): unknown {
  if (Array.isArray(value)) return value.map((item) => takePictures(item, found));
  if (!value || typeof value !== 'object') return value;
  const { type, data, mimeType, source } = value as { type?: unknown; data?: unknown; mimeType?: unknown; source?: { data?: unknown; media_type?: unknown } };
  const bytes = data ?? source?.data;
  if (type === 'image' && typeof bytes === 'string') {
    found.push({ mediaType: String(mimeType ?? source?.media_type), data: bytes });
    return '[picture]';
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, takePictures(item, found)]));
}
