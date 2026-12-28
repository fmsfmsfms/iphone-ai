// Decodes the iPhone's sound: AAC-ELD, 48 kHz stereo, 480 samples a frame.
// Browsers cannot play this format and Windows has no decoder for it. Only what
// this one format uses (ISO/IEC 14496-3): a channel pair, no error-resilience
// tools, no bandwidth replication.

import { SCALE_CODES, SPECTRUM_CODES, WINDOW } from './aac-eld-tables.js';

export const FRAME_SAMPLES = 480;
export const SAMPLE_RATE = 48000;

const BANDS = [0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44, 48, 52, 56, 64, 72, 80, 88, 96, 108, 120, 132, 144, 156, 172, 188, 212, 240, 272, 304, 336, 368, 400, 432, 480];
const BAND_COUNT = BANDS.length - 1;
const TNS_MAX_BANDS = 31;
const TNS_MAX_ORDER = 12;

const ZERO = 0;
const ESCAPE = 11;
const RESERVED = 12;
const NOISE = 13;
const INTENSITY_OUT = 14;
const INTENSITY_IN = 15;

class Bits {
  private at = 0;
  constructor(private readonly data: Buffer) {}
  bit(): number {
    const byte = this.data[this.at >> 3];
    if (byte === undefined) throw new Error('The sound frame ends early');
    return (byte >> (7 - (this.at++ & 7))) & 1;
  }
  read(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i += 1) v = (v << 1) | this.bit();
    return v;
  }
}

/** A code tree: child nodes by bit; a leaf holds −1 − value. */
class Codes {
  private readonly nodes: number[] = [0, 0];
  constructor(words: string) {
    words.split(' ').forEach((word, value) => {
      const code = Number.parseInt(word, 16);
      let node = 0;
      for (let i = 30 - Math.clz32(code); i >= 0; i -= 1) {
        const slot = node + ((code >> i) & 1);
        if (i === 0) this.nodes[slot] = -1 - value;
        else node = this.nodes[slot] ||= this.nodes.push(0, 0) - 2;
      }
    });
  }
  read(bits: Bits): number {
    let node = 0;
    do node = this.nodes[node + bits.bit()]!;
    while (node > 0);
    return -1 - node;
  }
}

const SPECTRUM = SPECTRUM_CODES.map((words) => new Codes(words));
const SCALE = new Codes(SCALE_CODES);
/** Values per dimension, and whether they carry their sign, for books 1 to 11. */
const SIZES = [3, 3, 3, 3, 9, 9, 8, 8, 13, 13, 17];
const isSigned = (book: number) => book === 1 || book === 2 || book === 5 || book === 6;

const window = new Float32Array(new Uint8Array(Buffer.from(WINDOW, 'base64')).buffer);
/** cos(π/480 · (m+½)(k+½)), one row for each k. */
const cosines = new Float32Array(FRAME_SAMPLES * FRAME_SAMPLES);
for (let k = 0; k < FRAME_SAMPLES; k += 1) for (let m = 0; m < FRAME_SAMPLES; m += 1) cosines[k * FRAME_SAMPLES + m] = Math.cos((Math.PI / FRAME_SAMPLES) * (m + 0.5) * (k + 0.5));

interface TnsFilter {
  length: number;
  order: number;
  backwards: boolean;
  coefficients: number[];
}

interface Channel {
  books: Uint8Array;
  scales: Float32Array;
  spectrum: Float32Array;
}

function readTns(bits: Bits): TnsFilter[] {
  const count = bits.read(2);
  const resolution = count ? bits.bit() : 0;
  return Array.from({ length: count }, () => {
    const length = bits.read(6);
    const order = bits.read(5);
    if (order > TNS_MAX_ORDER) throw new Error('Unexpected sound filter');
    const backwards = order > 0 && bits.bit() === 1;
    const width = order > 0 ? 3 + resolution - bits.bit() : 0;
    const coefficients = Array.from({ length: order }, () => {
      const raw = bits.read(width);
      const value = raw >= 1 << (width - 1) ? raw - (1 << width) : raw;
      const steps = 1 << (resolution + 2);
      return Math.sin((value * Math.PI) / 2 / (steps + (value >= 0 ? -0.5 : 0.5)));
    });
    return { length, order, backwards, coefficients };
  });
}

