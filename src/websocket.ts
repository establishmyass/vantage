import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

/**
 * The server end of a WebSocket (RFC 6455), as small as the spec allows: whole messages as text, ping, close, and no
 * extensions. Hang it on a `node:http` server's `upgrade` event. Node ships the client end as the global WebSocket.
 */

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
/** Far above any DevTools message, so a broken client cannot fill memory. */
const MAX_MESSAGE = 256 * 1024 * 1024;

export class Peer extends EventEmitter<{ message: [string]; close: [] }> {
  #socket: Duplex;
  #chunks: Buffer[] = [];
  #have = 0;
  #need = 2;
  #parts: Buffer[] = [];
  #size = 0;
  #closed = false;

  constructor(socket: Duplex, head: Buffer) {
    super();
    this.#socket = socket;
    socket.on('data', (chunk: Buffer) => this.#read(chunk));
    socket.on('error', () => socket.destroy());
    socket.on('close', () => this.#end());
    if (head.length) this.#read(head);
  }

  send(text: string): void {
    this.#frame(0x1, Buffer.from(text));
  }

  close(code = 1000): void {
    if (this.#closed) return;
    const status = Buffer.alloc(2);
    status.writeUInt16BE(code);
    this.#frame(0x8, status);
    this.#socket.end();
    this.#end();
  }

  #end(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.emit('close');
  }

  #frame(opcode: number, payload: Buffer): void {
    if (this.#closed) return;
    const length = payload.length;
    const header = Buffer.alloc(length < 126 ? 2 : length < 65_536 ? 4 : 10);
    header[0] = 0x80 | opcode;
    if (length < 126) header[1] = length;
    else if (length < 65_536) {
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    this.#socket.write(Buffer.concat([header, payload]));
  }

  /** Frames can span reads, and a read can hold several frames. Bytes are only joined once a whole frame is there. */
  #read(chunk: Buffer): void {
    this.#chunks.push(chunk);
    this.#have += chunk.length;
    while (!this.#closed && this.#have >= this.#need) {
      const bytes = this.#chunks.length === 1 ? this.#chunks[0]! : Buffer.concat(this.#chunks);
      this.#chunks = [bytes];
      const short = bytes[1]! & 0x7f;
      const start = short === 126 ? 4 : short === 127 ? 10 : 2;
      if (bytes.length < start + 4) {
        this.#need = start + 4;
        return;
      }
      const length = short === 126 ? bytes.readUInt16BE(2) : short === 127 ? Number(bytes.readBigUInt64BE(2)) : short;
      // Clients must mask, and without extensions the reserved bits stay clear.
      if (!(bytes[1]! & 0x80) || bytes[0]! & 0x70) return this.close(1002);
      if (this.#size + length > MAX_MESSAGE) return this.close(1009);
      const end = start + 4 + length;
      if (bytes.length < end) {
        this.#need = end;
        return;
      }
      const payload = Buffer.from(bytes.subarray(start + 4, end));
      for (let i = 0; i < payload.length; i++) payload[i]! ^= bytes[start + (i & 3)]!;
      this.#chunks = bytes.length > end ? [bytes.subarray(end)] : [];
      this.#have = bytes.length - end;
      this.#need = 2;
      this.#handle(bytes[0]! & 0x0f, !!(bytes[0]! & 0x80), payload);
    }
  }

  #handle(opcode: number, fin: boolean, payload: Buffer): void {
    if (opcode === 0x8) return this.close(payload.length >= 2 ? payload.readUInt16BE(0) : 1000);
    if (opcode === 0x9) return this.#frame(0xa, payload);
    if (opcode === 0xa) return;
    if ((opcode === 0x0) !== this.#parts.length > 0) return this.close(1002);
    this.#parts.push(payload);
    this.#size += payload.length;
    if (!fin) return;
    const message = Buffer.concat(this.#parts).toString();
    this.#parts = [];
    this.#size = 0;
    this.emit('message', message);
  }
}

/** Completes the handshake of an `upgrade` request. Anything that is not a WebSocket handshake gets a 400. */
export function accept(request: IncomingMessage, socket: Duplex, head: Buffer): Peer | undefined {
  const key = request.headers['sec-websocket-key'];
  if (request.headers.upgrade?.toLowerCase() !== 'websocket' || typeof key !== 'string' || request.headers['sec-websocket-version'] !== '13') {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return undefined;
  }
  const digest = createHash('sha1').update(key + GUID).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${digest}\r\n\r\n`);
  return new Peer(socket, head);
}
