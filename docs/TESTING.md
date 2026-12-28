# Testing & Verification Report

Three kinds of evidence are kept strictly apart:

| Label | Meaning |
|---|---|
| **MOCK** | Against `packages/server/test/mock-mirroir/server.mjs`, a stand-in that reproduces mirroir-mcp 0.40.1's tool catalogue, permission rules and output formats with a simulated phone. No iPhone involved. |
| **REAL-MIRROIR** | Against the installed Mirroir binary (`/opt/homebrew/bin/mirroir` → `~/mirroir-mcp/.build/release/mirroir-mcp`), read-only, without input to a phone. |
| **REAL-DEVICE** | Against the physical iPhone, through iPhone Mirroring (macOS) or USB (Windows). |

## Automated suites

Last full run: 2026-10-15, v0.8.0, with the official Node 22 toolchain (`source scripts/env.sh`).

| Suite | Command | Result |
|---|---|---|
| Backend unit + integration (MOCK) | `pnpm --filter @iphone-ai/server test` | 595 passed (incl. the input helper against a fake helper, and the real Swift helper's dry runs) (43 files, incl. the real capture helper's --test-pattern against the backend parser, and approval re-checks replayed from recorded real-device screens) |
| UI unit (jsdom) | `pnpm --filter @iphone-ai/web test` | 329 passed (33 files) |
| Browser E2E (Playwright, MOCK backend + scripted model) | `pnpm test:e2e` | 24 passed (incl. the Live Control assistant panel: one scroller, approvals in view) |
| Tauri shell (Rust) | `cd src-tauri && cargo test` | 21 passed; clippy and rustfmt clean |
| Real-device read-only | `pnpm test:device` (needs a connected iPhone) | not run; see device section |

### Windows

Run 2026-12-28, v0.18.0, on Windows 11 with Node 24.15.0 (not the bundled Node 22, which
`package:mac` only fetches for macOS). MOCK only: these suites use a simulated iPhone
(`test/bridge/fake-iphone.mjs`); the real one is under "Real device". The macOS suites above were
not re-run for this version.

| Suite | Result |
|---|---|
| Backend unit + integration (MOCK), incl. the USB bridge | 708 passed, 9 skipped |
| UI unit (jsdom) | 364 passed |
| Browser E2E (installed Chrome, `E2E_BROWSER_CHANNEL=chrome`) | 27 passed, in four parallel groups |
| Built backend + bridge, input on the simulated iPhone (v0.12.0) | with manual control off, a tap is refused and nothing arrives; with it on, tap and typing arrive; STOP after 1.3 s let 80 of 300 characters through, and input stayed refused |
| Built backend + bridge on a PC without Apple's USB driver (v0.11.0) | reports the missing driver and how to install it |
| `pnpm dev` (v0.10.0) | starts, reloads on a source change, and Ctrl-C stops it; the mock received the stop both times |
| Windows app, unit (`cd src-windows && cargo test`) | 8 passed |
| Packaged Windows app, live touch on the simulated iPhone (v0.17.0) | tap, drag of 65 reports, swipe from the bottom edge and holding for 2.5 s: every report arrived, in order, 0–1 ms after the window sent it (14 ms for the first tap); STOP lifted a held finger after 5 ms, and so did leaving the page |
| Packaged Windows app, scrolling and buttons on the simulated iPhone (v0.18.0) | one wheel notch is one stroke of about 70 pt, six quick notches are one stroke; each arrow key and button is one stroke of about 200 pt in 0.16 s, in the right direction, on both pages; the App Switcher key, opening Settings and TikTok; a blocked app is refused; after STOP nothing arrives |
| The same on a real iPhone (v0.18.0) | **not run yet**; only its list of apps was read (447 apps in 0.1 s) |
| Packaged Windows app with the simulated iPhone and a made-up H.265 clip (v0.16.0) | window after 1.3 s; picture 1398×2034, about 39 per second; sound starts without a click; a second start only shows the first window; closing it stops everything, and so does ending it by force; after a backend crash the error page and *Try Again* work; go-ios is started again after 5 s, then 10 s |
| Windows app starting WebDriverAgent on a real iPhone | **not run yet** |
| Mac shell (`src-tauri`) | macOS only |

