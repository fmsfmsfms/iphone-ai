# iPhone AI — Architecture

```
┌──────────────────────── iPhone AI.app (Tauri 2 shell, Rust) ────────────────────────┐
│  • starts the bundled Node.js backend (sidecar) with a per-launch secret token        │
│  • opens the window at http://127.0.0.1:<port>/auth/desktop?token=…                    │
│  • kills the backend process group on quit                                            │
└───────────────┬─────────────────────────────────────────────────────────────────────┘
                │ spawn (stdin pipe = lifetime, stdout "LISTENING <port>")
┌───────────────▼──────────── Backend (Node 22, TypeScript, Fastify) ─────────────────┐
│ http/      REST + WebSocket, auth (desktop token / one-time browser code / remote    │
│            passcode sessions), Host + Origin + CSRF checks, static UI                │
│ device/    DeviceController — ONE serialized lane to the phone: priority queue,      │
│            control lease (manual vs AI vs workflow), emergency-stop latch, live      │
│            geometry checks; LiveCapture — ScreenCaptureKit screenshot frames (/ws/screen)│
│            ScreenStream — throttled screenshot polling when live frames stop          │
│ mcp/       MirroirManager — MCP client (official SDK) for the installed Mirroir      │
│            binary over stdio; parsers for Mirroir's text outputs; project-local      │
│            Mirroir workspace (permissions.json / settings.json)                       │
│ policy/    evaluatePolicy() (pure) + ApprovalBroker                                   │
│ ai/        providers (Anthropic API, Claude Agent SDK, OpenAI, OpenAI-compatible),    │
│            agent toolkit (observe → act → verify), task runner, conversations         │
│ automation/ workflows: storage, step engine, recorder, SKILL.md export                │
│ db/        node:sqlite (WAL) — settings, chats, tasks, approvals, workflows, activity │
│ security/  macOS Keychain secrets (via /usr/bin/security, never on argv)              │
└───────────────┬─────────────────────────────────────────────────────────────────────┘
                │ MCP stdio (JSON-RPC, one request at a time), cwd = app workspace
┌───────────────▼────────────┐        ┌───────────────────────────────┐
│ Mirroir MCP (installed,    │ CGEvent│ Apple iPhone Mirroring.app     │  ⇄  physical iPhone
│ unmodified) v0.40.1        ├───────►│ (window = the phone screen)    │
└────────────────────────────┘ SCK/AX └───────────────▲───────────────┘
 iphone-ai-capture (bundled Swift helper, capture only) ─┘ SCK screenshots → JPEG → backend → UI
 iphone-ai-input (bundled Swift helper) ── CGEvent scroll gesture ("glide") → Mirroring window, one per swipe
```

Swipes are the one input iPhone AI posts itself: Mirroir's `swipe` either crawls or ends with a
~1.4 s momentum tail it waits out, and iOS snaps a paging feed only on a slow lift. The
DeviceController runs `iphone-ai-input glide` (an eased gesture that slows to a stop before the
lift) for `swipe` actions after all its checks, and falls back to Mirroir's `swipe` when the
helper cannot start a gesture (see `device/input-helper.ts`, `shared/src/swipe.ts`).

## Facts about Mirroir that shape the design (verified in its source, v0.40.1)

1. **Strictly serial, no cancellation.** Mirroir reads one JSON-RPC line, runs the tool
   to completion, then reads the next. `notifications/cancelled` is ignored. The only
   way to interrupt an in-flight tool is a signal: SIGTERM/SIGINT/SIGHUP release held
   touches/keys and exit (143/130). SIGKILL would leave input held — never used first.
   → The emergency stop SIGTERMs Mirroir when an input call is executing, then respawns.
