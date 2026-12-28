// Puts the iPhone's H.265 packets (RFC 7798) back together into whole pictures.

const START = Buffer.from([0, 0, 0, 1]);
const VPS = 32;
const SPS = 33;
const PPS = 34;
const AGGREGATE = 48;
const FRAGMENT = 49;
/** Pictures that can be decoded without an earlier one. */
const isKeyType = (type: number) => type >= 16 && type <= 21;
/** The iPhone ends every slice with this many bytes of its own; not all decoders accept them. */
const TRAILER_BYTES = 10;
const MAX_PICTURE_BYTES = 16 * 1024 * 1024;

export interface Picture {
  data: Buffer;
  key: boolean;
}

/** Removes the trailer, counted without the 03 bytes that H.265 inserts after two zeros. */
export function withoutTrailer(nal: Buffer): Buffer {
  const from = Math.max(2, nal.length - 3 * TRAILER_BYTES);
  const real: number[] = [];
  let zeros = 0;
  for (let i = from; i < nal.length; i += 1) {
    if (zeros >= 2 && nal[i] === 3) {
      zeros = 0;
      continue;
    }
    zeros = nal[i] === 0 ? zeros + 1 : 0;
    real.push(i);
  }
  let end = real.length - TRAILER_BYTES;
  // Slice data ends with a 1 bit and zeros in its last byte, never with a zero byte.
  while (end > 0 && nal[real[end - 1]!] === 0) end -= 1;
  return end > 0 ? nal.subarray(0, real[end - 1]! + 1) : nal;
}

export class HevcAssembler {
  private parts: Buffer[] = [];
  private fragment: Buffer[] | null = null;
  private size = 0;
  private expected: number | null = null;
  /** Something is missing: nothing can be shown until the next key picture. */
  private broken = true;
  private key = false;
  private headers: Buffer | null = null;
  /** For the browser's decoder, for example `hev1.1.6.L150.B0`. */
  codec: string | null = null;

  /** True while a key picture is needed to go on. */
  get needsKey(): boolean {
    return this.broken;
  }

  push(sequence: number, marker: boolean, payload: Buffer): Picture | null {
    if (this.expected !== null && sequence !== this.expected) this.fail();
    this.expected = (sequence + 1) & 0xffff;
    if (payload.length < 3) return null;
    const type = (payload[0]! >> 1) & 63;
    if (type === AGGREGATE) {
      for (let at = 2; at + 2 <= payload.length; ) {
        const length = payload.readUInt16BE(at);
        at += 2;
        if (length < 2 || at + length > payload.length) break;
        this.add(payload.subarray(at, at + length));
        at += length;
      }
    } else if (type === FRAGMENT) {
      const head = payload[2]!;
      if (head & 0x80) this.fragment = [Buffer.from([(payload[0]! & 0x81) | ((head & 63) << 1), payload[1]!])];
      this.fragment?.push(payload.subarray(3));
      this.size += payload.length;
      if (this.size > MAX_PICTURE_BYTES) this.fail();
      if (head & 0x40 && this.fragment) {
        this.add(Buffer.concat(this.fragment));
        this.fragment = null;
      }
    } else {
      this.add(payload);
    }
    if (!marker) return null;
    const { parts, key } = this;
    this.reset();
    if (parts.length === 0) return null;
    if (key) this.broken = false;
    return this.broken ? null : { data: Buffer.concat(parts), key };
  }

  private add(nal: Buffer): void {
    const type = (nal[0]! >> 1) & 63;
    if (type === SPS) this.codec = codecName(nal) ?? this.codec;
    if (type === VPS || type === SPS || type === PPS) this.headers = type === VPS || !this.headers ? Buffer.concat([START, nal]) : Buffer.concat([this.headers, START, nal]);
    if (isKeyType(type)) this.key = true;
    this.parts.push(START, type < 32 ? withoutTrailer(nal) : nal);
  }

  private fail(): void {
    this.reset();
    this.broken = true;
  }

  private reset(): void {
    this.parts = [];
    this.fragment = null;
    this.size = 0;
    this.key = false;
  }
}

/** The codec string of ISO/IEC 14496-15 for a sequence parameter set. */
export function codecName(sps: Buffer): string | null {
  const raw: number[] = [];
  for (let i = 2, zeros = 0; i < sps.length && raw.length < 13; i += 1) {
    const byte = sps[i]!;
    if (zeros >= 2 && byte === 3) {
      zeros = 0;
      continue;
    }
    zeros = byte === 0 ? zeros + 1 : 0;
    raw.push(byte);
  }
  if (raw.length < 13) return null;
  const [, profile, c0, c1, c2, c3, ...rest] = raw as [number, number, number, number, number, number, ...number[]];
  let compatibility = 0;
  for (let i = 0, bits = ((c0 << 24) | (c1 << 16) | (c2 << 8) | c3) >>> 0; i < 32; i += 1) if ((bits >>> i) & 1) compatibility += 2 ** (31 - i);
  const constraints = rest.slice(0, 6);
  while (constraints.length && constraints.at(-1) === 0) constraints.pop();
  const space = ['', 'A', 'B', 'C'][profile >> 6];
  return [`hev1.${space}${profile & 31}`, compatibility.toString(16).toUpperCase(), `${profile & 32 ? 'H' : 'L'}${rest[6]}`, ...constraints.map((b) => b.toString(16).toUpperCase())].join('.');
}