Backend suites cover: Mirroir text parsers (all output variants), the project-local
permission workspace, the MCP manager (startup, tool discovery, crash → auto-restart,
SIGTERM termination, timeouts), the policy engine (modes, blocked apps, sensitive rules,
credential screens, commit-after-typing, URL schemes), approvals (approve/reject/expire/
abort), the device controller (leases, geometry, bounds, paused, STOP during an
in-flight action), screen streaming, settings invariants, the activity log, both
streaming AI adapters against protocol emulators, the HTTP layer (auth, CSRF, Host,
Origin, remote sessions, rate limiting), workflows, and the AI task loop end-to-end.

## AI providers

| Provider | Evidence | Result |
|---|---|---|
| Local, vision — Gemma 4 12B (LM Studio, OpenAI-compatible) | Live model × real agent loop × MOCK phone: "Navigate to Wi-Fi settings." | **Completed and verified on screen** in 19 s (2 actions: open Settings → tap "Wi-Fi" by element id); screenshots sent; reasoning captured |
| Local, text — Llama 3.2 3B (Ollama) | Same | Integration works (provider test OK; opened Settings and tapped Wi-Fi), but the small model then wandered and finished "needs user" — model capability, not integration |
| Claude — Claude Code login (Agent SDK) | Bundled engine × MOCK phone | Engine starts, iPhone tools register; without a sign-in it fails in ~1 s with "Not logged in · Please run /login" and the task ends cleanly. **Live model run pending a sign-in or API key** |
| Claude — Anthropic API | Protocol emulator (streaming, thinking, tool use, refusal, error mapping) | Passing. **Live run pending an API key** |
| OpenAI | Protocol emulator (streaming tool-call deltas, images, error mapping) | Passing. **Live run pending an API key** |

## Real Mirroir (no input)

- MCP handshake 201 ms, protocol 2025-11-25, server 0.40.1; 12 read-only tools under the
  fail-closed workspace; `tap` refused by Mirroir itself with the project-local permission file.
- `mirroir doctor` parsed: Accessibility granted, Screen Recording not granted (in the
  development shell), iPhone Mirroring observed "Paused" (355×782 pt) then "Not running".

## Real device

**v0.17.0 on Windows over USB, live touch, 2026-12-28.** The owner's own touches; iPhone AI's log and
the names and contents of the iPhone's crash reports were read afterwards. Live touches arrived (one
opened an app), but iOS ended its touch service `dtuhidd` 13 times, each time within seconds of a
touch: our messages were marked “answer wanted”, which that service never gives. The touches after
that took the slow way for 5–10 s. Fixed in v0.18.0, where the simulated iPhone behaves the same way
and the tests fail with the old mark; the fix has not been confirmed on the real iPhone yet. In the same
session the iPhone refused its video three times (error 9022), for 1 to 12 minutes; cause unknown.

**v0.15.0 on Windows over USB, video and sound, 2026-12-28.** Same iPhone as below, portrait. No
input was sent for the measurements, and nothing was recorded.

| Check | Result |
|---|---|
| Opening the tunnel | about 60 ms |
| Pictures from the iPhone | 51 per second, longest gap 52 ms (about 6 per second with v0.14.1) |
| Whole app in Edge and Chrome | 26–55 pictures per second, depending on what moves on the screen; typically 17 ms apart, 99 % under 47 ms |
| Size | 1398×2034, no black edge in either browser |
| Sound | 48–50 pieces of 20 ms per second (real time), none late, 20–170 ms waiting to be played |
| Sound decoder against FFmpeg's | difference below −120 dB for plain frames and noise shaping; intensity stereo follows the standard where FFmpeg does not |
| The owner's verdict with TikTok | video smooth, sound from the PC, iPhone silent |

Not checked on the real iPhone: sideways, the inner display, and apps that use the camera.

The simulated iPhone (`fake-coredevice.ts`) has the tunnel, the services and both streams, but no
encryption and no real pictures. On Windows, the tests that start the bridge processes may repeat
up to twice, because Node.js itself sometimes crashes at the start (see KNOWN_LIMITATIONS).

