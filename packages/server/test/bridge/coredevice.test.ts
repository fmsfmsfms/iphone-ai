// The iPhone's own video and sound over USB (src/bridge/coredevice), against
// the simulated iPhone. TLS and the real codecs are not part of this.

import { readFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EldDecoder, FRAME_SAMPLES } from '../../src/bridge/coredevice/aac-eld.js';
import { codecName, HevcAssembler, withoutTrailer } from '../../src/bridge/coredevice/hevc.js';
import { PhoneMedia, type Screen } from '../../src/bridge/coredevice/media.js';
import { parseIpv6 } from '../../src/bridge/coredevice/net.js';
import { encodeMessage, i64, u64, Uuid, XpcReader } from '../../src/bridge/coredevice/xpc.js';
import { UsbMux } from '../../src/bridge/usb.js';
import { waitFor } from '../helpers/context.js';
import { FakeCoreDevice } from './fake-coredevice.js';
import { startFakeIPhone, type FakeIPhone } from './fake-iphone.mjs';

const hex = (text: string) => Buffer.from(text.replaceAll(' ', ''), 'hex');

describe('the sound decoder', () => {
  // Random frames that use every code table and filter; the samples come from FFmpeg's decoder.
  const vectors = JSON.parse(readFileSync(new URL('./aac-eld-vectors.json', import.meta.url), 'utf8')) as { name: string; frames: string[]; every: number; samples: number[][][] }[];

  it.each(vectors)('agrees with another decoder ($name)', ({ frames, every, samples }) => {
    const decoder = new EldDecoder();
    frames.forEach((frame, i) => {
      const out = decoder.decode(hex(frame));
      samples[i]!.forEach((expected, channel) => {
        const loudest = Math.max(1e-3, ...expected.map(Math.abs));
        expected.forEach((value, n) => expect(Math.abs(out[channel]![n * every]! - value) / loudest).toBeLessThan(1e-3));
      });
    });
  });

  it('is silent for a silent frame and refuses damaged ones', () => {
    const decoder = new EldDecoder();
    const [left, right] = decoder.decode(hex('00683400'));
    expect(left.length).toBe(FRAME_SAMPLES);
    expect([...left, ...right].every((v) => v === 0)).toBe(true);
    expect(() => decoder.decode(hex('ff'))).toThrow();
    expect(() => decoder.decode(Buffer.alloc(0))).toThrow();
  });
});

describe('the pictures', () => {
  const sps = hex('42 01 01 01 60 00 00 03 00 b0 00 00 03 00 00 03 00 96 a0');
  const headers = Buffer.concat([hex('60 01 00 04 40 01 ff ff 00 13'), sps, hex('00 03 44 01 c0')]);

  it('names the codec for the browser', () => {
    expect(codecName(sps)).toBe('hev1.1.6.L150.B0');
    expect(codecName(sps.subarray(0, 8))).toBeNull();
  });

  it('puts packets together and starts with a key picture', () => {
    const pictures = new HevcAssembler();
    expect(pictures.push(65534, true, hex('02 01 55 80'))).toBeNull(); // builds on a picture we never had
    expect(pictures.needsKey).toBe(true);
    expect(pictures.push(65535, false, headers)).toBeNull();
    expect(pictures.push(0, false, hex('62 01 94 11 22'))).toBeNull();
    const key = pictures.push(1, true, hex('62 01 54 33 80'))!;
    expect(key.key).toBe(true);
    expect(key.data.subarray(-11).toString('hex')).toBe(hex('00 00 00 01 28 01 11 22 33 80').toString('hex').padStart(22, 'c0'));
    expect(pictures.codec).toBe('hev1.1.6.L150.B0');
    expect(pictures.push(2, true, hex('02 01 55 80'))).toMatchObject({ key: false });
  });

  it('waits for the next key picture after a lost packet', () => {
    const pictures = new HevcAssembler();
    pictures.push(1, false, headers);
    expect(pictures.push(2, true, hex('28 01 11 80'))?.key).toBe(true);
    expect(pictures.push(4, true, hex('02 01 55 80'))).toBeNull();
    expect(pictures.push(5, true, hex('02 01 55 80'))).toBeNull();
    pictures.push(6, false, headers);
    expect(pictures.push(7, true, hex('28 01 11 80'))?.key).toBe(true);
  });

  it('removes what the iPhone adds to every slice', () => {
    const slice = Buffer.concat([hex('02 01'), Buffer.alloc(100, 0x55), hex('80')]);
    for (const trailer of ['00 00 03 00 00 03 00 05 76 07 f2 02', '00 00 03 00 00 03 00 05 76 07 00 00 03 02']) expect(withoutTrailer(Buffer.concat([slice, hex(trailer)])).equals(slice)).toBe(true);
  });
});

