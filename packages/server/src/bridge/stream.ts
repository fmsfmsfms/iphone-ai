// The iPhone's live picture and sound over USB — WINDOWS ONLY. Started by the
// app (device/live-capture.ts) in place of the macOS capture helper; it speaks
// the same protocol on stdout, described there, with two messages more: H.265
// pictures and sound.
//
// Two sources for the picture:
//  • the iPhone's own screen stream (coredevice/, iOS 27 and later): every
//    picture, as H.265 video;
//  • WebDriverAgent's stream of JPEGs, about six a second: for older iPhones,
//    for a viewer that cannot play H.265, and while the iPhone is held sideways
//    or refuses the first one (it does while an app uses the camera).
//
// It also puts the user's finger on the screen while the iPhone's own video runs
// (coredevice/touch.ts), but only as the app tells it on stdin: the app has
// checked before that this is allowed (device/live-touch.ts). Pictures and sound
// go to stdout and nowhere else. It ends when stdin closes or says stop, and with
// a 'no_window' error when there is no picture; the app then tries again.

import type { Socket } from 'node:net';

import type { ControlRequest } from './coredevice/control.js';
import { PhoneMedia, type Screen } from './coredevice/media.js';
import { JpegStreamParser, jpegSize } from './mjpeg.js';
import { UsbError, UsbMux, usbmuxPort, type UsbDevice } from './usb.js';
import { wdaRequest } from './wda.js';

const MJPEG_PORT = 9100;
const ADDRESS_FLAG = '--usb';
const MEDIA_FLAG = '--media';
const CHECK_MS = 1000;
/** After the iPhone refused its own stream, or the tunnel failed. */
const RETRY_MS = 5000;
const STOP_MS = 1500;

/** What the app wants now: {"cmd":"media","picture":…,"sound":…}. */
interface Wanted {
  picture: 'video' | 'jpeg' | 'none';
  sound: boolean;
}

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

function readWanted(value: unknown): Wanted | null {
  const { picture, sound } = (value ?? {}) as Partial<Wanted>;
  return picture === 'video' || picture === 'jpeg' || picture === 'none' ? { picture, sound: sound === true } : null;
}

class LiveStream {
  private wanted: Wanted;
  private media: PhoneMedia | null = null;
  /** The iPhone's own streams are not tried again before these times. */
  private retryAt = { tunnel: 0, video: 0, audio: 0 };
  private screen: Screen | null = null;
  private jpegs: Socket | null = null;
  private seq = 0;
  private shape = '';
  private wake: () => void = () => undefined;
  private pending = false;
  private stopped = false;

  constructor(
    private readonly usb: UsbMux,
    private readonly device: UsbDevice,
    wanted: Wanted,
  ) {
    this.wanted = wanted;
  }

  want(wanted: Wanted): void {
    this.wanted = wanted;
    this.check();
  }

  requestKeyPicture(): void {
    this.media?.requestKeyPicture();
  }

  touch({ phase, x, y }: { phase?: unknown; x?: unknown; y?: unknown }): void {
    if ((phase === 'down' || phase === 'move' || phase === 'up') && Number.isFinite(x) && Number.isFinite(y)) this.media?.sendTouch(phase, { x: x as number, y: y as number });
  }

  /** Answers with a status message; `ok: null` when the iPhone's own services are not in use. */
  async control(id: unknown, request: ControlRequest): Promise<void> {
    const outcome = await (this.media?.control(request) ?? Promise.resolve(null)).catch(() => ({ ok: false, text: 'The connection to the iPhone was lost.' }));
    say({ event: 'control', id, ok: outcome?.ok ?? null, ...(outcome ? { message: outcome.text } : {}) });
  }

  private check(): void {
    this.pending = true;
    this.wake();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.jpegs?.destroy();
    await this.media?.close();
  }

  async run(): Promise<void> {
    while (!this.stopped) {
      this.pending = false;
      await this.step();
      if (this.pending || this.stopped) continue;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, CHECK_MS);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  }

  private async step(): Promise<void> {
    const { picture, sound } = this.wanted;
    if (picture === 'video' || sound) await this.openMedia();
    const media = this.media;
    let video = false;
    if (media) {
      // One request at a time: they are answered in the order they were sent.
      const screen = await media.screen().catch(() => this.screen);
      if (media.isRunning('audio') && !sound) await media.stopAll();
      video = picture === 'video' && screen?.upright === true;
      if (media.isRunning('video') && (!video || screen?.displayId !== this.screen?.displayId)) media.stopVideo();
      this.screen = screen;
      if (video && !media.isRunning('video')) video = await this.attempt('video', () => media.startVideo(screen!));
      if (sound && !media.isRunning('audio')) await this.attempt('audio', () => media.startAudio());
    }
    if (picture !== 'none' && !video) await this.startJpegs();
    else if (this.jpegs) {
      const socket = this.jpegs;
      this.jpegs = null;
      socket.destroy();
    }
  }

