// Touches and typing through WebDriverAgent (contracts read from its source,
// v16.15.3). Only main.ts uses this, and only when input is allowed at all
// (command.ts: usbInputAllowed) and by the app's permission file.
//
// • Every gesture is sent as one complete request that ends with the finger
//   lifted, so a touch can never stay held, whatever happens to this process.
// • Nothing is ever repeated after it was sent. The one exception is a request
//   refused because WebDriverAgent does not know our session: it did nothing.
// • Typing goes through /actions, not /wda/keys: the latter writes the first 12
//   characters into WebDriverAgent's log. It is sent in short pieces, so that
//   the emergency stop (which ends this process) stops the rest.

import type { UsbDevice, UsbMux } from './usb.js';
import { WdaError, wdaRequest, type WdaAnswer } from './wda.js';

export interface Point {
  x: number;
  y: number;
}
export type TouchStep = { move: Point; ms: number } | { down: true } | { up: true } | { hold: number };

/** WebDriver codes that WebDriverAgent types as the key itself. */
export const KEY_CODES: Readonly<Record<string, string>> = { return: '\ue006', enter: '\ue006', tab: '\ue004', delete: '\ue003', space: ' ' };
/** XCUIKeyboardKey names, for keys that /actions does not know. */
const KEY_NAMES: Readonly<Record<string, string>> = {
  return: 'XCUIKeyboardKeyReturn',
  enter: 'XCUIKeyboardKeyReturn',
  tab: 'XCUIKeyboardKeyTab',
  delete: 'XCUIKeyboardKeyDelete',
  space: 'XCUIKeyboardKeySpace',
  escape: 'XCUIKeyboardKeyEscape',
  up: 'XCUIKeyboardKeyUpArrow',
  down: 'XCUIKeyboardKeyDownArrow',
  left: 'XCUIKeyboardKeyLeftArrow',
  right: 'XCUIKeyboardKeyRightArrow',
};
/** XCUIKeyModifierFlags. */
const MODIFIERS: Readonly<Record<string, number>> = { shift: 2, control: 4, option: 8, command: 16 };

/** Characters per request while typing (about a third of a second at 60 per second). */
const TYPE_PIECE = 20;

/** A refusal to send, or a failure reported by the phone. The message never contains typed text. */
export class InputError extends Error {}

export class ScreenInput {
  private session: { deviceId: number; id: string } | null = null;

  constructor(private readonly usb: UsbMux) {}

  async touch(device: UsbDevice, steps: TouchStep[], deadline: number): Promise<void> {
    const round = (n: number) => Math.round(n * 10) / 10;
    const actions = steps.map((step) => {
      if ('move' in step) return { type: 'pointerMove', duration: Math.round(step.ms), x: round(step.move.x), y: round(step.move.y) };
      if ('hold' in step) return { type: 'pause', duration: Math.round(step.hold) };
      return { type: 'down' in step ? 'pointerDown' : 'pointerUp', button: 0 };
    });
    await this.inSession(device, '/actions', { actions: [{ type: 'pointer', id: 'finger', parameters: { pointerType: 'touch' }, actions }] }, deadline);
  }

  /** Types into whatever field has the keyboard. Resolves to the number of characters sent. */
  async type(device: UsbDevice, text: string, deadline: number): Promise<number> {
    const characters = typeable(text);
    for (let i = 0; i < characters.length; i += TYPE_PIECE) {
      if (Date.now() >= deadline) throw new InputError(`Typing took too long: ${i} of ${characters.length} characters were sent.`);
      try {
        await this.keys(device, characters.slice(i, i + TYPE_PIECE), deadline);
      } catch (err) {
        if (i === 0) throw err;
        throw new InputError(`Typing stopped after about ${i} of ${characters.length} characters. Look at the field before typing again.`);
      }
    }
    return characters.length;
  }

