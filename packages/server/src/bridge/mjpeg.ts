// WebDriverAgent's picture stream: an HTTP answer that never ends, with one
// JPEG after the other, each behind a small header that gives its length.

const MAX_HEADER_BYTES = 4096;
const MAX_JPEG_BYTES = 16 * 1024 * 1024;

export class JpegStreamParser {
  private chunks: Buffer[] = [];
  private size = 0;
  /** Bytes needed before it is worth looking again. */
  private needed = 1;

  /** Returns the JPEGs completed by this chunk. Throws when the data is no such stream. */
  push(chunk: Buffer): Buffer[] {
    this.chunks.push(chunk);
    this.size += chunk.length;
    const out: Buffer[] = [];
    if (this.size < this.needed) return out;
    let data = Buffer.concat(this.chunks, this.size);
    for (;;) {
      const head = /content-length:\s*(\d+)\r\n(?:[^\r\n]+\r\n)*\r\n/i.exec(data.subarray(0, MAX_HEADER_BYTES).toString('latin1'));
      if (!head) {
        if (data.length > MAX_HEADER_BYTES) throw new Error('not a picture stream');
        this.needed = data.length + 1;
        break;
      }
      const start = head.index + head[0].length;
      const length = Number(head[1]);
      if (length > MAX_JPEG_BYTES) throw new Error('picture too large');
      if (data.length < start + length) {
        this.needed = start + length;
        break;
      }
      out.push(data.subarray(start, start + length));
      data = data.subarray(start + length);
    }
    this.chunks = data.length ? [data] : [];
    this.size = data.length;
    return out;
  }
}

/** Size of a JPEG as it is shown, or null when it is not one. */
export function jpegSize(jpeg: Buffer): { width: number; height: number } | null {
  if (jpeg.length < 4 || jpeg.readUInt16BE(0) !== 0xffd8) return null;
  let sideways = false;
  for (let i = 2; i + 9 < jpeg.length; ) {
    if (jpeg[i] !== 0xff) return null;
    const marker = jpeg[i + 1]!;
    const length = jpeg.readUInt16BE(i + 2);
    if (length < 2) return null;
    if (marker === 0xe1) sideways ||= isSideways(jpeg.subarray(i + 4, i + 2 + length));
    // Start of frame; C4, C8 and CC are something else.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = jpeg.readUInt16BE(i + 5);
      const width = jpeg.readUInt16BE(i + 7);
      if (!width || !height) return null;
      return sideways ? { width: height, height: width } : { width, height };
    }
    i += 2 + length;
  }
  return null;
}

/** EXIF orientations 5–8: browsers turn such a picture by 90° when they show it. */
function isSideways(exif: Buffer): boolean {
  if (exif.length < 16 || exif.toString('latin1', 0, 6) !== 'Exif\0\0') return false;
  const tiff = exif.subarray(6);
  const little = tiff.toString('latin1', 0, 2) === 'II';
  const u16 = (at: number) => (at + 2 > tiff.length ? 0 : little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const directory = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  for (let n = 0; n < u16(directory); n += 1) {
    const entry = directory + 2 + n * 12;
    if (u16(entry) === 0x0112) return u16(entry + 8) >= 5 && u16(entry + 8) <= 8;
  }
  return false;
}