  private async openMedia(): Promise<void> {
    if (this.media || Date.now() < this.retryAt.tunnel) return;
    try {
      this.media = await PhoneMedia.open(this.usb, this.device, {
        picture: (picture, codec, screen) => this.send(3, picture.data, screen, { key: picture.key, codec, ...(this.media?.takesTouches ? { touch: true } : {}) }),
        sound: (samples) => {
          if (this.wanted.sound && !process.stdout.writableNeedDrain) process.stdout.write(message(4, samples));
        },
        noTouch: (err) => this.note('The iPhone does not take live touches', err),
        closed: () => {
          this.media = null;
          this.retryAt.tunnel = Date.now() + CHECK_MS;
          this.check();
        },
      });
    } catch (err) {
      this.note('The iPhone’s own video and sound are not available', err);
      this.retryAt.tunnel = Date.now() + RETRY_MS;
    }
  }

  private async attempt(kind: 'video' | 'audio', start: () => Promise<void>): Promise<boolean> {
    if (Date.now() < this.retryAt[kind]) return false;
    try {
      await start();
      return true;
    } catch (err) {
      this.note(`The iPhone did not start its ${kind}`, err);
      this.retryAt[kind] = Date.now() + RETRY_MS;
      return false;
    }
  }

  private readonly lastNotes = new Map<string, string>();
  /** To the app's log, once for each new reason. */
  private note(what: string, err: unknown): void {
    const code = (err as { code?: unknown }).code;
    const line = `${what}: ${err instanceof Error ? err.message : String(err)}${typeof code === 'number' ? ` (${code})` : ''}`;
    if (line !== this.lastNotes.get(what)) process.stderr.write(`${line}\n`);
    this.lastNotes.set(what, line);
  }

  private async startJpegs(): Promise<void> {
    if (this.jpegs) return;
    const scale = await pixelScale(this.usb, this.device);
    const socket = await this.usb.connect(this.device, MJPEG_PORT);
    this.jpegs = socket;
    socket.on('error', () => undefined);
    socket.on('close', () => {
      if (this.jpegs === socket && !this.stopped) fail('The live picture from the iPhone ended.');
    });
    socket.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
    const parser = new JpegStreamParser();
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
      if (!jpeg || !size || process.stdout.writableNeedDrain || this.jpegs !== socket) return;
      this.send(2, jpeg, { ptW: Math.round(size.width / scale), ptH: Math.round(size.height / scale), pxW: size.width, pxH: size.height });
    });
  }

  private send(type: 2 | 3, data: Buffer, size: Pick<Screen, 'ptW' | 'ptH' | 'pxW' | 'pxH'>, extra: Record<string, unknown> = {}): void {
    const points = { ptW: size.ptW, ptH: size.ptH, pxW: size.pxW, pxH: size.pxH };
    if (!this.shape) say({ event: 'started' });
    if (this.shape !== `${size.pxW}x${size.pxH}`) {
      this.shape = `${size.pxW}x${size.pxH}`;
      say({ event: 'window', ...points });
    }
    // The streams have no capture times; this is when the picture arrived.
    const header = Buffer.from(JSON.stringify({ seq: ++this.seq, ts: Date.now(), ...points, ...extra }));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(header.length);
    process.stdout.write(message(type, length, header, data));
  }
}

function argument(flag: string): string | undefined {
  const at = process.argv.indexOf(flag);
  return at > 0 ? process.argv[at + 1] : undefined;
}

let live: LiveStream | null = null;
let wanted: Wanted = readWanted(JSON.parse(argument(MEDIA_FLAG) ?? 'null')) ?? { picture: 'jpeg', sound: false };

/** Leaves the iPhone as it was: with its own sound. */
function quit(): void {
  setTimeout(() => process.exit(0), STOP_MS);
  void (live?.stop() ?? Promise.resolve()).finally(() => process.exit(0));
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (text: string) => {
  const lines = (input + text).split('\n');
  input = lines.pop()!.slice(-100_000);
  for (const line of lines) {
    let command: { cmd?: unknown; phase?: unknown; x?: unknown; y?: unknown; id?: unknown; request?: unknown };
    try {
      command = JSON.parse(line) as typeof command;
    } catch {
      continue;
    }
    if (command.cmd === 'stop') quit();
    else if (command.cmd === 'key') live?.requestKeyPicture();
    else if (command.cmd === 'touch') live?.touch(command);
    else if (command.cmd === 'control') void live?.control(command.id, command.request as ControlRequest);
    else if (command.cmd === 'media') {
      wanted = readWanted(command) ?? wanted;
      live?.want(wanted);
    }
  }
});
process.stdin.on('end', quit);
process.stdin.on('error', quit);
process.stdout.on('error', quit);

async function main(): Promise<void> {
  const usb = new UsbMux(usbmuxPort(argument(ADDRESS_FLAG)));
  say({ event: 'waiting' });
  live = new LiveStream(usb, await onlyPhone(usb), wanted);
  await live.run();
}

main().catch((err: unknown) => {
  fail(err instanceof UsbError && err.code === 'refused' ? 'WebDriverAgent is not running on the iPhone.' : err instanceof Error ? err.message : 'The live picture could not be started.');
});
