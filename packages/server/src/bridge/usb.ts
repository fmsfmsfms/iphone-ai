// The iPhone over USB, through Apple's own USB service on Windows ("Apple
// Mobile Device Service", part of the Apple Devices app and of iTunes). It
// listens on 127.0.0.1:27015 and speaks the usbmux protocol: list the attached
// devices, or connect a socket to a TCP port on one of them.
//
// Ports used on the phone: lockdown (name and iOS version, which it tells
// without pairing), WebDriverAgent, and the tunnel for video and sound
// (coredevice/), the only thing that needs the pairing record.

import net from 'node:net';
import type { Duplex } from 'node:stream';

import { asDict, decodePlist, encodePlist, type PlistValue } from './plist.js';

export const DEFAULT_USBMUX_PORT = 27015;
const LOCKDOWN_PORT = 62078;
const HEADER_BYTES = 16;
const PLIST_PROTOCOL = 1;
const PLIST_MESSAGE = 8;
/** Far above any reply we ask for; anything longer is not the service we expect. */
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

export class UsbError extends Error {
  constructor(
    readonly code: 'service_missing' | 'refused' | 'device_gone' | 'protocol' | 'timeout',
    message: string,
  ) {
    super(message);
    this.name = 'UsbError';
  }
}

export interface UsbDevice {
  /** The service's handle; changes every time the phone is plugged in. */
  id: number;
  udid: string;
}

export interface IPhoneInfo {
  /** e.g. "iPhone17,1". */
  productType: string;
  iosVersion: string;
}

/** Proof that the iPhone trusts this PC, kept by Apple's USB service. Secret: never store or log it. */
export interface PairingRecord {
  hostId: string;
  systemId: string;
  certificate: Buffer;
  key: Buffer;
}

/** The port in `USBMUXD_SOCKET_ADDRESS` (same variable as Apple-device tools use); only loopback is accepted. */
export function usbmuxPort(address: string | undefined): number {
  if (!address) return DEFAULT_USBMUX_PORT;
  const m = /^(?:tcp:\/\/)?(?:127\.0\.0\.1|localhost):(\d{1,5})$/i.exec(address.trim());
  const port = Number(m?.[1]);
  if (!m || port < 1 || port > 65535) throw new Error('USBMUXD_SOCKET_ADDRESS must be 127.0.0.1:<port>');
  return port;
}

/** Reads exactly `length` bytes; what follows them stays in the socket. */
function readExactly(socket: Duplex, length: number): Promise<Buffer> {
  if (length === 0) return Promise.resolve(Buffer.alloc(0));
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off('readable', onReadable);
      socket.off('end', onEnd);
      socket.off('close', onEnd);
      socket.off('error', onError);
    };
    const onReadable = () => {
      const chunk = socket.read(length) as Buffer | null;
      if (!chunk) return;
      cleanup();
      if (chunk.length === length) resolve(chunk);
      else reject(new UsbError('device_gone', 'The USB connection closed.')); // ended early: read() returned the rest
    };
    const onEnd = () => {
      cleanup();
      reject(new UsbError('device_gone', 'The USB connection closed.'));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err instanceof UsbError ? err : new UsbError('device_gone', `The USB connection failed: ${err.message}`));
    };
    socket.on('readable', onReadable);
    socket.on('end', onEnd);
    socket.on('close', onEnd);
    socket.on('error', onError);
    onReadable();
  });
}

function checkedLength(length: number, minimum: number): number {
  if (length < minimum || length > MAX_MESSAGE_BYTES) throw new UsbError('protocol', 'Unexpected answer from the USB service.');
  return length;
}

async function lockdownRequest(socket: Duplex, message: Record<string, PlistValue>): Promise<Record<string, PlistValue>> {
  const body = encodePlist({ Label: 'iphone-ai', ProtocolVersion: '2', ...message });
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  socket.write(Buffer.concat([head, body]));
  const length = checkedLength((await readExactly(socket, 4)).readUInt32BE(0), 1);
  return asDict(parse(await readExactly(socket, length)));
}

export class UsbMux {
  constructor(private readonly port: number = DEFAULT_USBMUX_PORT) {}

  /** iPhones, iPads, … attached by cable (devices reached over Wi-Fi are left out). */
  async listDevices(timeoutMs = 3000): Promise<UsbDevice[]> {
    return this.withSocket(timeoutMs, async (socket) => {
      const reply = await this.request(socket, { MessageType: 'ListDevices' });
      const list = Array.isArray(reply.DeviceList) ? reply.DeviceList : [];
      return list
        .map((entry) => asDict(asDict(entry).Properties))
        .filter((p) => p.ConnectionType === 'USB' && typeof p.DeviceID === 'number' && typeof p.SerialNumber === 'string')
        .map((p) => ({ id: p.DeviceID as number, udid: p.SerialNumber as string }));
    });
  }

  /** A socket to `port` on the phone. The caller owns (and must destroy) it. */
  async connect(device: UsbDevice, port: number, timeoutMs = 3000): Promise<net.Socket> {
    const socket = await this.open(timeoutMs);
    try {
      // The port goes over in network byte order.
      const reply = await this.request(socket, {
        MessageType: 'Connect',
        DeviceID: device.id,
        PortNumber: ((port & 0xff) << 8) | (port >> 8),
      });
      if (reply.Number === 0) {
        socket.setTimeout(0);
        return socket;
      }
      if (reply.Number === 3) throw new UsbError('refused', `Nothing answers on port ${port} of the iPhone.`);
      throw new UsbError('device_gone', 'The iPhone was unplugged.');
    } catch (err) {
      socket.destroy();
      throw err;
    }
  }

