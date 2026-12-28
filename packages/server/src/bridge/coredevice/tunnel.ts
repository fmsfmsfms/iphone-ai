// The tunnel to the iPhone's developer services (CoreDevice, iOS 17.4 and
// later), over the USB cable. The protocol steps follow go-ios
// (ios/tunnel/tunnel_lockdown.go), Copyright (c) 2019 danielpaulus, MIT
// License; see THIRD_PARTY_NOTICES.md.
//
// The iPhone opens it only to a computer it trusts. The proof is the pairing
// record that Apple's own USB service keeps on this PC. It holds a private key:
// it is read into memory for the two TLS handshakes below and is never stored,
// logged, or passed on.

import type { Duplex } from 'node:stream';
import tls from 'node:tls';

import { UsbError, type PairingRecord, type UsbDevice, type UsbMux } from '../usb.js';
import { NetStack } from './net.js';

const PROXY_SERVICE = 'com.apple.internal.devicecompute.CoreDeviceProxy';
const MAGIC = 'CDTunnel';
const WANTED_MTU = 1280;
const IP_HEADER = 40;

export interface Tunnel {
  net: NetStack;
  servicePort: number;
  onClose(listener: () => void): void;
  close(): void;
}

function secure(socket: Duplex, record: PairingRecord, timeoutMs: number): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    // The iPhone's certificate was made by this PC when they were paired, with
    // the root key in the same record: nothing public could vouch for it. The
    // other end is the phone on the cable, which only accepts our own key.
    const secured = tls.connect({ socket, cert: record.certificate, key: record.key, rejectUnauthorized: false, ciphers: 'DEFAULT@SECLEVEL=0', minVersion: 'TLSv1.2' });
    const timer = setTimeout(() => secured.destroy(new UsbError('timeout', 'The iPhone did not answer in time.')), timeoutMs);
    secured.once('secureConnect', () => {
      clearTimeout(timer);
      resolve(secured);
    });
    secured.on('error', (err) => {
      clearTimeout(timer);
      reject(err instanceof UsbError ? err : new UsbError('protocol', 'The iPhone did not accept this PC. Unplug it, plug it in again and tap Trust.'));
    });
  });
}

export async function openTunnel(usb: UsbMux, device: UsbDevice, timeoutMs = 6000): Promise<Tunnel> {
  const record = await usb.pairingRecord(device, timeoutMs);
  const service = await usb.startService(device, PROXY_SERVICE, record, (socket) => secure(socket, record, timeoutMs), timeoutMs);
  const raw = await usb.connect(device, service.port, timeoutMs);
  const link: Duplex = service.secure ? await secure(raw, record, timeoutMs) : raw;

  return new Promise((resolve, reject) => {
    let net: NetStack | null = null;
    let data: Buffer = Buffer.alloc(0);
    const closeListeners: (() => void)[] = [];
    const fail = (error: Error) => {
      clearTimeout(timer);
      link.destroy();
      raw.destroy();
      if (net) {
        const old = net;
        net = null;
        old.close(error);
        for (const listener of closeListeners) listener();
      }
      reject(error);
    };
    const timer = setTimeout(() => fail(new UsbError('timeout', 'The iPhone did not answer in time.')), timeoutMs);
    link.on('error', () => fail(new UsbError('device_gone', 'The connection to the iPhone was lost.')));
    link.on('close', () => fail(new UsbError('device_gone', 'The connection to the iPhone was lost.')));

    const onHandshake = (): boolean => {
      const start = MAGIC.length + 2;
      if (data.length < start) return false;
      const end = start + data.readUInt16BE(MAGIC.length);
      if (data.length < end) return false;
      const answer = JSON.parse(data.toString('utf8', start, end)) as { clientParameters?: { address?: string; mtu?: number }; serverAddress?: string; serverRSDPort?: number };
      const { address, mtu } = answer.clientParameters ?? {};
      if (data.toString('latin1', 0, MAGIC.length) !== MAGIC || !address || !answer.serverAddress || !answer.serverRSDPort) throw new Error('unexpected answer');
      data = data.subarray(end);
      net = new NetStack(address, answer.serverAddress, Math.min(mtu || WANTED_MTU, 16000), (packet) => {
        if (!link.destroyed) link.write(packet);
      });
      clearTimeout(timer);
      resolve({
        net,
        servicePort: answer.serverRSDPort,
        onClose: (listener) => closeListeners.push(listener),
        close: () => fail(new UsbError('device_gone', 'The tunnel was closed.')),
      });
      return true;
    };

    link.on('data', (chunk: Buffer) => {
      data = data.length ? Buffer.concat([data, chunk]) : chunk;
      try {
        if (!net && !onHandshake()) return;
        while (net && data.length >= IP_HEADER) {
          if (data[0]! >> 4 !== 6) throw new Error('not an IPv6 packet');
          const end = IP_HEADER + data.readUInt16BE(4);
          if (data.length < end) break;
          const packet = data.subarray(0, end);
          data = data.subarray(end);
          net.receive(packet);
        }
      } catch {
        fail(new UsbError('protocol', 'Unexpected answer from the iPhone.'));
      }
    });
    const hello = Buffer.from(JSON.stringify({ type: 'clientHandshakeRequest', mtu: WANTED_MTU }));
    const head = Buffer.alloc(MAGIC.length + 2);
    head.write(MAGIC, 'latin1');
    head.writeUInt16BE(hello.length, MAGIC.length);
    link.write(Buffer.concat([head, hello]));
  });
}
