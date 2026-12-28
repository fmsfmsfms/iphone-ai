// Asks the iPhone (iOS 27 and later) to send its screen and its sound through
// the tunnel. The video request is adapted from go-ios (ios/display,
// ios/coredevice), Copyright (c) 2019 danielpaulus, MIT License; see
// THIRD_PARTY_NOTICES.md. The sound request has the same form, with the
// values that Apple's format expects for sound.

import { randomInt, randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';

import type { NetStack } from './net.js';
import { RemoteXpc } from './remote-xpc.js';
import { i64, u64, Uuid, type XpcAnswer, type XpcDict } from './xpc.js';

export const DISPLAY_SERVICE = 'com.apple.coredevice.displayservice';
const START = { feature: 'com.apple.coredevice.feature.startmediastream', action: 'com.apple.coredevice.action.mediastreamstart' };
const STOP = { feature: 'com.apple.coredevice.feature.stopmediastream', action: 'com.apple.coredevice.action.mediastreamstop' };
const NEGOTIATION_SECONDS = 8;
const ANSWER_TIMEOUT_MS = 10_000;

/** The iPhone answered, and said no. */
export class DisplayError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
  ) {
    super(message);
  }
}

// ── protobuf without a schema: the field numbers are Apple's ──

type Field = [number, number | bigint | string | Buffer];

function varint(value: number | bigint, width = 0): Buffer {
  const out: number[] = [];
  let v = BigInt(value);
  do {
    out.push(Number(v & 127n) | 128);
    v >>= 7n;
  } while (v > 0n || out.length < width);
  out[out.length - 1]! &= 127;
  return Buffer.from(out);
}

function message(...fields: Field[]): Buffer {
  return Buffer.concat(
    fields.flatMap(([field, value]) => {
      if (typeof value === 'number' || typeof value === 'bigint') return [varint(field << 3), varint(value)];
      const bytes = typeof value === 'string' ? Buffer.from(value) : value;
      return [varint((field << 3) | 2), varint(bytes.length), bytes];
    }),
  );
}

const BITRATE_TIERS: [number, number, number?][] = [
  [4074, 0, 16384],
  [0, 75_000_000, 524288],
  [0, 40_000_000, 12288],
  [16, 4100],
  [0, 20_000_000, 98304],
  [4, 6500],
  [0, 6_000_000, 131072],
  [0, 100_000_000, 1048576],
  [0, 60_000_000, 262144],
  [1, 299],
];
const TIERS: Field[] = BITRATE_TIERS.map(([kind, bps, buffer]) => [9, message([1, kind], [2, bps], ...(buffer ? [[3, buffer] as Field] : []))]);
const CLOCK = 17137042128614416384n;

function codec(payloadType: number, trailer: number, pairs: number): Buffer {
  const entries: Field[] = Array.from({ length: pairs }, (_, i) => [2, message([1, 1], [2, 1 + (i % 2)], [3, 50115], [4, 0])]);
  return message([1, payloadType], ...entries, [3, 'FLS;SW:1;'], [4, trailer]);
}

function mediaBlob(kind: 'video' | 'audio', ssrc: number, audioFormats: number): Buffer {
  const media: Field =
    kind === 'video'
      ? [5, Buffer.concat([varint(1 << 3), varint(ssrc, 5), message([2, 0], [3, codec(123, 1, 4)], [3, codec(100, 14, 2)], [7, 0], [8, 63], [10, 1], [12, 1])])]
      : [3, message([1, ssrc], [2, 0], [3, 0], [4, audioFormats], [5, 0], [6, 0])];
  return message([1, 1], [2, 1], media, [6, 'Viceroy 1.7.0'], [8, 0], ...TIERS, [13, CLOCK], [14, 2], [16, 0], [18, 1]);
}

/** A binary property list holding one flat dictionary. */
export function binaryPlist(entries: Record<string, string | number | Buffer>): Buffer {
  const length = (type: number, n: number) => (n < 15 ? Buffer.from([type | n]) : n < 256 ? Buffer.from([type | 15, 0x10, n]) : Buffer.from([type | 15, 0x11, n >> 8, n & 255]));
  const object = (v: string | number | Buffer) =>
    typeof v === 'number' ? Buffer.from([0x10, v]) : typeof v === 'string' ? Buffer.concat([length(0x50, v.length), Buffer.from(v, 'latin1')]) : Buffer.concat([length(0x40, v.length), v]);
  const keys = Object.keys(entries);
  const n = keys.length;
  const dict = Buffer.from([0xd0 | n, ...keys.map((_, i) => 1 + i), ...keys.map((_, i) => 1 + n + i)]);
  const objects = [dict, ...keys.map(object), ...Object.values(entries).map(object)];
  const offsets = Buffer.alloc(objects.length * 2);
  let at = 8;
  objects.forEach((o, i) => {
    offsets.writeUInt16BE(at, i * 2);
    at += o.length;
  });
  const trailer = Buffer.alloc(32);
  trailer[6] = 2;
  trailer[7] = 1;
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(BigInt(at), 24);
  return Buffer.concat([Buffer.from('bplist00'), ...objects, offsets, trailer]);
}

