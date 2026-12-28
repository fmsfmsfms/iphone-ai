# Setup & Usage

## 1. Prerequisites

| Requirement | How to check |
|---|---|
| macOS 15+ (Apple silicon) | Apple menu → About This Mac |
| iPhone Mirroring paired with your iPhone | Open **iPhone Mirroring** — you should see your phone |
| Mirroir installed | `mirroir doctor` in Terminal (binary at `/opt/homebrew/bin/mirroir`) |
| Node.js 22.13+ and pnpm 10 (to build) | `node -v`, `pnpm -v` |
| Rust toolchain + Xcode command line tools (to package) | `cargo --version`, `xcode-select -p` |

iPhone AI does not install or modify Mirroir. It launches the installed binary with its own
project-local configuration (see [Security](SECURITY.md)).

## 2. Build the app

```bash
pnpm install
pnpm package:mac -- --install
```

This builds the UI and backend, bundles the official Node.js runtime and (optionally) the
Claude Code engine, and produces **`release/iPhone AI.app`** (removed again by `--install`
once the copy in /Applications is verified). Pass `-- --no-claude-code`
to skip the ~240 MB Claude Code engine if you will not use the "Claude Code login"
provider.

Signing: the script uses `APPLE_SIGNING_IDENTITY` or auto-detects a "Developer ID
Application" / "Apple Development" identity in your keychain. A stable identity matters:
macOS privacy permissions are tied to the signature, so ad-hoc builds lose their grants
after every rebuild. If macOS asks whether `codesign` may use your key, choose **Always Allow**.

`--install` copies it to **`/Applications/iPhone AI.app`** (quit iPhone AI first when
rebuilding) and deletes the build copies, so Spotlight and the Dock offer only one
iPhone AI. Always launch that copy: macOS privacy protection blocks an app inside
`~/Documents`, `~/Desktop`, `~/Downloads` or iCloud Drive from reading its own bundled
server until a prompt is answered. A copy started from there opens
/Applications/iPhone AI.app instead when that one is the same version or newer; otherwise it
asks you to install it.
The packaging script downloads the official Node.js runtime from nodejs.org and verifies its
SHA-256 against nodejs.org's published checksums before bundling it.

## 3. First launch

1. Open **iPhone AI**. It starts its backend and Mirroir automatically.
2. Follow **Dashboard → Setup checklist**:
   - **iPhone Mirroring** — click *Open iPhone Mirroring* and approve on the iPhone if asked,
     then **lock the iPhone** and keep it nearby (iPhone Mirroring only runs while it is locked).
   - **Screen Recording** — *Open settings*, enable **iPhone AI**, then **quit and reopen** iPhone AI.
   - **Accessibility** — *Open settings*, enable **iPhone AI** (Mirroir's input and iPhone AI's
     own swipe helper both use it).
   - **Automation** — the first time input is sent, macOS asks whether iPhone AI may
     control **System Events**; allow it (Mirroir uses it to bring the Mirroring window forward).
   - **AI provider** — Settings → AI Providers (see below).
3. Keep iPhone AI and iPhone Mirroring in the **same macOS Space**. Input actions bring the
   iPhone Mirroring window to the front (macOS delivers input only to the frontmost app);
   iPhone AI can bring itself back afterwards (Settings → General).

## 4. Live Control

- The center viewer shows the phone screen **live** (ScreenCaptureKit screenshots, 10 fps
  by default, up to 15) once iPhone AI has Screen Recording permission. Without it, it falls back to
  polled screenshots (≈2 fps). The panel shows the source and the measured FPS/latency.
- The panels on both sides of the phone can be hidden with the small arrows beside it, or with
  `[` (left) and `]` (right). iPhone AI remembers which ones you hid.
- Turn on **Manual control** (left panel or `M`) to interact: click = tap, drag = swipe (sent
  when you release; a flick — released while still moving — pages feeds like TikTok to the
  next item in about 3 s, a drag you stop before releasing scrolls exactly that far),
  arrow keys page (↑ = next item), a drag in Long press mode = click-drag for sliders,
  and Long-press / Double-tap modes. Home, Back, App Switcher,
  Spotlight, Open app, and a text field for typing are in the left panel.
- On Windows with the smooth video, the mouse is a finger on the iPhone while you hold the button:
  what you drag moves along, holding is a long press, and a swipe up from the bottom edge goes Home.
- On Windows the mouse wheel over the phone scrolls it, and so do the arrow keys and the *Scroll*
  buttons: ↓ is further down, or the next video. The keys work anywhere on the page, except while
  you type in a text field.
- **Phone** (in the left menu) shows only the iPhone, with the control buttons below it. The small
  arrow under them, or `C`, hides them.
- Touches are refused if the iPhone Mirroring window changed size since the frame you
  clicked on — refresh and try again.

## 5. AI providers

| Provider | Setup |
|---|---|
| Claude (Anthropic API) — default | Add an API key from console.anthropic.com. Default model `claude-opus-5-5`. |
| Claude (Claude Code login) | Personal use only. Sign in to Claude Code on this Mac (`claude` → login) or store an API key; *Test connection* shows the status. |
| OpenAI | Add an API key from platform.openai.com (a ChatGPT subscription does not include API access). Pick a vision + tool-calling model. |
| LM Studio / Ollama / vLLM | Start the server, set the base URL, *Fetch models*, choose a model that supports tool calling. Turn **vision** on only for vision models. |

Keys are stored in the macOS Keychain. Switch the active provider any time from the top
bar or the Assistant page — no restart needed. Text-only models can use a separate
"screen understanding" vision provider.

## 6. Control modes