**v0.14.1 on Windows over USB, 2026-12-28.** Same iPhone and WebDriverAgent as below, portrait.
The owner's own touches in the app, from its activity log (time in the bridge and on the iPhone).

| Touch | v0.14.0 | v0.14.1 |
|---|---|---|
| Tap | 0.81–0.87 s (one 0.42 s) | 0.35–0.41 s (5 taps) |
| Page swipe | 1.36–1.64 s | 0.65–0.76 s (3 swipes) |
| Slow swipe drawn in 0.98 s | not comparable | 0.87 s (1 swipe) |

| Check, without input | Result |
|---|---|
| Looking up the app in front | 0.5 s, and 0.025 s with `snapshotMaxDepth` 1; same position |
| Texts after the setting was put back | the same 157 elements as before |

One tap failed with v0.14.0 after 7 s: a test of ours was reading a large screen (1433 elements,
13.7 s) at that moment, and WebDriverAgent does one thing at a time.

**v0.14.0 on Windows over USB, view only, 2026-12-28.** Same iPhone and WebDriverAgent as below,
portrait. No input was sent for this.

| Check | Result |
|---|---|
| Screen size, read before every touch | about 0.1 s with `/wda/screens`; 0.9–2 s with `/wda/screen` before |
| "Was the iPhone turned?", the only question left right after a status | about 15 ms while the live picture runs |
| Live picture in the app | 5.6–6.5 pictures per second at 1398×2034 px; polled screenshots before |
| Stream at 30 and 60 fps, quality 10, half size | 5.4–6.4 pictures per second: no gain, so the defaults stay |
| Owner's own touches with v0.13.0, for comparison | taps 0.8–1.7 s, swipes 2.1–3.1 s, plus the status read before each |

**v0.13.0 on Windows over USB, 2026-12-28.** Same iPhone and WebDriverAgent as below, portrait,
with the owner's approval.

| Step | Result |
|---|---|
| `launch_app` "Settings" as one command | opened, 6.3 s |
| `describe_screen` in Settings (was only "Toolbar") | 17 texts in 2.4 s; the texts looked for are at the right places in the picture |
| `describe_screen` in Settings search with the keyboard open | the rows above the keyboard are listed; one row below the keyboard's frame was listed too, corrected afterwards and tested on the simulated screen only |
| STOP 3 s into typing 300 characters | took 49 ms; 60 characters arrived and none after that; a tap was refused until STOP was re-enabled |
| Home pressed in the app's own page (Live Control) | carried out |

**v0.12.0 on Windows over USB, first input, 2026-12-28.** Same iPhone and WebDriverAgent as
below, portrait, with the iPhone owner's approval. A test build with the input lock
(`REAL_IPHONE_INPUT`) opened was used; the committed version keeps it closed. Every step went
through the app's own manual control and was checked on a picture or by the texts.

| Step | Result |
|---|---|
| Home from another app | Home Screen shown, 1.8 s |
| Page swipe | moved to another Home Screen page, 3.0 s |
| Home while a Home Screen page is shown | nothing happens; iOS's own gesture would go to the first page |
| Spotlight | opened, 5.7 s |
| Type "Settings", then Return | typed exactly; Settings opened (2.4 s and 2.6 s) |
| Tap the search button in Settings | hit; the search box opened, 1.7 s |
| Type "wifi" while the Arabic keyboard is shown | typed exactly, results shown, 2.7 s |
| Tap the X, then Home | search closed, Home Screen shown |
| `describe_screen` in Settings | **wrong:** only "Toolbar"; iOS reports everything in that window as not visible although it is on screen |

Times include the status check before each action. Not tried on a real iPhone: double tap, long
press, drag, back, App Switcher, modifier keys, typing Arabic, and landscape.

**v0.11.2 on Windows over USB, view only, 2026-12-28.** iPhone19,4, iOS 27.3.1, portrait;
WebDriverAgent 16.15.3 installed with Xcode 27.3, started with go-ios 1.3.2 and
`USE_IP=127.0.0.1`. No input was sent to the iPhone.

