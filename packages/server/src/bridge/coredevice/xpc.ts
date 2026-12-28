// The object format of Apple's RemoteXPC messages. Adapted from go-ios
// (ios/xpc/encoding.go), Copyright (c) 2019 danielpaulus, MIT License; see
// THIRD_PARTY_NOTICES.md.

const WRAPPER_MAGIC = 0x29b00b92;
const OBJECT_MAGIC = 0x42133742;
const BODY_VERSION = 5;
const WRAPPER_BYTES = 24;
const MAX_BODY_BYTES = 16 * 1024 * 1024;

const T = { null: 0x1000, bool: 0x2000, int64: 0x3000, uint64: 0x4000, double: 0x5000, date: 0x7000, data: 0x8000, string: 0x9000, uuid: 0xa000, array: 0xe000, dictionary: 0xf000 } as const;

export const FLAG = { always: 0x1, data: 0x100, wantsReply: 0x10000, initHandshake: 0x400000 } as const;

/** XPC tells signed from unsigned numbers; plain JavaScript numbers are sent as doubles. */
export class Int64 {
  constructor(readonly value: number) {}
}
export class Uint64 {
  constructor(readonly value: number) {}
}
export class Uuid {
  constructor(readonly value: string) {}
}
export const i64 = (n: number) => new Int64(n);
export const u64 = (n: number) => new Uint64(n);

export type XpcValue = null | boolean | number | string | Buffer | Int64 | Uint64 | Uuid | XpcValue[] | { [key: string]: XpcValue };
export type XpcDict = { [key: string]: XpcValue };
/** What is received: all numbers are plain numbers. */
export type XpcAnswer = null | boolean | number | string | Buffer | XpcAnswer[] | { [key: string]: XpcAnswer };

const word = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const pad = (length: number) => Buffer.alloc((4 - (length % 4)) % 4);
const text = (s: string) => {
  const b = Buffer.from(`${s}\0`, 'utf8');
  return Buffer.concat([b, pad(b.length)]);
};

function encode(value: XpcValue): Buffer {
  if (value === null) return word(T.null);
  if (typeof value === 'boolean') return Buffer.concat([word(T.bool), word(value ? 1 : 0)]);
  if (typeof value === 'number') {
    const b = Buffer.alloc(12);
    b.writeUInt32LE(T.double);
    b.writeDoubleLE(value, 4);
    return b;
  }
  if (value instanceof Int64 || value instanceof Uint64) {
    const b = Buffer.alloc(12);
    b.writeUInt32LE(value instanceof Int64 ? T.int64 : T.uint64);
    if (value instanceof Int64) b.writeBigInt64LE(BigInt(value.value), 4);
    else b.writeBigUInt64LE(BigInt(value.value), 4);
    return b;
  }
  if (typeof value === 'string') return Buffer.concat([word(T.string), word(Buffer.byteLength(value) + 1), text(value)]);
  if (value instanceof Uuid) return Buffer.concat([word(T.uuid), Buffer.from(value.value.replaceAll('-', ''), 'hex')]);
  if (Buffer.isBuffer(value)) return Buffer.concat([word(T.data), word(value.length), value, pad(value.length)]);
  const isArray = Array.isArray(value);
  const items = isArray ? value.map(encode) : Object.entries(value).map(([key, v]) => Buffer.concat([text(key), encode(v)]));
  const body = Buffer.concat([word(items.length), ...items]);
  // An array's length leaves out its own count field, a dictionary's does not.
  return Buffer.concat([word(isArray ? T.array : T.dictionary), word(isArray ? body.length - 4 : body.length), body]);
}

export function encodeMessage(flags: number, id: number, body: XpcDict | null): Buffer {
  const object = body && encode(body);
  const head = Buffer.alloc(WRAPPER_BYTES);
  head.writeUInt32LE(WRAPPER_MAGIC, 0);
  head.writeUInt32LE(flags, 4);
  head.writeBigUInt64LE(BigInt(object ? object.length + 8 : 0), 8);
  head.writeBigUInt64LE(BigInt(id), 16);
  return object ? Buffer.concat([head, word(OBJECT_MAGIC), word(BODY_VERSION), object]) : head;
}