2. **Config is read once, from the process cwd first.** `<cwd>/.mirroir-mcp/permissions.json`
   and `settings.json` replace the global ones wholesale. iPhone AI launches Mirroir with
   `cwd = ~/Library/Application Support/iPhone AI/mirroir-workspace` and writes an explicit
   allow list there (empty in Observe-only mode with manual control off), plus a settings
   file that copies the user's global keys (e.g. `keyboardLayout`) and forces local OCR.
   The user's `~/.mirroir-mcp` is never written.
3. **“Read-only” tools have side effects.** `screenshot`/`describe_screen` press the
   Resume button when the session is paused; `describe_screen(scroll:true)` performs real
   swipes; when ScreenCaptureKit fails (no Screen Recording grant) `screenshot` activates
   the Mirroring window (focus steal). → Live polling runs only after `mirroir doctor`
   confirms Screen Recording and the session is connected; paused sessions need a user click.
4. **Coordinates** are macOS points relative to the Mirroring window's top-left; screenshots
   are PNGs at the display backing scale (usually 2×). `status` reports `W×H` and position;
   window *size* is the geometry identity (`geometryId = "WxH"`).
5. **Focus.** Pointer and keyboard tools make iPhone Mirroring frontmost (AppleScript via
   System Events) and never restore focus. The UI shows this; the desktop app can re-focus
   itself after manual actions.
6. **`blockedApps` only guards `launch_app`.** Spotlight + typing, the app switcher and home
   screen taps are not gated by Mirroir — iPhone AI's policy engine enforces blocked apps on
   tap targets, typed text and launches.
7. `open_url` is always refused for the iPhone target; `press_back` always reports success;
   `type_text` falls back to the clipboard (Universal Clipboard) for unmappable characters
   (Arabic, emoji). Success texts mean "events posted", not "the phone reacted" — every AI
   action is followed by an observation.
8. `mirroir test`/`compile` bypass the permission policy and cannot run SKILL.md
   deterministically → workflows run through iPhone AI's own step engine over the MCP
   session; SKILL.md is exported for compatibility.

## Windows (in progress)

macOS and Windows reach the iPhone in different ways, and neither uses the other's:

| | macOS | Windows |
|---|---|---|
| iPhone connection | iPhone Mirroring + Mirroir | iPhone over USB through iPhone AI's own bridge (`packages/server/src/bridge`) |
| Emergency stop during an input | SIGTERM to Mirroir | `notifications/iphone-ai/stop` to the bridge, which exits at once, also while a tool runs. A finger held live is lifted first; every other gesture is one request that ends with the lift. The bridge’s stdin is then closed, and it is killed if still running after 2 s |
| Quit | process group SIGTERM / stdin EOF | stdin EOF; a job object ends everything if the app crashes |
| Desktop app | `src-tauri` | `src-windows`: Tauri with WebView2; also starts go-ios, and with it WebDriverAgent, when an iPhone is plugged in (`phone.rs`) |
| Secrets | Keychain | DPAPI-encrypted `secrets.json` |
| Images for the model | `sips` | System.Drawing through PowerShell, in memory |
| Data directory | `~/Library/Application Support/iPhone AI` | `%LOCALAPPDATA%\iPhone AI` |

The bridge is an MCP server with Mirroir's tool names and text formats, so the policy
engine, approvals, device lane, AI loop and workflows are shared by both platforms.
Windows-only code is behind `isWindows` (`core/windows.ts`); the bridge is used only when
`MirroirManager.usesUsbBridge` is true, which it never is on macOS.

```
backend ──stdio MCP── bridge ──127.0.0.1:27015── Apple's USB service ──cable── iPhone
                                                          ├─ lockdown (model, iOS version)
                                                          └─ WebDriverAgent :8100 (screen, texts, input)

backend ──stdout── stream.ts ──same service and cable─┬─ CoreDevice tunnel (video and sound, iOS 27)
                                                      └─ WebDriverAgent :9100 (pictures, the fallback)
```

- `usb.ts` speaks the usbmux protocol of Apple's USB service. Only `stream.ts` asks it for this
  PC's pairing record, for the encrypted session that the video needs; it stays in memory and is
  never logged or passed on. `usb.ts` ignores devices that are not iPhones or are
  reached over Wi-Fi. With more than one device it could mean, it picks none.