| Check | Result |
|---|---|
| Reachable over the cable while listening on `127.0.0.1` only | yes |
| `status` | 466×678 pt, about 0.4 s |
| Screenshot | 1398×2034 px, upright; 0.13–0.46 s in the bridge, 0.23 s in the app |
| `describe_screen` on a Home Screen (~1000 elements) | 27 texts, 10.9 s |
| `describe_screen` on another screen (a chat app was in the picture just before) | v0.11.0 gave up after 15 s; the limit is now 27 s, not retried on that screen |
| Texts against the picture of the same moment (Windows OCR) | 38 of 52 recognised words are in the texts, all at the same height |
| App status while the texts are read | stays connected (14 of 14 samples) |
| `tap` sent to the bridge | refused, nothing sent |
| WebDriverAgent ended | status says it is not running |

**v0.1.0, run by the user in the installed app (Supervised mode), 2026-10-14.** Read
afterwards from the app's activity log:

- Screen display, AI taps, typing (9 characters + Return), Back, and AI swipes in TikTok
  all reached the phone and reported done.
- Taps took 60–70 ms when iPhone Mirroring was already frontmost (~0.7 s when it had to
  be brought forward). Each AI swipe took ~2.3 s inside Mirroir: its `swipe` is a
  trackpad scroll with a momentum tail. The user found the viewer (≈2 fps polling) laggy
  and feed swiping slow.

**v0.2.0 on the real iPhone (installed app, 2026-10-14), read from the backend log, the
activity log and macOS's unified log:**

- The SCStream live view captured the real Mirroring window at **29.4 fps** (882 frames in
  30 s, 3 ms average JPEG encode, 0 dropped), with geometry matching Mirroir's.
- Defect: each stream start made iPhone Mirroring add a "window streaming" overlay that
  Mirroir 0.40.1 reports as **Paused** while the session was live, blocking control.
  Fixed in v0.3.0 by capturing screenshots instead of a stream.
- Defect: the helper appeared as a second "iPhone AI" in the Dock; quitting that icon
  stopped the live view. Fixed in v0.3.0 (background-only helper).
- Defect: after installing, Spotlight launched a build copy from `~/Documents`, which
  refused to start. Fixed in v0.3.0 (build copies deleted; stray copies hand off).
- Two genuine pauses came from the iPhone being unlocked during the session; the app's old
  "Unlock your iPhone" advice was wrong and is corrected in v0.3.0.

**v0.3.0 on the real iPhone (installed app, 2026-10-15), read from the backend, activity
and unified logs:**

- Mirroir stayed **Connected** with the live view on (snapshot capture): no paused flips and
  no "window streaming" events in iPhone Mirroring's log. The helper ran as a background-only
  process (one Dock icon). Live view measured 9.8–10 fps during video, 3 ms encode,
  13–35 ms latency.
- First live Claude run (Anthropic API, `claude-opus-5-5`, Supervised): "open tiktok and scroll
  for 20 videos". TikTok opened (4.0 s) and a tap worked (64 ms), but **13 swipes did not move
  the feed**: v0.2.0/0.3.0 sent swipes as Mirroir `drag` (~250 ms each), which iOS treats as a
  pointer click-drag. The task failed honestly ("the For You feed wouldn't move"). Fixed in
  v0.4.0 by going back to Mirroir `swipe` (the gesture that paged TikTok in v0.1.0).

**v0.4.0 on the real iPhone (installed app, 2026-10-15):**