function decode(b: Buffer, start: number): { value: XpcAnswer; end: number } {
  let at = start;
  const take = (n: number) => {
    if (n < 0 || at + n > b.length) throw new Error('XPC message ends early');
    at += n;
    return at - n;
  };
  const type = b.readUInt32LE(take(4));
  const string = () => {
    const from = at;
    const end = b.indexOf(0, from);
    if (end < 0) throw new Error('XPC string has no end');
    take(end + 1 - from + pad(end + 1 - from).length);
    return b.toString('utf8', from, end);
  };
  const done = (value: XpcAnswer) => ({ value, end: at });
  switch (type) {
    case T.null:
      return done(null);
    case T.bool:
      return done(b[take(4)] !== 0);
    case T.int64:
    case T.date:
      return done(Number(b.readBigInt64LE(take(8))));
    case T.uint64:
      return done(Number(b.readBigUInt64LE(take(8))));
    case T.double:
      return done(b.readDoubleLE(take(8)));
    case T.uuid:
      return done(b.toString('hex', take(16), at).replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-'));
    case T.data: {
      const length = b.readUInt32LE(take(4));
      const from = take(length);
      take(Math.min(pad(length).length, b.length - at));
      return done(b.subarray(from, from + length));
    }
    case T.string: {
      const length = b.readUInt32LE(take(4));
      const from = take(length);
      take(pad(length).length);
      return done(b.toString('utf8', from, from + length).replace(/\0+$/, ''));
    }
    case T.array:
    case T.dictionary: {
      take(4);
      const count = b.readUInt32LE(take(4));
      if (count > b.length - at) throw new Error('XPC count is too large');
      const list: XpcAnswer[] = [];
      const dict = Object.create(null) as { [key: string]: XpcAnswer };
      for (let i = 0; i < count; i += 1) {
        const key = type === T.dictionary ? string() : '';
        const item = decode(b, at);
        at = item.end;
        if (type === T.dictionary) dict[key] = item.value;
        else list.push(item.value);
      }
      return done(type === T.dictionary ? dict : list);
    }
    default:
      throw new Error(`Unknown XPC type 0x${type.toString(16)}`);
  }
}

export interface XpcMessage {
  flags: number;
  id: number;
  body: { [key: string]: XpcAnswer } | null;
}

/** Collects the bytes of one stream and returns the messages that are complete. */
export class XpcReader {
  private data = Buffer.alloc(0);

  push(chunk: Buffer): XpcMessage[] {
    this.data = Buffer.concat([this.data, chunk]);
    const out: XpcMessage[] = [];
    while (this.data.length >= WRAPPER_BYTES) {
      if (this.data.readUInt32LE(0) !== WRAPPER_MAGIC) throw new Error('Not an XPC message');
      const length = Number(this.data.readBigUInt64LE(8));
      if (length > MAX_BODY_BYTES) throw new Error('XPC message is too large');
      const end = WRAPPER_BYTES + length;
      if (this.data.length < end) break;
      let body: XpcMessage['body'] = null;
      if (length > 0) {
        if (length < 8 || this.data.readUInt32LE(WRAPPER_BYTES) !== OBJECT_MAGIC) throw new Error('Not an XPC object');
        const { value } = decode(this.data.subarray(0, end), WRAPPER_BYTES + 8);
        body = value !== null && typeof value === 'object' && !Array.isArray(value) && !Buffer.isBuffer(value) ? value : null;
      }
      out.push({ flags: this.data.readUInt32LE(4), id: Number(this.data.readBigUInt64LE(16)), body });
      this.data = this.data.subarray(end);
    }
    return out;
  }
}
