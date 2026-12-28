// Two things that WebDriverAgent cannot do well, through Apple's own services
// (iOS 27): opening an app by its bundle id, and the App Switcher, whose swipe
// iOS ignores when it comes from WebDriverAgent. While the video runs, its tunnel
// is used (bridge/stream.ts): on a real iPhone the video twice stopped about 30 s
// after another tunnel was closed. Whether that was the reason is not known.
//
// The request for starting an app and the button message follow go-ios
// (ios/appservice, pull request 843), Copyright (c) 2019 danielpaulus, MIT
// License; the code of the App Switcher key was learned from the documentation
// of ipb (github.com/ipbtools/ipb), MIT License. See THIRD_PARTY_NOTICES.md.

import { checkLaunchName, matchesBlockedApp } from '../../policy/engine.js';
import type { UsbDevice, UsbMux } from '../usb.js';
import { binaryPlist, coreDeviceRequest } from './display.js';
import type { NetStack } from './net.js';
import { listServices, RemoteXpc } from './remote-xpc.js';
import { TOUCH_SERVICE } from './touch.js';
import { openTunnel, type Tunnel } from './tunnel.js';
import { u64 } from './xpc.js';

const APP_SERVICE = 'com.apple.coredevice.appservice';
/** Apple's own keyboard page; its key for the App Switcher. */
const APP_SWITCHER = { usagePage: 0xff01, usageCode: 0x10 };
const BUTTON = { down: 1, up: 2 } as const;
const PRESS_MS = 50;
/** The service must read the last message before the connection closes. */
const CLOSE_MS = 100;
const MIN_PREFIX = 3;

export interface InstalledApp {
  name: string;
  bundleId: string;
}

export type ControlRequest = { do: 'app_switcher' } | { do: 'launch_app'; name: string; blockedApps: readonly string[] };

export interface ControlOutcome {
  ok: boolean;
  text: string;
}

export const BLOCKED = 'This app is blocked: it is on the list “Blocked apps” in Settings, under Permissions. Nothing was sent.';

/** Null: this iPhone cannot do it in this way, and nothing was sent. */
export async function controlPhone(net: NetStack, services: ReadonlyMap<string, number>, request: ControlRequest): Promise<ControlOutcome | null> {
  if (request.do === 'app_switcher') {
    const port = services.get(TOUCH_SERVICE);
    const xpc = port ? await RemoteXpc.open(net, port).catch(() => null) : null;
    if (!xpc) return null;
    await pressAppSwitcher(xpc);
    return { ok: true, text: 'Pressed the App Switcher key' };
  }
  const { name, blockedApps } = request;
  if (checkLaunchName(name, blockedApps)?.kind === 'blocked') return { ok: false, text: BLOCKED };
  const port = services.get(APP_SERVICE);
  const app = port ? findApp(await listApps(net, port).catch(() => []), name) : null;
  if (!port || !app) return null;
  // The app that was found counts too: “Ali” could be a blocked bank.
  if ([app.name, app.bundleId.replaceAll('.', ' ')].some((text) => matchesBlockedApp(text, blockedApps))) return { ok: false, text: BLOCKED };
  try {
    await openApp(net, port, app.bundleId);
    return { ok: true, text: `Opened ${app.name}` };
  } catch {
    return { ok: false, text: `The iPhone did not open ${app.name}. Unlock it and try again.` };
  }
}

/** The same in a tunnel of its own, for when no video is running. */
export async function controlOverOwnTunnel(usb: UsbMux, device: UsbDevice, request: ControlRequest): Promise<ControlOutcome | null> {
  let tunnel: Tunnel;
  try {
    tunnel = await openTunnel(usb, device);
  } catch {
    return null;
  }
  try {
    const services = await listServices(tunnel.net, tunnel.servicePort).catch(() => new Map<string, number>());
    return await controlPhone(tunnel.net, services, request);
  } finally {
    tunnel.close();
  }
}

async function listApps(net: NetStack, port: number): Promise<InstalledApp[]> {
  const list: unknown = await coreDeviceRequest(net, port, 'com.apple.coredevice.feature.listapps', null, {
    includeAppClips: false,
    includeRemovableApps: true,
    includeHiddenApps: false,
    includeInternalApps: false,
    includeDefaultApps: true,
    requireContainerAccess: false,
    includeAppGroupIdentifiers: false,
    includeContainerPaths: false,
  });
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry: { name?: unknown; bundleIdentifier?: unknown } | null) => {
    const { name, bundleIdentifier } = entry ?? {};
    return typeof name === 'string' && typeof bundleIdentifier === 'string' ? [{ name: visible(name), bundleId: bundleIdentifier }] : [];
  });
}

/** Opens the app, or brings it back as it was. */
async function openApp(net: NetStack, port: number, bundleId: string): Promise<void> {
  await coreDeviceRequest(net, port, 'com.apple.coredevice.feature.launchapplication', null, {
    applicationSpecifier: { bundleIdentifier: { _0: bundleId } },
    options: {
      arguments: [],
      environmentVariables: {},
      platformSpecificOptions: binaryPlist({}),
      standardIOUsesPseudoterminals: true,
      startStopped: false,
      terminateExisting: false,
      user: { active: true },
      workingDirectory: null,
    },
    standardIOIdentifiers: {},
  });
}

/** The iPhone does not answer: whether the App Switcher opened shows only on the screen. */
async function pressAppSwitcher(xpc: RemoteXpc): Promise<void> {
  for (const state of [BUTTON.down, BUTTON.up]) {
    xpc.send({
      messageType: 'IndigoButtonEvent',
      payload: { state: u64(state), usagePage: u64(APP_SWITCHER.usagePage), usageCode: u64(APP_SWITCHER.usageCode) },
      featureIdentifier: 'com.apple.coredevice.feature.remote.hid.button',
    });
    await new Promise((resolve) => setTimeout(resolve, state === BUTTON.down ? PRESS_MS : CLOSE_MS));
  }
  xpc.close();
}

/** Some names begin with an invisible mark for the direction of the text. */
const visible = (name: string) => name.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
const compact = (name: string) =>
  name
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]/gu, '')
    .toLowerCase();

/** The app a user means: its name, or the shortest name that begins like this. Upper and lower case, spaces and signs do not matter. */
export function findApp(apps: readonly InstalledApp[], wanted: string): InstalledApp | null {
  const query = compact(wanted);
  if (!query) return null;
  const exact = apps.find((app) => compact(app.name) === query);
  if (exact || query.length < MIN_PREFIX) return exact ?? null;
  return apps.filter((app) => compact(app.name).startsWith(query)).sort((a, b) => a.name.length - b.name.length)[0] ?? null;
}