function applyTns(filters: TnsFilter[], bandLimit: number, x: Float32Array): void {
  let bottom = BAND_COUNT;
  for (const { length, order, backwards, coefficients } of filters) {
    const top = bottom;
    bottom = Math.max(0, top - length);
    if (order === 0) continue;
    const a = [1];
    for (let m = 1; m <= order; m += 1) {
      const reflection = coefficients[m - 1]!;
      const previous = a.slice();
      for (let i = 1; i < m; i += 1) a[i] = previous[i]! + reflection * previous[m - i]!;
      a[m] = reflection;
    }
    const start = BANDS[Math.min(bottom, bandLimit)]!;
    const end = BANDS[Math.min(top, bandLimit)]!;
    const step = backwards ? -1 : 1;
    let at = backwards ? end - 1 : start;
    for (let n = 0; n < end - start; n += 1, at += step) {
      let sum = x[at]!;
      for (let i = 1; i <= Math.min(order, n); i += 1) sum -= a[i]! * x[at - i * step]!;
      x[at] = sum;
    }
  }
}

function readChannel(bits: Bits, bands: number): Channel & { tns: TnsFilter[] } {
  const gain = bits.read(8);
  const books = new Uint8Array(BAND_COUNT);
  for (let band = 0; band < bands; ) {
    const book = bits.read(4);
    if (book === RESERVED) throw new Error('Unexpected sound code');
    let length = 0;
    let part: number;
    do length += part = bits.read(5);
    while (part === 31);
    if (length === 0 || band + length > bands) throw new Error('Unexpected sound section');
    books.fill(book, band, band + length);
    band += length;
  }

  const scales = new Float32Array(BAND_COUNT);
  let scale = gain;
  let position = 0;
  let noise = gain - 90;
  let firstNoise = true;
  for (let band = 0; band < bands; band += 1) {
    const book = books[band]!;
    if (book === ZERO) continue;
    if (book === NOISE) {
      noise += firstNoise ? bits.read(9) - 256 : SCALE.read(bits) - 60;
      firstNoise = false;
      scales[band] = 2 ** (noise / 4);
    } else if (book === INTENSITY_IN || book === INTENSITY_OUT) {
      position += SCALE.read(bits) - 60;
      scales[band] = 2 ** (-position / 4) * (book === INTENSITY_IN ? 1 : -1);
    } else {
      scale += SCALE.read(bits) - 60;
      scales[band] = 2 ** ((scale - 100) / 4);
    }
  }

  const tns = bits.bit() ? readTns(bits) : [];
  const spectrum = new Float32Array(FRAME_SAMPLES);
  for (let band = 0; band < bands; band += 1) {
    const book = books[band]!;
    const [start, end] = [BANDS[band]!, BANDS[band + 1]!];
    if (book === NOISE) {
      let energy = 0;
      for (let i = start; i < end; i += 1) {
        const value = Math.random() * 2 - 1;
        spectrum[i] = value;
        energy += value * value;
      }
      const factor = scales[band]! / Math.sqrt(energy || 1);
      for (let i = start; i < end; i += 1) spectrum[i]! *= factor;
    } else if (book > ZERO && book <= ESCAPE) readBand(bits, book, scales[band]!, spectrum, start, end);
  }
  return { books, scales, spectrum, tns };
}

