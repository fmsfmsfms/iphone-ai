// 2. Live Control: real frames, honest polling numbers, manual control behind
//    a confirmation, a click on the viewer becomes a tap at the right point.
// 3. With manual control off, touches are disabled and refused.
// 11. Paused / not running iPhone Mirroring states.
// Plus: taps still map correctly after the Mirroring window changes size.

import { expect, test } from '@playwright/test';

import {
  apiFetch,
  callsSince,
  describeScreen,
  findElement,
  frameNaturalSize,
  getSettings,
  INPUT_TOOLS,
  login,
  mockStarts,
  openRoute,
  readCalls,
  resetState,
  setControl,
  viewerImage,
  viewerPointFor,
  viewerSrc,
  waitForCall,
  waitForRestartAfter,
  writeMockState,
} from './helpers';

test.beforeEach(async ({ page }) => {
  await login(page);
  await resetState(page);
  await openRoute(page, '#/live');
  await expect(page.getByRole('region', { name: 'iPhone screen' })).toBeVisible();
  await expect(viewerImage(page)).toBeVisible();
});

test('the panels beside the phone can be hidden, stay hidden, and come back as wide as before', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 850 });
  const widthOf = (id: string) => page.locator(`[data-panel][id="${id}"]`).evaluate((el) => Math.round(el.getBoundingClientRect().width));
  const press = (name: string) => page.getByRole('button', { name, exact: true }).click();
  // Not the default width: one that the user dragged.
  const before = await widthOf('device');
  const separator = (await page.getByRole('separator').first().boundingBox())!;
  await page.mouse.move(separator.x, 400);
  await page.mouse.down();
  await page.mouse.move(separator.x + 60, 400, { steps: 5 });
  await page.mouse.up();
  const [device, assistant, viewer] = await Promise.all([widthOf('device'), widthOf('assistant'), widthOf('viewer')]);
  expect(device).toBeGreaterThan(before + 40);

  await press('Hide the device panel');
  await press('Hide the assistant panel');
  await expect.poll(() => widthOf('device')).toBe(0);
  await expect.poll(() => widthOf('assistant')).toBe(0);
  expect(await widthOf('viewer')).toBeGreaterThanOrEqual(viewer + device + assistant - 2);
  await expect(page.locator('[data-panel][id="device"] [inert]')).toHaveCount(1); // Tab does not go there
  await expect(viewerImage(page)).toBeVisible();

  await page.waitForTimeout(400); // the layout is saved
  await page.reload();
  await expect(page.getByRole('button', { name: 'Show the device panel' })).toBeVisible();
  expect([await widthOf('device'), await widthOf('assistant')]).toEqual([0, 0]);

  await press('Show the assistant panel');
  await expect.poll(async () => Math.abs((await widthOf('assistant')) - assistant)).toBeLessThanOrEqual(2);
  await page.keyboard.press('['); // the same by keyboard
  await expect.poll(async () => Math.abs((await widthOf('device')) - device)).toBeLessThanOrEqual(2);
  await expect(page.locator('[data-panel] [inert]')).toHaveCount(0);
  await page.keyboard.press(']');
  await expect.poll(() => widthOf('assistant')).toBe(0);
});