describe('the messages', () => {
  it('come back as they were sent, however the data is cut', () => {
    const body = { a: null, b: true, c: 'grüße', d: [i64(-5), u64(2 ** 40), 1.5], e: Buffer.from([1, 2, 3]), f: new Uuid('8a68dd33-34af-4a20-9b8a-689c265c32a0'), g: { empty: '' } };
    const data = Buffer.concat([encodeMessage(1, 3, body), encodeMessage(0x201, 0, null)]);
    for (const step of [1, 5, data.length]) {
      const reader = new XpcReader();
      const out = [];
      for (let i = 0; i < data.length; i += step) out.push(...reader.push(data.subarray(i, i + step)));
      expect(out).toEqual([
        { flags: 1, id: 3, body: { a: null, b: true, c: 'grüße', d: [-5, 2 ** 40, 1.5], e: Buffer.from([1, 2, 3]), f: '8a68dd33-34af-4a20-9b8a-689c265c32a0', g: { empty: '' } } },
        { flags: 0x201, id: 0, body: null },
      ]);
    }
    expect(() => new XpcReader().push(Buffer.alloc(24, 1))).toThrow();
  });

  it('go to IPv6 addresses only', () => {
    expect(parseIpv6('fd09:3116:99d2::1').toString('hex')).toBe('fd09311699d200000000000000000001');
    expect(() => parseIpv6('10.0.0.1')).toThrow();
  });
});

describe('the video and sound service', () => {
  let phone: FakeIPhone;
  let core: FakeCoreDevice;
  let media: PhoneMedia | null = null;
  const seen = { pictures: [] as { key: boolean; screen: Screen }[], sound: [] as Buffer[], closed: 0 };
  beforeEach(async () => {
    core = new FakeCoreDevice();
    phone = await startFakeIPhone({ coredevice: core });
    seen.pictures = [];
    seen.sound = [];
    seen.closed = 0;
  });
  afterEach(async () => {
    await media?.close();
    media = null;
    await phone.close();
  });
  async function open(): Promise<PhoneMedia> {
    const usb = new UsbMux(phone.port);
    media = await PhoneMedia.open(usb, (await usb.listDevices())[0]!, {
      picture: (picture, _codec, screen) => seen.pictures.push({ key: picture.key, screen }),
      sound: (samples) => seen.sound.push(samples),
      closed: () => (seen.closed += 1),
    });
    return media;
  }

  it('delivers both, tells the iPhone so, and stops them', async () => {
    const m = await open();
    const screen = (await m.screen())!;
    expect(screen).toEqual({ displayId: 1, pxW: 1206, pxH: 2622, ptW: 402, ptH: 874, upright: true });
    await m.startVideo(screen);
    await m.startAudio();
    await waitFor(() => seen.pictures.length > 5 && seen.sound.length > 5 && core.reports >= 2);
    expect(seen.pictures.slice(0, 3).map((p) => p.key)).toEqual([true, false, false]);
    expect(seen.sound[0]!.length).toBe(2 * FRAME_SAMPLES * 4); // 20 ms
    expect(core.badChecksums).toBe(0);
    await new Promise((r) => setTimeout(r, 300));
    m.requestKeyPicture();
    await waitFor(() => seen.pictures.filter((p) => p.key).length === 2);
    await m.stopAll();
    expect(core.actions).toEqual(['start video', 'start audio', 'mediastreamstop']);
    expect(core.streams.size).toBe(0);
  });

  it('sends again what got lost', async () => {
    const m = await open();
    core.lose = 1;
    expect(await m.screen()).toMatchObject({ displayId: 1 });
  });

  it('says when the cable is gone', async () => {
    const m = await open();
    await m.startAudio();
    await phone.close();
    await waitFor(() => seen.closed === 1);
    expect(m.isRunning('audio')).toBe(false);
  });

  it('is not there before iOS 27', async () => {
    core.withDisplay = false;
    await expect(open()).rejects.toThrow('iOS 27');
  });
});