function readBand(bits: Bits, book: number, scale: number, out: Float32Array, start: number, end: number): void {
  const codes = SPECTRUM[book - 1]!;
  const size = SIZES[book - 1]!;
  const signed = isSigned(book);
  const dimensions = book <= 4 ? 4 : 2;
  for (let i = start; i < end; i += dimensions) {
    let index = codes.read(bits);
    for (let d = dimensions - 1; d >= 0; d -= 1) {
      out[i + d] = (index % size) - (signed ? size >> 1 : 0);
      index = Math.floor(index / size);
    }
    if (!signed) for (let d = 0; d < dimensions; d += 1) if (out[i + d] && bits.bit()) out[i + d] = -out[i + d]!;
    for (let d = 0; d < dimensions; d += 1) {
      let value = Math.abs(out[i + d]!);
      if (value === 0) continue;
      if (book === ESCAPE && value === 16) {
        let extra = 4;
        while (bits.bit()) if (++extra > 12) throw new Error('Unexpected sound value');
        value = 2 ** extra + bits.read(extra);
      }
      out[i + d] = Math.sign(out[i + d]!) * value ** (4 / 3) * scale;
    }
  }
}

/** The end of the earlier frames that still sounds in the next ones. */
class Synthesis {
  private overlap = new Float32Array(window.length);
  private readonly wave = new Float32Array(FRAME_SAMPLES);

  run(spectrum: Float32Array, out: Float32Array): void {
    const { overlap, wave } = this;
    wave.fill(0);
    let silent = true;
    for (let k = 0; k < FRAME_SAMPLES; k += 1) {
      const amount = spectrum[k]!;
      if (amount === 0) continue;
      silent = false;
      const row = k * FRAME_SAMPLES;
      for (let m = 0; m < FRAME_SAMPLES; m += 1) wave[m]! += amount * cosines[row + m]!;
    }
    if (!silent) {
      // The transform repeats itself: mirrored after 480 samples, negated after 960.
      for (let n = 0; n < window.length; n += 1) {
        const m = (n + 1800) % 1920;
        const half = m % 960;
        const value = half < FRAME_SAMPLES ? wave[half]! : -wave[959 - half]!;
        overlap[n]! += window[n]! * (m < 960 ? value : -value);
      }
    }
    out.set(overlap.subarray(0, FRAME_SAMPLES));
    overlap.copyWithin(0, FRAME_SAMPLES);
    overlap.fill(0, window.length - FRAME_SAMPLES);
  }
}

export class EldDecoder {
  private readonly synthesis = [new Synthesis(), new Synthesis()];
  private readonly out = [new Float32Array(FRAME_SAMPLES), new Float32Array(FRAME_SAMPLES)] as const;

  /** One frame as [left, right], full scale ±1; the arrays are reused. A damaged frame throws. */
  decode(data: Buffer): readonly [Float32Array, Float32Array] {
    const bits = new Bits(data);
    const bands = bits.read(6);
    if (bands > BAND_COUNT) throw new Error('Unexpected sound frame');
    const mask = bits.read(2);
    if (mask === 3) throw new Error('Unexpected sound frame');
    const shared = Array.from({ length: bands }, () => (mask === 1 ? bits.bit() === 1 : mask === 2));
    const left = readChannel(bits, bands);
    const right = readChannel(bits, bands);

    for (let band = 0; band < bands; band += 1) {
      const book = right.books[band]!;
      const [start, end] = [BANDS[band]!, BANDS[band + 1]!];
      if (book === INTENSITY_IN || book === INTENSITY_OUT) {
        const factor = right.scales[band]! * (mask === 1 && shared[band] ? -1 : 1);
        for (let i = start; i < end; i += 1) right.spectrum[i] = left.spectrum[i]! * factor;
      } else if (shared[band] && book !== NOISE && left.books[band] !== NOISE) {
        for (let i = start; i < end; i += 1) {
          const [m, s] = [left.spectrum[i]!, right.spectrum[i]!];
          left.spectrum[i] = m + s;
          right.spectrum[i] = m - s;
        }
      }
    }
    [left, right].forEach((channel, i) => {
      applyTns(channel.tns, Math.min(bands, TNS_MAX_BANDS), channel.spectrum);
      this.synthesis[i]!.run(channel.spectrum, this.out[i]!);
    });
    return this.out;
  }
}
