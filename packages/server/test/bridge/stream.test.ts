// The live picture over USB (src/bridge/stream.ts), against the simulated iPhone.

import { spawn } from 'node:child_process';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { streamCommand } from '../../src/bridge/command.js';
import { JpegStreamParser, jpegSize } from '../../src/bridge/mjpeg.js';
import { HelperStreamParser, type HelperMessage } from '../../src/device/live-capture.js';
import { waitFor } from '../helpers/context.js';
import { jpeg, startFakeIPhone, type FakeIPhone } from './fake-iphone.mjs';

describe('the picture stream', () => {
  const part = (body: Buffer) => Buffer.concat([Buffer.from(`--BoundaryString\r\nContent-type: image/jpeg\r\nContent-Length: ${body.length}\r\n\r\n`), body, Buffer.from('\r\n\r\n')]);
  const head = Buffer.from('HTTP/1.0 200 OK\r\nServer: WDA MJPEG Server\r\nContent-Type: multipart/x-mixed-replace; boundary=--BoundaryString\r\n\r\n');

  it('finds every picture, however the data is cut', () => {
    const pictures = [jpeg(30, 40), jpeg(50, 60), jpeg(70, 80)];
    const data = Buffer.concat([head, ...pictures.map(part)]);
    for (const step of [1, 7, 1000, data.length]) {
      const parser = new JpegStreamParser();
      const out: Buffer[] = [];
      for (let i = 0; i < data.length; i += step) out.push(...parser.push(data.subarray(i, i + step)));
      expect(out.map(jpegSize)).toEqual([{ width: 30, height: 40 }, { width: 50, height: 60 }, { width: 70, height: 80 }]);
      expect(Buffer.concat(out).equals(Buffer.concat(pictures))).toBe(true);
    }
  });

  it('gives up on anything else', () => {
    expect(() => new JpegStreamParser().push(Buffer.alloc(5000, 0x41))).toThrow();
    expect(jpegSize(Buffer.from('not a picture'))).toBeNull();
  });

  it('reads the size of a picture that is shown turned', () => {
    expect(jpegSize(jpeg(1398, 2034, 1))).toEqual({ width: 1398, height: 2034 });
    expect(jpegSize(jpeg(1398, 2034, 6))).toEqual({ width: 2034, height: 1398 });
  });
});

describe('the live picture process', () => {
  let phone: FakeIPhone;
  const previous = process.env.USBMUXD_SOCKET_ADDRESS;
  beforeEach(async () => {
    phone = await startFakeIPhone();
    process.env.USBMUXD_SOCKET_ADDRESS = phone.address;
  });
  afterEach(async () => {
    process.env.USBMUXD_SOCKET_ADDRESS = previous;
    await phone.close();
  });

  function start() {
    const { command, args } = streamCommand()!;
    const child = spawn(command, [...args, '--bundle-id', 'x', '--fps', '15'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const parser = new HelperStreamParser();
    const messages: HelperMessage[] = [];
    child.stdout.on('data', (chunk: Buffer) => messages.push(...parser.push(chunk)));
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    const frames = () => messages.flatMap((m) => (m.type === 'frame' ? [m] : []));
    const events = () => messages.flatMap((m) => (m.type === 'status' ? [m.status.event] : []));
    return { child, messages, frames, events, exited };
  }

  it('delivers pictures with their size in points, only reads, and ends when told to', async () => {
    const live = start();
    await waitFor(() => live.frames().length >= 5);
    expect(live.events()).toEqual(['waiting', 'started', 'window']);
    expect(live.frames()[0]!.header).toMatchObject({ seq: 1, ptW: 402, ptH: 874, pxW: 1206, pxH: 2622 });
    expect(jpegSize(live.frames()[0]!.jpeg)).toEqual({ width: 1206, height: 2622 });
    expect(phone.requests).toEqual(['GET /wda/screens']);
    live.child.stdin.write('{"cmd":"stop"}\n');
    expect(await live.exited).toBe(0);
  });

  it('ends when the app is gone', async () => {
    const live = start();
    await waitFor(() => live.frames().length > 0);
    live.child.stdin.end();
    expect(await live.exited).toBe(0);
  });

  it('says why there is no picture', async () => {
    phone.state.wda = false;
    const live = start();
    expect(await live.exited).toBe(1);
    expect(live.messages.at(-1)).toMatchObject({ type: 'status', status: { event: 'error', code: 'no_window', message: 'WebDriverAgent is not running on the iPhone.' } });
  });
});