test('the Phone page: only the phone, with controls below that can be hidden', async ({ page }) => {
  await page.getByRole('navigation').getByRole('button', { name: 'Phone', exact: true }).click();
  const phone = page.getByRole('region', { name: 'Phone' });
  const controls = page.getByRole('group', { name: 'Phone controls' });
  await expect(viewerImage(page)).toBeVisible();
  await expect(page.locator('[data-panel]')).toHaveCount(0);
  // Manual control is off: it can be turned on right here.
  await expect(controls.getByRole('button', { name: 'Home' }).last()).toBeDisabled();
  const starts = mockStarts();
  await phone.getByRole('button', { name: 'Turn on manual control' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Turn on' }).click();
  await waitForRestartAfter(page, starts);
  await expect(controls.getByRole('button', { name: 'Home' })).toBeEnabled();

  const pressed = async (name: string, tool: string) => {
    const mark = readCalls().length;
    await controls.getByRole('button', { name }).click();
    return waitForCall((c) => c.name === tool, { since: mark, message: `${name}: no ${tool}` });
  };
  await pressed('App Switcher', 'press_app_switcher');
  await pressed('Home', 'press_home');
  // Down is further down: the finger goes up.
  const swipe = (await pressed('Scroll down', 'swipe')).args as { from_y: number; to_y: number };
  expect(swipe.to_y).toBeLessThan(swipe.from_y);

  await controls.getByRole('button', { name: 'Open an app' }).click();
  await expect(page.getByPlaceholder('e.g. Settings')).toBeFocused();
  const mark = readCalls().length;
  await page.keyboard.type('Settings');
  await page.keyboard.press('Enter');
  expect((await waitForCall((c) => c.name === 'launch_app', { since: mark })).args.name).toBe('Settings');
  await expect(page.getByPlaceholder('e.g. Settings')).toHaveCount(0);

  // Without the controls the phone is bigger, also after a restart.
  const heightOf = async () => (await page.locator('.phone-screen').boundingBox())!.height;
  const small = await heightOf();
  await page.getByRole('button', { name: 'Hide the controls' }).click();
  await expect(controls).toHaveCount(0);
  await expect.poll(heightOf).toBeGreaterThan(small + 30);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Show the controls' })).toBeVisible();
  await page.keyboard.press('t'); // brings them back, ready to type
  await expect(page.getByPlaceholder('Type into the focused field…')).toBeFocused();
});

test('the viewer shows real frames with honest polling numbers, and a click taps the phone', async ({ page }) => {
  // Frames are the mock's real PNGs at the 2× backing scale of a 410×898 pt window.
  await expect.poll(() => frameNaturalSize(page)).toEqual({ width: 820, height: 1796 });
  await expect(page.getByText(/^Polling · \d+(\.\d)? fps · \d+ ms$/)).toBeVisible();
  await expect(page.getByText('Polling screenshots — not video.')).toBeVisible();
  await expect(page.getByText(/^2× \(820 × 1,?796 px\)$/)).toBeVisible();
  await expect(page.getByText('Touch off', { exact: true })).toBeVisible();

  // Turning manual control on asks first; nothing changes until confirmed.
  await page.getByText('Allow manual control').click();
  const dialog = page.getByRole('alertdialog', { name: 'Turn on manual control?' });
  await expect(dialog).toBeVisible();
  expect((await getSettings(page)).permissions.manualControlEnabled).toBe(false);
  const starts = mockStarts();
  await dialog.getByRole('button', { name: 'Turn on' }).click();
  await expect(dialog).toBeHidden();
  await waitForRestartAfter(page, starts); // Mirroir reloads its permission file with input allowed
  expect((await getSettings(page)).permissions.manualControlEnabled).toBe(true);
  await expect(page.getByText('Touch on', { exact: true })).toBeVisible();
  const surface = page.getByRole('application', { name: 'iPhone screen — click to tap, drag to swipe' });
  await expect(surface).toBeVisible();

  // Where the mock Home Screen's "Settings" icon is, in window points.
  const home = await describeScreen(page);
  const settingsIcon = findElement(home, 'Settings');
  expect(home.geometry?.widthPt).toBe(410);

  const mark = readCalls().length;
  const before = await viewerSrc(page);
  const point = await viewerPointFor(page, settingsIcon, home.geometry!.widthPt);
  await page.mouse.click(point.x, point.y);

  const tap = await waitForCall((c) => c.name === 'tap', { since: mark, message: 'no tap reached the mock' });
  expect(Math.abs(Number(tap.args.x) - settingsIcon.x)).toBeLessThanOrEqual(4);
  expect(Math.abs(Number(tap.args.y) - settingsIcon.y)).toBeLessThanOrEqual(4);
  // Exactly one input call for one click.
  expect(callsSince(mark).filter((c) => INPUT_TOOLS.has(c.name))).toHaveLength(1);

  // The next frame shows the Settings screen.
  await expect.poll(() => viewerSrc(page), { message: 'a new frame after the tap' }).not.toBe(before);
  await expect.poll(async () => (await describeScreen(page)).rawText, { message: 'Settings opened' }).toContain('"Wi-Fi"');
});

test('touches are disabled and refused while manual control is off', async ({ page }) => {
  expect((await getSettings(page)).permissions.manualControlEnabled).toBe(false);
  await expect(page.getByText('Touch off', { exact: true })).toBeVisible();
  await expect(page.getByRole('application', { name: /click to tap/ })).toHaveCount(0);
  await expect(page.getByText('Turn on to tap, swipe and type on your iPhone from here.')).toBeVisible();
  await expect(page.locator('button', { hasText: /^Home$/ })).toBeDisabled();

  const home = await describeScreen(page);
  const settingsIcon = findElement(home, 'Settings');
  const mark = readCalls().length;
  const point = await viewerPointFor(page, settingsIcon, home.geometry!.widthPt);
  await page.mouse.click(point.x, point.y);
  await page.mouse.down({ button: 'left' });
  await page.mouse.move(point.x, point.y - 200, { steps: 5 });
  await page.mouse.up({ button: 'left' });

  // The API refuses manual input too (policy), and Mirroir never sees it.
  const res = await apiFetch(page, 'POST', '/api/control/action', {
    action: { kind: 'tap', x: settingsIcon.x, y: settingsIcon.y },
    geometryId: home.geometry?.geometryId ?? null,
    frameSeq: null,
  });
  expect(res.status()).toBe(403);
  expect(((await res.json()) as { error: { code: string } }).error.code).toBe('policy_denied');

  await page.waitForTimeout(1500);
  expect(callsSince(mark).filter((c) => INPUT_TOOLS.has(c.name))).toEqual([]);
  expect((await describeScreen(page)).rawText).not.toContain('"Wi-Fi"');
});

test('paused and not-running iPhone Mirroring show what to do next', async ({ page }) => {
  await expect.poll(() => frameNaturalSize(page)).toEqual({ width: 820, height: 1796 });
  const viewer = page.getByRole('region', { name: 'iPhone screen' });

  writeMockState({ mirroring: 'paused' });
  await expect(viewer.getByText('iPhone Mirroring is paused', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(viewer.getByText('Lock your iPhone and keep it nearby, then click Resume to continue the session.')).toBeVisible();
  await expect(viewer.getByRole('button', { name: 'Resume' })).toBeVisible();
  await expect(page.getByRole('banner', { name: 'Status' }).getByRole('button', { name: 'Mirroring paused' })).toBeVisible();

  writeMockState({ mirroring: 'not_running' });
  await expect(viewer.getByText(/^iPhone Mirroring isn.t open$/)).toBeVisible({ timeout: 20_000 });
  await expect(viewer.getByText('Open Apple’s iPhone Mirroring app on this Mac to see your iPhone here.')).toBeVisible();
  // The reconnect button is there (not clicked: it would launch the real iPhone Mirroring app).
  const overlayButton = viewer.locator('.phone-screen').getByRole('button', { name: 'Open iPhone Mirroring' });
  await expect(overlayButton).toBeVisible();
  await expect(overlayButton).toBeEnabled();
  await expect(page.getByRole('banner', { name: 'Status' }).getByRole('button', { name: 'Mirroring not running' })).toBeVisible();
});

test('after the Mirroring window changes size, a click still taps the right element', async ({ page }) => {
  await setControl(page, { manual: true });
  await expect(page.getByText('Touch on', { exact: true })).toBeVisible();
  await expect.poll(() => frameNaturalSize(page)).toEqual({ width: 820, height: 1796 });

  // A bigger window (e.g. another iPhone model): frames, geometry and coordinates all change.
  writeMockState({ window: '430x932' });
  await expect.poll(() => frameNaturalSize(page), { timeout: 20_000 }).toEqual({ width: 860, height: 1864 });
  await expect(page.getByText('430 × 932 pt')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Touch on', { exact: true })).toBeVisible();

  const home = await describeScreen(page);
  expect(home.geometry?.geometryId).toBe('430x932');
  const settingsIcon = findElement(home, 'Settings');
  const mark = readCalls().length;
  const point = await viewerPointFor(page, settingsIcon, home.geometry!.widthPt);
  await page.mouse.click(point.x, point.y);

  const tap = await waitForCall((c) => c.name === 'tap', { since: mark, message: 'no tap reached the mock' });
  expect(Math.abs(Number(tap.args.x) - settingsIcon.x)).toBeLessThanOrEqual(4);
  expect(Math.abs(Number(tap.args.y) - settingsIcon.y)).toBeLessThanOrEqual(4);
  await expect.poll(async () => (await describeScreen(page)).rawText, { message: 'Settings opened' }).toContain('"Wi-Fi"');
});
