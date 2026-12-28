// The iPhone's live picture over USB — WINDOWS ONLY. Started by the app
// (device/live-capture.ts) in place of the macOS capture helper and speaks the
// same protocol on stdout, described there.
//
// WebDriverAgent sends its picture as a stream of JPEGs on a port of its own.
// This process only asks for that stream and for the pixel scale: it cannot
// touch the iPhone. Frames go to stdout and nowhere else. It ends when stdin
// closes or says stop, and with a 'no_window' error when there is no picture;
// the app then tries again.

import type { Socket } from 'node:net';

import { JpegStreamParser, jpegSize } from './mjpeg.js';
import { UsbError, UsbMux, usbmuxPort, type UsbDevice } from './usb.js';
import { wdaRequest } from './wda.js';

const MJPEG_PORT = 9100;
const ADDRESS_FLAG = '--usb';

function message(type: number, ...parts: Buffer[]): Buffer {
  const length = 1 + parts.reduce((sum, p) => sum + p.length, 0);
  const head = Buffer.alloc(5);
  head.writeUInt32BE(length, 0);
  head.writeUInt8(type, 4);
  return Buffer.concat([head, ...parts]);
}

const say = (status: Record<string, unknown>) => process.stdout.write(message(1, Buffer.from(JSON.stringify(status))));

function fail(text: string): void {
  process.exitCode = 1;
  process.stdout.write(message(1, Buffer.from(JSON.stringify({ event: 'error', code: 'no_window', message: text }))), () => process.exit(1));
}

async function onlyPhone(usb: UsbMux): Promise<UsbDevice> {
  const phones: UsbDevice[] = [];
  for (const device of await usb.listDevices()) if (await usb.deviceInfo(device).catch(() => null)) phones.push(device);
  if (phones.length !== 1) throw new Error(phones.length ? 'More than one iPhone is connected by USB.' : 'No iPhone is connected by USB.');
  return phones[0]!;
}

/** Pixels per point of the display in use. */
async function pixelScale(usb: UsbMux, device: UsbDevice): Promise<number> {
  const { value } = await wdaRequest(usb, device, 'GET', '/wda/screens', null, 5000);
  const scale = (Array.isArray(value) ? (value as { isMain?: unknown; scale?: unknown }[]) : []).find((s) => s?.isMain === true)?.scale;
  if (typeof scale !== 'number' || !(scale > 0)) throw new Error('WebDriverAgent did not report the screen.');
  return scale;
}

async function main(): Promise<void> {
  const at = process.argv.indexOf(ADDRESS_FLAG);
  const usb = new UsbMux(usbmuxPort(at > 0 ? process.argv[at + 1] : undefined));
  say({ event: 'waiting' });
  const device = await onlyPhone(usb);
  const scale = await pixelScale(usb, device);
  const socket: Socket = await usb.connect(device, MJPEG_PORT);
  socket.on('error', () => undefined);
  socket.on('close', () => fail('The live picture from the iPhone ended.'));
  socket.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
  say({ event: 'started' });

  const parser = new JpegStreamParser();
  let seq = 0;
  let shape = '';
  socket.on('data', (chunk: Buffer) => {
    let frames: Buffer[];
    try {
      frames = parser.push(chunk);
    } catch {
      socket.destroy();
      return;
    }
    // Only the newest: a late picture is worth nothing, and one the app has not
    // taken yet must not pile up behind it.
    const jpeg = frames.at(-1);
    const size = jpeg && jpegSize(jpeg);
    if (!jpeg || !size || process.stdout.writableNeedDrain) return;
    const points = { ptW: Math.round(size.width / scale), ptH: Math.round(size.height / scale), pxW: size.width, pxH: size.height };
    if (shape !== `${size.width}x${size.height}`) {
      shape = `${size.width}x${size.height}`;
      say({ event: 'window', ...points });
    }
    // The stream has no capture times; this is when the picture arrived.
    const header = Buffer.from(JSON.stringify({ seq: ++seq, ts: Date.now(), ...points }));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(header.length);
    process.stdout.write(message(2, length, header, jpeg));
  });
}

let commands = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (text: string) => {
  commands = (commands + text).slice(-1000);
  if (/"cmd"\s*:\s*"stop"/.test(commands)) process.exit(0);
});
process.stdin.on('end', () => process.exit(0));
process.stdin.on('error', () => process.exit(0));
process.stdout.on('error', () => process.exit(0));

main().catch((err: unknown) => {
  fail(err instanceof UsbError && err.code === 'refused' ? 'WebDriverAgent is not running on the iPhone.' : err instanceof Error ? err.message : 'The live picture could not be started.');
});