- `screen-reader.ts` reads the screen from WebDriverAgent. `describe.ts` turns the element
  tree into `describe_screen` text; the contents of password fields are left out.
  Where a see-through toolbar makes iOS report a whole window as hidden, positions decide.
  It can only send GET requests to four fixed paths.
- `screen-input.ts` sends touches, keys and the Home command. Its WebDriverAgent session names
  no app, so starting it opens and closes nothing on the phone. `wda.ts` is the HTTP request
  that both use; it never repeats one.
- `stream.ts` is a process of its own that takes the place of the macOS capture helper and
  speaks its protocol, so everything behind `LiveCapture` is the same on both. The only input
  it can send is the user's finger, see below. `coredevice/` is what it needs for Apple's own screen service: the tunnel through the
  cable (`tunnel.ts`), IPv6 TCP and UDP inside it (`net.ts`; no network adapter and no admin
  rights), RemoteXPC (`xpc.ts`, `remote-xpc.ts`), the streams (`display.ts`, `media.ts`), H.265
  packets to pictures (`hevc.ts`) and the AAC-ELD sound decoder (`aac-eld.ts`).
- The browser decodes the H.265 pictures itself (WebCodecs, `packages/web/src/lib/video-player.ts`).
  Each builds on the one before, so `/ws/screen` never leaves one out without waiting for the next
  key picture. JPEGs from WebDriverAgent take over when the video is not possible, or when one of
  the open windows cannot show it.
- While the iPhone's sound is sent, the iPhone itself is silent. So the stream is asked for only
  once a window can really play it (after the first click in a browser), and goes to one window.
  The iPhone can only end all its streams at once: turning the sound off restarts the video.
- **Live touch.** While the iPhone's own video runs, the picture's header says `touch`, and a mouse
  on the phone screen (Tap mode) is a finger: `/ws/screen` carries down, every move and up to
  `device/live-touch.ts`, which passes them on at once through `stream.ts` to Apple's service
  `com.apple.coredevice.hid.indigo` (`coredevice/touch.ts`). It skips the queue of finished
  gestures, but not the rules: `DeviceController.assertTouch` checks them for every report. There
  is one finger. It is lifted by STOP, before any other input, when its window goes away, when the
  video ends, and after 1.5 s without a report (a resting finger is reported every 250 ms). A
  touch that starts within 20 pt of an edge is marked as an edge gesture, which iOS needs for
  Home and the like. The iPhone never answers, and ignores touches without a running video.
  The messages must not be marked “answer wanted”: iOS ends its touch service (`dtuhidd`) for that
  ("Attempted to send non-reply msg … on the reply channel"), and it is gone for seconds.
  Everything else (AI, workflows, keys, Long press and Double tap mode, JPEG pictures, and the
  buttons except those below) uses WebDriverAgent as before.
- **Scrolling.** The mouse wheel, the arrow keys and the Scroll buttons move a live touch by
  themselves (`packages/web/src/lib/phone-scroll.ts`) and lift it while it still moves, so that iOS
  lets lists glide and pages feeds. Without live touch they send the page swipe.
- **App Switcher and opening an app** (`coredevice/control.ts`) use Apple's services on iOS 27.
  While the video runs, `DeviceController` sends the request through `LiveCapture.control` to
  `stream.ts`, which uses the tunnel of the video; otherwise the bridge opens a tunnel for it. The
  App Switcher is a key of Apple's keyboard, sent as a button
  message to the `hid.indigo` service; iOS ignored WebDriverAgent's swipe for it. Apps are found by
  name in the list from `com.apple.coredevice.appservice` and started by bundle id. The list of
  blocked apps is checked for the typed name and again for the app that was found. When the services
  are missing, the swipe and Spotlight are used as before.