| Mode | What the AI can do |
|---|---|
| **Observe Only** (default) | Look and describe. No input. |
| **Assisted Control** | Proposes each action; you approve or reject every one. |
| **AI Mode** | Acts on its own within the task and never asks for approval; blocked actions still never run. |

**STOP AI CONTROL** (red button, `⌘.`, or `Esc Esc`) stops everything immediately. See
[Security](SECURITY.md) for exactly what it does.

## 7. Automations

Automations → *New workflow* or *Suggest with AI* or *Record*:
- Steps refer to **visible text** ("Tap “Wi-Fi”"), resolved live on screen.
- *Record* captures what you do in Live Control and converts taps on labelled elements
  into text-based steps.
- Add **checkpoints** to require your approval mid-run; AI steps can handle variable screens.
- Runs need Assisted Control or AI Mode. Pause, resume, stop, and retry (from the failed
  step) are available; every run is kept in the history with per-step results.
- *Export SKILL.md* writes the workflow in Mirroir's skill format into iPhone AI's Mirroir
  workspace.

Unattended or scheduled runs are intentionally disabled.

## 8. Remote dashboard (optional)

Settings → Remote Access: set a passcode, choose your Tailscale address, enable. Open the
shown URL from another computer on your tailnet and sign in with the passcode. Remote
sessions are view-only unless you allow control; revoke them any time. The Mac always does
the phone control; the remote page shows whether iPhone Mirroring is actually connected.

## 9. Development

```bash
pnpm dev                 # backend (tsx watch, port 47823) + Vite UI (5173)
pnpm test                # unit/integration tests (mock Mirroir; no phone needed)
pnpm test:e2e            # browser end-to-end tests against the mock backend
pnpm test:device         # REAL-device read-only checks (needs a connected iPhone)
pnpm typecheck
```

In development the data directory is `./.data` and macOS permissions apply to the
terminal app that runs `pnpm dev`.

### Windows (in progress)

iPhone AI for Windows shows and controls an iPhone connected by USB. `pnpm dev` and all
automated tests run on Windows too. The macOS version is not affected; it keeps using iPhone Mirroring and Mirroir, never USB.

**Building and installing the app.** Needs Node.js 22.13 or later from nodejs.org, pnpm, Rust with
the Visual Studio build tools, and WebView2 (part of Windows 11):

```powershell
pnpm install
```

```powershell
pnpm package:win -- --go-ios <path to ios.exe>
```

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-win.ps1
```

The app is installed for your user in `%LOCALAPPDATA%\Programs\iPhone AI`, with icons on the
desktop and in the Start menu. Run the last two commands again to update it. It is not signed, so
another PC may warn about it. To uninstall, delete that folder and the icons; your data is in
`%LOCALAPPDATA%\iPhone AI`.

With go-ios and a file `%LOCALAPPDATA%\iPhone AI\iphone-connection.json` that names your own
WebDriverAgent, the app does step 4 below by itself whenever an iPhone is plugged in, and ends
WebDriverAgent when its window closes:

```json
{ "bundleId": "<your id>.xctrunner" }
```

**Connecting an iPhone by USB** (done once on 2026-12-28 with an iPhone on iOS 27.3.1; see
TESTING):

1. Install **Apple Devices** from the Microsoft Store and open it once: it contains Apple's USB
   driver and service. Plug the iPhone in, unlock it and tap *Trust*. iPhone AI now shows the
   connection, and says that WebDriverAgent is missing.
2. Turn on *Developer Mode* on the iPhone (Settings → Privacy & Security).
3. Install [WebDriverAgent](https://github.com/appium/WebDriverAgent) on the iPhone. It is the
   open-source app that reads the screen, and must be signed with your own Apple developer
   certificate. The tested way is Xcode on a Mac: set your team and a bundle id of your own on
   the `WebDriverAgentRunner` target, run Product → Test once, and stop it when the log shows
   `ServerURLHere`. Then move the iPhone to the PC **without restarting it**.
4. Start it with [go-ios](https://github.com/danielpaulus/go-ios), keeping both commands
   running (the tunnel is for iOS 17 and later). Use the bundle id you signed it with:

   ```powershell
   ios tunnel start --userspace
   ```

   ```powershell
   ios runwda --bundleid=<your id>.xctrunner --testrunnerbundleid=<your id>.xctrunner --xctestconfig=WebDriverAgentRunner.xctest --env USE_IP=127.0.0.1
   ```

   Keep `USE_IP=127.0.0.1`: WebDriverAgent has no password, and without it other devices on
   the same Wi-Fi may be able to control the iPhone while it runs. The setting is not saved on
   the iPhone, so it is needed at every start.
5. When you are done, press Ctrl+C in both windows. iPhone AI then says that WebDriverAgent is
   not running.

- If `runwda` fails after the iPhone was restarted, Apple's developer files have to be loaded
  again: start the test from Xcode once more, or try `ios image auto` (not tried here; go-ios
  1.3.2 has an open problem with it on newer iPhones, danielpaulus/go-ios issue 881).
- Do not use go-ios's `--log-output` for long: the log grew by about 8 MB a minute and may
  contain texts from the screen. go-ios also writes `selfIdentity.plist` to the folder it is
  started in; keep that file private.

To try the UI on Windows with the simulated phone from the tests (PowerShell):

```powershell
$env:IPHONE_AI_MIRROIR_MOCK = "$PWD\packages\server\test\mock-mirroir\server.mjs"
pnpm dev
```

- The development data directory is `%LOCALAPPDATA%\iPhone AI Dev`, outside the repository, so
  that a OneDrive-synced folder never uploads the database, screenshots or keys.
- If port 5173 is taken, the UI moves to the next free port; open the address it prints.
- `E2E_BROWSER_CHANNEL=chrome` (or `msedge`) runs `pnpm test:e2e` in the installed browser
  instead of Playwright's own.