  async press(device: UsbDevice, key: string, modifiers: readonly string[], deadline: number): Promise<void> {
    const name = key.toLowerCase();
    let flags = 0;
    for (const modifier of modifiers) {
      const flag = Object.hasOwn(MODIFIERS, modifier) ? MODIFIERS[modifier]! : null;
      if (flag === null) throw new InputError(`Unknown modifier key "${modifier}".`);
      flags |= flag;
    }
    const named = Object.hasOwn(KEY_NAMES, name);
    if (!named && typeable(key).length !== 1) throw new InputError('Unknown key.');
    if (flags === 0 && !(named && !Object.hasOwn(KEY_CODES, name))) return this.keys(device, [named ? KEY_CODES[name]! : key], deadline);
    await this.inSession(device, '/wda/element/0/keyboardInput', { keys: [{ key: named ? KEY_NAMES[name] : key, modifierFlags: flags }] }, deadline);
  }

  async home(device: UsbDevice, deadline: number): Promise<void> {
    check(await wdaRequest(this.usb, device, 'POST', '/wda/homescreen', {}, left(deadline)));
  }

  private async keys(device: UsbDevice, characters: string[], deadline: number): Promise<void> {
    const actions = characters.flatMap((value) => [{ type: 'keyDown', value }, { type: 'keyUp', value }]);
    await this.inSession(device, '/actions', { actions: [{ type: 'key', id: 'keyboard', actions }] }, deadline);
  }

  private async inSession(device: UsbDevice, path: string, body: unknown, deadline: number): Promise<void> {
    const send = async () => wdaRequest(this.usb, device, 'POST', `/session/${await this.sessionId(device, deadline)}${path}`, body, left(deadline));
    let answer = await send();
    if (errorCode(answer) === 'invalid session id') {
      this.session = null;
      answer = await send();
    }
    check(answer);
  }

  /** Our session: it names no app, so starting it opens, closes and accepts nothing on the phone. */
  private async sessionId(device: UsbDevice, deadline: number): Promise<string> {
    if (this.session?.deviceId === device.id) return this.session.id;
    const created = await wdaRequest(this.usb, device, 'POST', '/session', { capabilities: { alwaysMatch: { shouldTerminateApp: false }, firstMatch: [{}] } }, left(deadline));
    check(created);
    const id = (created.value as { sessionId?: unknown } | null)?.sessionId;
    if (typeof id !== 'string' || !/^[\w-]+$/.test(id)) throw new WdaError('bad_answer', 'WebDriverAgent did not start an input session.');
    // Do not wait for the app to come to rest before and after every touch (videos never do).
    check(await wdaRequest(this.usb, device, 'POST', `/session/${id}/appium/settings`, { settings: { waitForIdleTimeout: 0, animationCoolOffTimeout: 0 } }, left(deadline)));
    this.session = { deviceId: device.id, id };
    return id;
  }
}

/**
 * The characters of a text, as WebDriverAgent takes them. Refuses control
 * characters and the private-use codes that WebDriverAgent would turn into keys
 * (Backspace, Return, …): those would be keys that no policy rule has seen.
 */
export function typeable(text: string): string[] {
  const clean = text.replace(/\r\n?/g, '\n');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b-\u001f\u007f\ue000-\uf8ff]/.test(clean)) throw new InputError('The text contains characters that cannot be typed. Nothing was typed.');
  return [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(clean)].map((s) => s.segment);
}

const left = (deadline: number) => Math.max(500, deadline - Date.now());
const errorCode = (answer: WdaAnswer) => (answer.status === 200 ? null : ((answer.value as { error?: unknown } | null)?.error ?? 'unknown error'));

/** WebDriverAgent's own message is not passed on: it can quote the request, and so typed text. */
function check(answer: WdaAnswer): void {
  const code = errorCode(answer);
  if (code !== null) throw new InputError(`WebDriverAgent could not do this (${String(code).slice(0, 60)}).`);
}