- The screen size comes from `/wda/screens`; `/wda/screen` takes 1–2 s on a real iPhone. For
  input, a size read in the last 3 s is used again (`RECENT_STATUS_MS`), and the bridge asks
  only whether the iPhone was turned since; if so, it refuses and nothing is sent.
- For every point of a touch WebDriverAgent looks up the app in front, and reads all of it for
  that (0.5 s) unless its setting `snapshotMaxDepth` is 1 (0.03 s). `screen-input.ts` sets it
  to 1 for touches and back to 50 before texts are read or typed. An emergency stop can leave
  it at 1; reading then gets an app without contents, sets it back and reads again.
- The permission file decides which input tools exist; the bridge refuses all others. Tests never
  use Apple's USB service (`vitest.config.ts`), so they cannot touch an iPhone that is plugged in.
- Page swipes go through the middle 60% of the screen (`touchPageSwipe`): here the finger really
  touches the end points, and near an edge iOS would take it as its own gesture.

## Safety layers (defence in depth)

| Layer | What it enforces |
|---|---|
| Mirroir permission file | Fail-closed allow list; no input tools at all in Observe-only/no-manual mode; `set_network`, `reset_app`, `shake`, `generate_skill`, `hold_keys`, `measure`, `switch_target`, `open_url` always denied; `blockedApps` for `launch_app`. |
| Policy engine (`policy/engine.ts`) | Control mode; allowed AI tools; blocked apps on launches, tap targets and typed text; sensitive keyword rules → approval; credential/OTP screens → typing denied; commit-after-typing (send/submit) → approval; non-http URL schemes. |
| Approval broker | Human decision with timeout; cancelled by STOP; every decision audited. |
| DeviceController | Stop latch; control lease (manual vs AI/workflow); fresh geometry check before every coordinate action (over USB at most 3 s old, plus the bridge's check that the iPhone was not turned); bounds check; per-tool timeouts; Mirroir terminated on timeout. Glide swipes only while the Mirroir permission file allows `swipe`; STOP ends a running glide. |
| Agent toolkit | Max actions, max duration, loop detection (same action on unchanged screen), forced observation after every action, evidence-based verification on finish. |
| UI | Prominent STOP (⌘. and Esc-Esc), current mode always visible, focus-steal notices. |
| Physical | Closing iPhone Mirroring or locking the phone stops all input. |

## Control modes

- **Observe Only** (default): AI tools are `observe_screen`, `wait`, `finish_task`. Mirroir has no input tools unless manual control is enabled.
- **Assisted Control**: every AI action becomes an approval card.
- **AI Mode** (stored as `supervised`): AI acts within the task without approval cards — rules that would ask are waived (kept in the decision for the audit log); denials (blocked apps, deny rules, auth-screen typing, allowed actions, STOP) still apply.

Manual control (clicking the live viewer) is a separate switch, refused while an AI task or workflow holds the control lease (unless it is paused).

## AI loop

```
instruction → observe (describe_screen: OCR elements + gridded screenshot)
  → model chooses a tool (tap element / swipe / type / open app / …)
  → policy → (approval) → DeviceController → Mirroir
  → settle (screenshot settle_ms) → observe again → result + "screen changed?" to the model
  → … until finish_task(status, summary, evidence) → evidence matched against final OCR → verified?
```

Providers: Anthropic API (default Claude path), Claude Code login via the Claude Agent SDK
(opt-in, personal use only — it runs its own loop but calls the same toolkit), OpenAI, and
OpenAI-compatible local servers (LM Studio, vLLM, Ollama). Text-only models receive the OCR
element list instead of images.

## Persistence & privacy

SQLite (`node:sqlite`, WAL) in the app data directory (mode 0700/0600). Screenshots are kept
in memory only, unless “Store screenshots” is enabled (retention-limited). Typed text is
logged only as a character count unless explicitly enabled. API keys live in the macOS
Keychain. Diagnostics exports are redacted.