- **Swiping works.** Claude (Supervised) "open tiktok and scroll for 20 videos": completed and
  verified on screen, 21 swipes through the For You feed in 109 s (Mirroir swipe ≈2.4 s each,
  ≈3.9 s per video including the AI's checks). 12 manual viewer swipes were delivered
  (3.1–4.3 s each; they follow the speed of the user's drag).
- A real ordering flow in Jahez (search, approvals for Return and taps) and "Add big mac"
  (completed and verified). Live view 10 fps during video.
- Defect: the post-approval screen check treated OCR noise (status-bar clock "3:17 a", a text
  cursor "cheese|", fragments "29 ÷ ||", "jaû") as a screen change, so several approvals had
  to be given twice. Fixed in v0.5.0 (position-aware re-check; see below).
- Defect: Mirroir reports "paused" for a moment whenever the iPhone Mirroring window is active
  under the pointer (its own toolbar buttons). The live-view safety net took that for a capture
  conflict and switched the live view off for the session. Fixed in v0.5.0 (only a pause right
  after capture starts, while connected, is probed, and it must happen twice).

**v0.5.0 hardening (from v0.4.0's device session plus two adversarial reviews; mock-tested):**

- Approval re-check: noise is ignored only where the same text was already at the same spot
  (an OCR re-read, a blinking cursor, a counter tick) or in the status row anchored on the clock.
  New text elsewhere, decision words ("OK", "Pay", "نعم", "دفع"), sensitive keywords, blocked-app
  names and changed amounts ("SAR 49" → "SAR 149") always cancel the approval. Replaying the 81
  recorded consecutive observations: the 4 noise refusals pass, the genuine screen change still
  refuses. Every attack from the reviews (21 cases) is refused.
- Pre-existing gaps closed: taps on unlabeled icons now get the sensitive/blocked-app checks;
  a labelled target on a changed screen (same "Continue" on a payment step) is refused; "pay",
  "payment", "order now", "اطلب", "ادفع", "الدفع" are payment keywords (added to existing
  settings by a migration).
- Live-view safety net: probes only within 8 s of capture start, measured from the onset and
  never reopened by later reconnects; latches only on a second strike in a later helper session.

**v0.5.0 on the real iPhone (2026-10-15):** two TikTok runs, 20 swipes all delivered (2.4 s each
inside Mirroir; the AI paused 1.5 s between them, ≈3.9 s per video). The live view stayed on at
9–10 fps through a real pause (no false switch-off). That pause was genuine — iPhone Mirroring
logged "deviceUnlockedDuringSession" — and the AI stopped safely with the lock-and-Resume advice.
The user still found swiping laggy; earlier viewer swipes took 3.1–4.3 s because a drag was
replayed at the user's own pace (up to 1.5 s). v0.5.1: viewer swipes replay as 0.3 s flicks,
the AI's pause between repeated swipes is 0.3 s by default (0.8 s max), live view 15 fps.
The approval re-check of v0.5.0 has not run on the device yet.

**v0.5.1 on the real iPhone (2026-10-15):**

- TikTok "scroll 6 videos": completed and verified on screen, **2.72 s per video** (was 3.9 s);
  live view **15.0 fps** during video, nothing dropped.
- **Approvals asked once:** a Jahez search needed 3 approvals; each was asked once and its tap
  ran right after approval (the v0.4.0 double approvals are gone).
- Defect: a failed `scroll_to_text` returned an error with a screenshot, and the Claude API
  rejected the next request ("all content must be type `text` if `is_error` is true"), ending
  the task. Fixed in v0.5.2 (error results text-only; the screenshot follows the results).
- Defect (safety): after a refused re-check, the AI re-issued the same tap on a search-field icon
  that OCR now read as "a"; one glyph counted as a readable label, so the commit-after-typing
  approval was skipped. Fixed in v0.5.2: a label needs two letters or digits in a row, and a glyph
  at the tap point no longer hides sensitive text in its row (replayed in
  test/ai/glyph-labels.test.ts).
- Two runs ended early because the iPhone unlocked mid-session (Face ID when picked up or looked
  at): iPhone Mirroring logs "deviceUnlockedDuringSession". Resuming also asked for Mac
  authentication (Touch ID / password), which the user must do.

**v0.5.2 TikTok run and swipe experiment on the real iPhone (2026-10-15):**

- The user's run "open tiktok and scroll for 4 videos" took 57 s. Read from the OCR of each
  observation: 4 medium (312 pt) flicks did not move the feed at all; a long (430 pt) flick
  left it half-way between two videos; it finished snapping on its own seconds later. The AI
  doubted its swipes and spent extra turns.
- Swipe experiment (approved by the user; 12 swipes in TikTok's For You feed through a
  separate Mirroir allowed only `swipe`, watched with window screenshots; Mirroir duration
  measured around the call):

  | Swipe | Mirroir | Result |
  |---|---|---|
  | 430 pt flick, 300 ms (v0.5.2 AI "long") | 3.47 s (window in background) | paged |
  | 600 pt flick, 300 ms | 2.30 s | paged but **stuck at ~85% for 11 s+** until the next input |
  | 30 pt at 100 pt/s (no momentum) | 0.66 s | the stuck feed snapped onto the next video |
  | 400 pt at 488 pt/s (no momentum) | 1.24 s | snapped back (same video) |
  | 450 pt at 479 pt/s | 1.37 s | paged, settled when Mirroir returned |
  | 521 pt at 469 pt/s (×4) | 1.56–1.58 s | paged 3 of 4, settled; the 4th (0.3 s after the previous) snapped back while the next item was still black (not loaded) |
  | 600 pt at 461 pt/s (×2) | 1.80 s | paged once; snapped back once (on a photo ad) |
  | 521 pt down at 469 pt/s | 1.60 s | stayed on the same item (an ad) |

  v0.6.0 therefore paces every swipe at 460 pt/s (no momentum tail) and pages with 70% of the
  screen.

**v0.6.0 on the real iPhone (2026-10-15):** four AI runs "open tiktok and scroll for 4 videos"
completed in 17–20 s (was 57 s), swipes 1.75 s inside Mirroir, each run one batch of 4 with
the final screen settled. The user still found paging inaccurate (feed stopping half-way) and
slow; the viewer was not tried (Manual control off). Their own two-finger trackpad swipes in
iPhone Mirroring responded well.

**Trackpad recording and page-swipe experiment (2026-10-15, approved by the user):**

- A listen-only event tap (scroll and gesture events only) recorded 27 real two-finger swipes:
  each scroll event carries the trackpad's sender ID and is paired with a trackpad gesture
  event (type 29, subtype 6, same phase), plus 8 ms gesture frames; a flick is ~0.1–0.26 s of
  finger movement and ~1.1 s of momentum. Mirroir's `swipe` posts bare scroll events with
  sender 0.
- Replaying recorded flicks event for event (full flicks and finger-only parts, with and
  without refreshed timestamps) left TikTok stuck half-way in 5 of 7 tries; the 2 that
  settled started from an already stuck feed. So the gap is not in the recordable events.
- A slow 20–30 pt nudge after a stuck scroll snapped TikTok onto the nearest video every time
  (3 of 3). A slow page drag (547 pt at 460 pt/s) paged 2 of 3 and snapped back once. A
  one-screen flick (711 pt in 300 ms) landed exactly once and at ~95% once; flick + nudge
  paged and settled 3 of 3 back to back (Mirroir 2.31–2.33 s + 0.52–0.53 s).

  v0.7.0: `long` swipes are that flick plus the settle nudge; short/medium stay paced.

**v0.7.0 on the real iPhone (2026-10-15):** one AI run "open tiktok and scroll for 4 videos":
4 swipes of 2.95–2.97 s (flick + nudge), 3.3 s apart; 30.8 s for the task. The user still
found paging not right.

**Glide experiment (2026-10-15, approved by the user):** a scratch tool posting one scroll
gesture directly (not through Mirroir): ~0.25 s of frames every 8 ms with an ease-out velocity,
no momentum phase, lift after 40 ms at rest. With only 30 ms between the may-begin event and the
gesture it paged 1 of 3; with Mirroir's 100 ms it paged and settled **6 of 6** (4 forward,
1 back, and 2 back to back landing exactly two videos ahead in 1.55 s), each gesture ≈0.35 s.
v0.8.0 ships it as the bundled `iphone-ai-input` helper (Mirroir's swipe as the fallback).
Not yet run through the app itself on the device.

**Not yet verified on the real iPhone:**

- The launch hand-off from a copy in `~/Documents`. (The conflict safety net did trigger on the
  real device on 2026-10-15 — falsely, on Mirroir's toolbar pauses; see above.)