function offer(kind: 'video' | 'audio', ssrc: number, audioFormats: number): Buffer {
  return binaryPlist({
    avcMediaStreamNegotiatorMediaBlob: deflateSync(mediaBlob(kind, ssrc, audioFormats), { level: 9 }),
    avcMediaStreamNegotiatorMode: kind === 'video' ? 5 : 6,
    avcMediaStreamOptionCallID: randomUUID().toUpperCase(),
    // What Apple's own viewer says about itself; the iPhone expects a Mac here.
    avcMediaStreamOptionRemoteEndpointInfo: message([1, 0], [2, 1], [3, 'Mac15,9'], [4, '2205.3.1'], [5, '25F80']),
  });
}

/** One request to a CoreDevice service, on a connection of its own. */
export async function coreDeviceRequest(net: NetStack, port: number, feature: string, action: string | null, input: XpcDict): Promise<{ [key: string]: XpcAnswer }> {
  const xpc = await RemoteXpc.open(net, port);
  try {
    const answer = await xpc.ask(
      {
        'CoreDevice.CoreDeviceDDIProtocolVersion': i64(2),
        'CoreDevice.action': {},
        ...(action ? { 'CoreDevice.actionIdentifier': action } : {}),
        'CoreDevice.coreDeviceVersion': { components: [u64(629), u64(3)], originalComponentsCount: i64(2), stringValue: '629.3' },
        'CoreDevice.deviceIdentifier': randomUUID(),
        'CoreDevice.featureIdentifier': feature,
        'CoreDevice.input': input,
        'CoreDevice.invocationIdentifier': randomUUID(),
      },
      ANSWER_TIMEOUT_MS,
    );
    const output = answer['CoreDevice.output'];
    // The list of apps comes as an array: control.ts looks at it itself.
    if (output && typeof output === 'object' && !Buffer.isBuffer(output)) return output as { [key: string]: XpcAnswer };
    const error = answer['CoreDevice.error'] as { code?: unknown } | undefined;
    throw new DisplayError('The iPhone refused the request.', typeof error?.code === 'number' ? error.code : null);
  } finally {
    xpc.close();
  }
}

export interface MediaStream {
  kind: 'video' | 'audio';
  /** Our and the iPhone's stream numbers, for the receiver reports. */
  ssrc: number;
  remoteSsrc: number;
  remotePort: number;
  config: { [key: string]: XpcAnswer };
}

export async function startStream(net: NetStack, port: number, kind: 'video' | 'audio', receiverPort: number, sessionId: string, options: { displayId?: number; audioFormats?: number } = {}): Promise<MediaStream> {
  const ssrc = randomInt(1, 0xffffffff);
  const output = await coreDeviceRequest(net, port, START.feature, START.action, {
    clientSupportedFeatures: u64(140),
    direction: 'output',
    negotiatorOffer: offer(kind, ssrc, options.audioFormats ?? 24191),
    options: {
      AVCMediaStreamNegotiatorAccessNetworkType: { int: i64(1) },
      AVCMediaStreamNegotiatorTransportProtocolType: { int: i64(2) },
      ...(kind === 'video' ? { CoreDeviceVideoDisplayMode: { string: 'DisplayByID' }, VideoStreamForDisplayID: { int: i64(options.displayId ?? 1) } } : {}),
      avcMediaStreamOptionClientSessionID: { uuid: new Uuid(sessionId) },
    },
    receiverIP: net.localAddress,
    receiverPort: u64(receiverPort),
    senderIP: net.remoteAddress,
    timeout: u64(NEGOTIATION_SECONDS),
    type: kind,
  });
  const connection = output.connection as { streamConfig?: { [key: string]: XpcAnswer }; sender?: { port?: number } } | undefined;
  const config = connection?.streamConfig ?? {};
  return { kind, ssrc, config, remoteSsrc: Number(config.LocalSSRC) >>> 0, remotePort: Number(connection?.sender?.port ?? config.SourcePort) };
}

/** Stops every stream: the iPhone refuses to stop just one. */
export async function stopStreams(net: NetStack, port: number, sessionId: string): Promise<void> {
  await coreDeviceRequest(net, port, STOP.feature, STOP.action, { avcMediaStreamOptionClientSessionID: { uuid: new Uuid(sessionId) }, stopAll: true });
}
