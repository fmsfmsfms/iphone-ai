// A simulated iPhone on a USB cable, for the bridge tests (MOCK: proves nothing
// about a real iPhone). One TCP server plays Apple's USB service, the phone's
// lockdown service and WebDriverAgent. Written without the bridge's own plist
// code so that a mistake there is not mirrored here. Every WebDriverAgent
// request is recorded in `requests`, and what a finger or the keyboard would
// have done in `input`. Input follows the rules in WebDriverAgent's source
// (v16.15.3); how iOS reacts to it is not simulated.
//
//   node fake-iphone.mjs [port]     run it by hand (then set USBMUXD_SOCKET_ADDRESS)

import http from 'node:http';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const plist = (body) =>
  Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n${body}\n</plist>\n`,
  );

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** A plain grey PNG; `shade` tells frames apart. */
export function png(width, height, shade) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  const rows = Buffer.alloc((width + 1) * height, shade);
  for (let y = 0; y < height; y += 1) rows[y * (width + 1)] = 0;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

const node = (type, label, rect, extra = {}) => ({
  type,
  rawIdentifier: null,
  name: label,
  value: null,
  label,
  rect: { x: rect[0], y: rect[1], width: rect[2], height: rect[3] },
  isVisible: '1',
  ...extra,
});

/** A sign-in form, with the cases that matter for reading a screen. */
export const SOURCE = node('Application', 'Shop', [0, 0, 402, 874], {
  children: [
    node('Window', null, [0, 0, 402, 874], {
      children: [
        node('NavigationBar', 'Account', [0, 62, 402, 44], { children: [node('StaticText', 'Account', [160, 70, 82, 24]), node('Button', null, [350, 66, 36, 36])] }),
        node('Cell', 'Wi-Fi, Home', [0, 120, 402, 44], { children: [node('StaticText', 'Wi-Fi', [20, 130, 60, 24]), node('StaticText', 'Home', [300, 130, 60, 24])] }),
        node('Switch', 'Airplane Mode', [0, 170, 402, 44], { value: '1' }),
        node('TextField', 'Email', [20, 230, 362, 40], { value: 'someone@example.com' }),
        node('SecureTextField', null, [20, 280, 362, 40], { value: 'hunter2', placeholderValue: 'Your password' }),
        node('Button', 'Delete account', [20, 340, 362, 44], { children: [node('Image', 'trash', [30, 350, 24, 24])] }),
        node('StaticText', 'He said "hi"\nand left', [20, 400, 200, 40]),
        node('StaticText', 'مرحبا', [300, 400, 80, 24]),
        node('Button', 'Hidden', [20, 500, 100, 40], { isVisible: '0' }),
        node('StaticText', 'Below the fold', [20, 900, 100, 40]),
      ],
    }),
  ],
});

/** The start of a JPEG of this size: enough for its size to be read, not a picture. `exif` 6: to be shown turned. */
export function jpeg(width, height, exif = 0) {
  const app1 = Buffer.from('ffe100224578696600004d4d002a00000008000101120003000000010000000000000000', 'hex');
  app1.writeUInt16BE(exif, 28);
  const frame = Buffer.from('ffc0001108000000000301220002110103110100', 'hex').subarray(0, 19);
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from('ffd8', 'hex'), exif ? app1 : Buffer.alloc(0), frame, Buffer.alloc(3000, 0x55), Buffer.from('ffd9', 'hex')]);
}

export async function startFakeIPhone(options = {}) {
  const state = {
    devices: [{ id: 7, udid: '00008140-0000000000000001', productType: 'iPhone17,1' }],
    wda: true, // false: nothing listens on the phone; 'silent': accepts and never answers
    size: { width: 402, height: 874 },
    orientation: 'PORTRAIT',
    source: SOURCE,
    /** Shades of the next screenshots; the last one repeats. */
    frames: [40],
    /** WebDriverAgent's setting snapshotMaxDepth: kept when the bridge ends. */
    depth: 50,
    screenshot: null, // overrides the image (Buffer)
    error: null, // WebDriverAgent error message for every request
    /** 'silent': input is carried out but never answered; 'refuse': it fails with a message that quotes the request. */
    inputAnswer: 'normal',
    /** Its video and sound service (fake-coredevice.ts); null: an iPhone without one. */
    coredevice: null,
    ...options,
  };
  const requests = [];
  /** What reached the simulated screen and keyboard, in order. */
  const input = [];
  const session = { id: null, count: 0, settings: {} };
  /** Ports the bridge connected to on the phone. */
  const ports = [];

  const wda = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (state.wda === 'silent') return;
    const path = req.url.split('?')[0];
    const reply = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ value, sessionId: null }));
    };
    if (state.error) return reply(500, { error: 'unknown error', message: state.error });
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => post(path, body ? JSON.parse(body) : {}, reply));
      return;
    }
    if (req.method !== 'GET') return reply(404, { error: 'unknown command', message: 'Unhandled endpoint' });
    if (path === '/wda/screens') {
      const main = { displayId: 1, isMain: true, scale: 3, bounds: { x: 0, y: 0, width: state.size.width * 3, height: state.size.height * 3 } };
      return reply(200, [{ ...main, displayId: 2, isMain: false, bounds: { x: 0, y: 0, width: 2007, height: 2853 } }, main]);
    }
    if (path === '/wda/screen') return reply(200, { screenSize: state.size, statusBarSize: { width: 402, height: 62 }, scale: 3 });
    if (path === '/orientation') return reply(200, state.orientation);
    if (path === '/source') return reply(200, state.depth < 50 ? { ...state.source, children: [] } : state.source);
    if (path === '/screenshot') {
      const shade = state.frames.length > 1 ? state.frames.shift() : state.frames[0];
      const { width, height } = state.size;
      return reply(200, (state.screenshot ?? png(width, height, shade)).toString('base64').replace(/(.{76})/g, '$1\r\n'));
    }
    return reply(404, { error: 'unknown command', message: 'Unhandled endpoint' });
  });

  function post(path, body, reply) {
    const done = (events, ms) => {
      input.push(...events);
      if (state.inputAnswer !== 'silent') setTimeout(() => reply(200, null), ms);
    };
    if (path === '/wda/homescreen') return done([{ kind: 'home' }], 5);
    if (path === '/session') {
      if (!body.capabilities || typeof body.capabilities !== 'object') return reply(500, { error: 'session not created', message: "'capabilities' is mandatory to create a new session" });
      const wanted = { ...body.capabilities.alwaysMatch, ...body.capabilities.firstMatch?.[0] };
      if (wanted.bundleId || wanted.initialUrl) input.push({ kind: 'app', opened: wanted.bundleId ?? wanted.initialUrl });
      session.count += 1;
      session.id = `SESSION-${session.count}`;
      session.settings = {};
      return reply(200, { sessionId: session.id, capabilities: { device: 'iphone' } });
    }
    const [, id, command] = /^\/session\/([^/]+)(\/.+)$/.exec(path) ?? [];
    if (!id) return reply(404, { error: 'unknown command', message: 'Unhandled endpoint' });
    if (id !== session.id) return reply(404, { error: 'invalid session id', message: 'Session does not exist' });
    if (command === '/appium/settings') {
      state.depth = body.settings.snapshotMaxDepth ?? state.depth;
      return reply(200, Object.assign(session.settings, body.settings));
    }
    if (command === '/wda/element/0/keyboardInput') return done(body.keys.map((k) => ({ kind: 'key', ...k })), 5);
    if (command === '/actions') {
      try {
        if (state.inputAnswer === 'refuse') throw new Error('refused');
        const { events, ms } = perform(body.actions);
        // Without the setting WebDriverAgent waits for animations to cool off.
        return done(events, ms + (session.settings.animationCoolOffTimeout ?? 2) * 1000);
      } catch (err) {
        return reply(500, { error: 'unknown error', message: `${err.message} in ${JSON.stringify(body)}` });
      }
    }
    return reply(404, { error: 'unknown command', message: 'Unhandled endpoint' });
  }

  /** FBW3CActionsSynthesizer: turns an action sequence into what the finger or keyboard does. */
  function perform(sequences) {
    const events = [];
    let total = 0;
    for (const { type, id, parameters, actions } of sequences) {
      if (!id || !actions?.length) throw new Error('missing id or actions');
      if (type === 'key') {
        const special = { '\ue003': '\b', '\ue004': '\t', '\ue006': '\r' };
        const open = [];
        let text = '';
        for (const item of actions) {
          const value = [...new Intl.Segmenter().segment(item.value ?? '')][0]?.segment;
          if (!value) throw new Error('Key value must be present');
          if (item.type === 'keyDown') open.push(value);
          else if (item.type === 'keyUp') {
            if (open.pop() !== value) throw new Error('Key Up is not balanced');
            text += special[value] ?? (/^[\ue000-\ue05d]/.test(value) ? '' : value);
          } else throw new Error('unsupported key action');
        }
        if (open.length) throw new Error('Key Down must have a closing Key Up');
        events.push({ kind: 'type', text });
        total += (text.length / 60) * 1000;
        continue;
      }
      if (type !== 'pointer' || parameters?.pointerType !== 'touch') throw new Error("Only pointer type 'touch' is supported");
      let at = null;
      let path = null;
      let t = 0;
      for (const item of actions) {
        const ms = item.duration ?? 0;
        if (!(ms >= 0)) throw new Error('Duration must be a valid positive number');
        if (item.type === 'pointerMove') {
          if (typeof item.x !== 'number' || typeof item.y !== 'number') throw new Error("Both 'x' and 'y' options should be set");
          const { width, height } = state.size;
          if (item.x < 0 || item.y < 0 || item.x >= width || item.y >= height) throw new Error('outside the screen');
          at = { x: item.x, y: item.y };
        } else if (item.type === 'pointerDown') {
          if (!at || path) throw new Error('pointerDown must follow a pointerMove');
          path = [];
          t = 0;
        } else if (item.type === 'pointerUp') {
          if (!path) throw new Error('Pointer Up must not be the first action');
          events.push({ kind: 'touch', path, ms: t });
          path = null;
          total += ms;
          continue;
        } else if (item.type !== 'pause') throw new Error('unsupported pointer action');
        t += ms;
        total += ms;
        path?.push({ ...at, t });
      }
      if (path) throw new Error('the finger was never lifted');
    }
    return { events, ms: total };
  }

  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    let buffered = Buffer.alloc(0);
    const send = (body) => {
      const xml = plist(body);
      const head = Buffer.alloc(16);
      head.writeUInt32LE(16 + xml.length, 0);
      head.writeUInt32LE(1, 4);
      head.writeUInt32LE(8, 8);
      head.writeUInt32LE(1, 12);
      // In two pieces: a reader must not rely on one packet per message.
      socket.write(head.subarray(0, 10));
      setTimeout(() => socket.write(Buffer.concat([head.subarray(10), xml])), 1);
    };
    const result = (n) => send(`<dict>\n\t<key>MessageType</key>\n\t<string>Result</string>\n\t<key>Number</key>\n\t<integer>${n}</integer>\n</dict>`);
    const onData = (data) => {
      buffered = Buffer.concat([buffered, data]);
      if (buffered.length < 16 || buffered.length < buffered.readUInt32LE(0)) return;
      const request = buffered.toString('utf8', 16, buffered.readUInt32LE(0));
      buffered = buffered.subarray(buffered.readUInt32LE(0));
      const field = (key) => new RegExp(`<key>${key}</key>\\s*<\\w+>([^<]*)<`).exec(request)?.[1];
      if (field('MessageType') === 'ListDevices') {
        const devices = state.devices.map(
          (d) =>
            `<dict><key>DeviceID</key><integer>${d.id}</integer><key>MessageType</key><string>Attached</string><key>Properties</key><dict>` +
            `<key>ConnectionType</key><string>${d.connection ?? 'USB'}</string><key>DeviceID</key><integer>${d.id}</integer>` +
            `<key>SerialNumber</key><string>${d.udid}</string></dict></dict>`,
        );
        send(devices.length ? `<dict><key>DeviceList</key><array>${devices.join('')}</array></dict>` : '<dict><key>DeviceList</key><array/></dict>');
        return;
      }
      if (field('MessageType') === 'ReadPairRecord' && state.coredevice) {
        const record = Object.entries(state.coredevice.pairingRecord()).map(([key, v]) => `<key>${key}</key>${Buffer.isBuffer(v) ? `<data>${v.toString('base64')}</data>` : `<string>${v}</string>`}`);
        send(`<dict><key>PairRecordData</key><data>${plist(`<dict>${record.join('')}</dict>`).toString('base64')}</data></dict>`);
        return;
      }
      if (field('MessageType') !== 'Connect') return result(1);
      const device = state.devices.find((d) => d.id === Number(field('DeviceID')));
      const swapped = Number(field('PortNumber'));
      const port = ((swapped & 0xff) << 8) | (swapped >> 8);
      ports.push(port);
      if (!device) return result(2);
      if (port === 62078) {
        socket.off('data', onData);
        result(0);
        if (!device.silent) socket.on('data', (request) => lockdown(socket, device, request.toString('utf8')));
        return;
      }
      if (state.coredevice && port === state.coredevice.tunnelPort) {
        socket.off('data', onData);
        result(0);
        state.coredevice.attach(socket);
        return;
      }
      if (port === 9100 && state.wda !== false) {
        socket.off('data', onData);
        result(0);
        socket.once('data', () => video(socket));
        return;
      }
      if (port !== 8100 || state.wda === false) return result(3);
      socket.off('data', onData);
      result(0);
      wda.emit('connection', socket);
    };
    socket.on('data', onData);
  });

  /** WebDriverAgent's picture stream (FBMjpegServer): 20 pictures per second here. */
  function video(socket) {
    socket.write('HTTP/1.0 200 OK\r\nServer: WDA MJPEG Server\r\nContent-Type: multipart/x-mixed-replace; boundary=--BoundaryString\r\n\r\n');
    const timer = setInterval(() => {
      const { width, height } = state.size;
      const picture = jpeg(width * 3, height * 3);
      socket.write(`--BoundaryString\r\nContent-type: image/jpeg\r\nContent-Length: ${picture.length}\r\n\r\n`);
      socket.write(picture);
      socket.write('\r\n\r\n');
    }, 50);
    socket.on('close', () => clearInterval(timer));
  }

  function lockdown(socket, device, request) {
    const special = state.coredevice?.lockdown(request);
    const xml = plist(
      special ? `<dict>${special}</dict>` :
      `<dict><key>Request</key><string>GetValue</string><key>Value</key><dict>` +
        `<key>DeviceName</key><string>Sam &amp; Kim’s iPhone</string><key>PasswordProtected</key><true/><key>UniqueChipID</key><integer>123</integer>` +
        `<key>ProductType</key><string>${device.productType}</string><key>ProductVersion</key><string>26.1</string></dict></dict>`,
    );
    const head = Buffer.alloc(4);
    head.writeUInt32BE(xml.length);
    socket.write(Buffer.concat([head, xml]));
  }

  await new Promise((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    state,
    requests,
    input,
    session,
    ports,
    port,
    address: `127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(resolve);
      }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const phone = await startFakeIPhone({ port: Number(process.argv[2] ?? 0) });
  console.log(`SIMULATED iPhone (not a real one): USBMUXD_SOCKET_ADDRESS=${phone.address}`);
}