  /** Model and iOS version, or null when it is not an iPhone. */
  async deviceInfo(device: UsbDevice, timeoutMs = 3000): Promise<IPhoneInfo | null> {
    const socket = await this.connect(device, LOCKDOWN_PORT, timeoutMs);
    armTimeout(socket, timeoutMs);
    try {
      const value = asDict((await lockdownRequest(socket, { Request: 'GetValue' })).Value);
      if (typeof value.ProductType !== 'string') throw new UsbError('protocol', 'The iPhone did not say what model it is.');
      if (!value.ProductType.startsWith('iPhone')) return null;
      return { productType: value.ProductType, iosVersion: typeof value.ProductVersion === 'string' ? value.ProductVersion : '?' };
    } finally {
      socket.destroy();
    }
  }

  /** Only for the video tunnel (coredevice/tunnel.ts). */
  async pairingRecord(device: UsbDevice, timeoutMs = 3000): Promise<PairingRecord> {
    const reply = await this.withSocket(timeoutMs, (socket) => this.request(socket, { MessageType: 'ReadPairRecord', PairRecordID: device.udid }));
    const record = Buffer.isBuffer(reply.PairRecordData) ? asDict(parse(reply.PairRecordData)) : {};
    const { HostID, SystemBUID, HostCertificate, HostPrivateKey } = record;
    if (typeof HostID !== 'string' || typeof SystemBUID !== 'string' || !Buffer.isBuffer(HostCertificate) || !Buffer.isBuffer(HostPrivateKey)) {
      throw new UsbError('refused', 'The iPhone does not trust this PC yet. Unlock it and tap Trust.');
    }
    return { hostId: HostID, systemId: SystemBUID, certificate: HostCertificate, key: HostPrivateKey };
  }

  /** Asks the iPhone to start one of its services; `secure` turns the connection into a TLS one. */
  async startService(device: UsbDevice, service: string, record: PairingRecord, secure: (socket: net.Socket) => Promise<Duplex>, timeoutMs = 3000): Promise<{ port: number; secure: boolean }> {
    const socket = await this.connect(device, LOCKDOWN_PORT, timeoutMs);
    armTimeout(socket, timeoutMs);
    try {
      const session = await lockdownRequest(socket, { Request: 'StartSession', HostID: record.hostId, SystemBUID: record.systemId });
      if (session.Error) throw new UsbError('refused', 'The iPhone does not trust this PC. Unlock it and tap Trust.');
      const link = session.EnableSessionSSL === true ? await secure(socket) : socket;
      const answer = await lockdownRequest(link, { Request: 'StartService', Service: service });
      if (typeof answer.Port !== 'number') throw new UsbError('refused', 'The iPhone did not start its developer service. Unlock it and turn on Developer Mode.');
      return { port: answer.Port, secure: answer.EnableServiceSSL === true };
    } finally {
      socket.destroy();
    }
  }

  private async withSocket<T>(timeoutMs: number, use: (socket: net.Socket) => Promise<T>): Promise<T> {
    const socket = await this.open(timeoutMs);
    try {
      return await use(socket);
    } finally {
      socket.destroy();
    }
  }

  private open(timeoutMs: number): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port: this.port });
      // Stays attached so a late error never becomes an uncaught exception.
      socket.on('error', () => undefined);
      armTimeout(socket, timeoutMs);
      const failed = () => reject(new UsbError('service_missing', "Apple's USB service is not running."));
      socket.once('error', failed);
      socket.once('connect', () => {
        socket.off('error', failed);
        resolve(socket);
      });
    });
  }

  private async request(socket: net.Socket, message: Record<string, PlistValue>): Promise<Record<string, PlistValue>> {
    const body = encodePlist({ ...message, ClientVersionString: 'iphone-ai', ProgName: 'iphone-ai', kLibUSBMuxVersion: 3 });
    const head = Buffer.alloc(HEADER_BYTES);
    head.writeUInt32LE(HEADER_BYTES + body.length, 0);
    head.writeUInt32LE(PLIST_PROTOCOL, 4);
    head.writeUInt32LE(PLIST_MESSAGE, 8);
    head.writeUInt32LE(1, 12);
    socket.write(Buffer.concat([head, body]));
    const length = checkedLength((await readExactly(socket, HEADER_BYTES)).readUInt32LE(0), HEADER_BYTES);
    return asDict(parse(await readExactly(socket, length - HEADER_BYTES)));
  }
}

/** Ends a silent socket, so a wedged phone or service cannot block the bridge. */
function armTimeout(socket: net.Socket, timeoutMs: number): void {
  socket.setTimeout(timeoutMs, () => socket.destroy(new UsbError('timeout', 'The iPhone did not answer in time.')));
}

function parse(body: Buffer): PlistValue {
  try {
    return decodePlist(body);
  } catch {
    throw new UsbError('protocol', 'Unexpected answer from the USB service.');
  }
}
