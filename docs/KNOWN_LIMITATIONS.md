# Known Limitations

## Windows (in progress)

- **Control over USB is new.** Taps, a page swipe, Home, Spotlight, opening an app, typing and
  STOP worked on one real iPhone (see TESTING); double tap, long press, drag, back and the App
  Switcher are only tested on the simulated iPhone.
- **Texts can be missing or too many.** iOS says what is visible, and is sometimes wrong. Under a
  see-through toolbar (Settings on iOS 27) iPhone AI goes by position instead, which can also
  list a text that something else covers. The picture is always right.
- **New in 0.18.0 and only tested on the simulated iPhone:** the App Switcher key, opening apps
  directly, and scrolling with the wheel, the arrow keys and the Scroll buttons. Only the list of
  apps was read from a real iPhone. The iPhone does not confirm the App Switcher key.
- **The iPhone's own screen cannot be turned off while it is shown on the PC**, and iPhone AI cannot
  switch a folding iPhone to its inner display. No service for either is known to us. Locking the
  iPhone turns its screen off, but then it shows the Lock Screen when it wakes.
- **Home does nothing when a Home Screen page is already shown**; it does not go to the first page.
- **Not available over USB:** scrolling until a text is found, and opening a URL.
- **Typing goes to whatever field is active**; iPhone AI cannot tell whether there is one.
- **STOP cannot recall what is already on the iPhone:** one gesture, or up to 20 characters.
- **Verified on one real iPhone only** (iPhone19,4, iOS 27.3.1, portrait; see TESTING). Not yet
  checked: landscape, the other display of a folding iPhone, and a locked iPhone.
- **Reading the texts is slow: about 11 s on a Home Screen.** iOS works out for every element
  whether it is visible. Calls run one at a time, so touches wait meanwhile. An
  app with more elements takes longer; after 27 s the reading is given up.
  Skipping that check takes about 1 s but lists hidden texts as if they were on screen.
- **WebDriverAgent has to be installed and signed by hand** (SETUP §9). The Windows app starts it.
  After the iPhone was restarted, Apple's developer files may have to be loaded again first.
- **The Windows app is not signed and has no installer or automatic update.**
- **Smooth video and sound need iOS 27.** Otherwise, and whenever the screen is turned sideways
  (also the inner display of a folding iPhone), the picture comes from WebDriverAgent at about 6
  pictures per second.
- **Sometimes the iPhone refuses its video for a while** (error 9022, seen three times on a real iPhone,
  for 1 to 12 minutes; cause unknown). The slower pictures are shown meanwhile, and the video comes
  back by itself.
- **Apps that use the camera or the microphone:** the video cannot start while they do, and they
  cannot record while it runs.
- **In a browser (not in the Windows app) the sound starts after the first click or key press** in the page; until then the
  iPhone plays it. Turning the sound setting off or on interrupts the picture for a moment.
- **Smooth video needs a window on this PC** or an https address, and a browser that can decode
  H.265. If one of the open windows cannot, all of them get the slower pictures.
- **Node.js sometimes crashes on the tested PC** (Node 24.15.0, Windows preview build 26300) about
  0.2 s after a process that uses the network has started: 17 of 1152 starts under full load, also
  with a 20-line program without any of our code. iPhone AI restarts the two processes it starts.
- **Live touch: in 0.17.0 iOS ended its touch service after most touches**, so the next ones took
  the slow way for up to 10 s. The cause is fixed in 0.18.0, so far tested only on the simulated
  iPhone. The iPhone does not confirm touches, so iPhone AI cannot tell when one had no effect; the
  activity log shows what was sent. It is one finger (no pinch). If the helper process is ended by
  force while a finger is down, nobody lifts it; what iOS does then is not known.
- **Without the smooth video, a touch is sent when you let go**, not while you move (also in Long
  press and Double tap mode): WebDriverAgent takes only complete gestures. A tap then takes about
  0.4 s and a page swipe about 0.7 s, of which about 0.3 s are spent inside iOS's own test tools. Up
  to three touches in a row are kept and sent one by one.
- **Texts come from the app in front**, so the status bar and system pop-ups may be missing.
- Many texts in the UI still speak of the Mac, Mirroir and iPhone Mirroring.

## Platform (Apple / Mirroir)

- **Live view is fast screenshots, not video.** The bundled `iphone-ai-capture` helper
  takes ScreenCaptureKit screenshots of the iPhone Mirroring window (10 fps by default,
  15 at most). It needs iPhone AI's Screen Recording grant. Without it, or if the helper
  fails, the viewer falls back to polling Mirroir's `screenshot` tool (≈2 fps, PNG over
  MCP). The viewer shows which source is live and the measured FPS/latency.
- **Swipes are sent by iPhone AI's own helper; Mirroir's swipe is the slow fallback.** iOS
  snaps a feed such as TikTok to the nearest item only when a scroll ends with a slow lift.
  The bundled `iphone-ai-input` helper sends a ~0.35 s gesture that eases to a stop before
  the lift (a page took ~0.75 s including starting the helper; 6 of 6 pages on the real
  iPhone). It needs iPhone AI's Accessibility permission and the iPhone Mirroring window;
  without them, swipes go through Mirroir's `swipe`, a trackpad-style scroll. A fast Mirroir
  swipe (≥ 500 pt/s) gets a ~1.4 s momentum tail that Mirroir waits out and that leaves the
  feed wherever it stops — sometimes half-way between two videos; a slower one crawls for over
  a second and snapped back about one time in three. So the fallback page swipe is a
  one-screen flick (≈2.3 s inside Mirroir) followed by a 0.5 s settle nudge (≈2.9 s per
  page). A real two-finger flick recorded from the trackpad and replayed got stuck the same
  way as Mirroir's flick: the momentum tail is the problem, which is why the glide has none.
  A drag in the viewer is replayed after you release it. Mirroir's `drag` arrives as a pointer
  click-drag, which iOS scroll views ignore (verified on the real iPhone). The AI can page
  several items in one step (`times`).
- **Input from the viewer costs ~1.2 s of window activation.** Mirroir brings iPhone
  Mirroring to the front before each tap or gesture (AppleScript, then three 300 ms settle
  waits for a swipe); a swipe measured 3.5 s when iPhone Mirroring was in the background and
  2.3 s when it was already in front. Clicking in iPhone AI's viewer puts iPhone AI in front,
  so manual input usually pays it; consecutive AI actions do not. A swipe from iPhone AI's
  input helper brings iPhone Mirroring forward itself (~0.4 s). The Mirroir part is inside Mirroir and
  is not changed by iPhone AI.
- **Focus stealing.** Every input action makes iPhone Mirroring the frontmost app
  (macOS delivers synthetic input only to the frontmost app). iPhone AI can re-focus
  itself after manual actions, but focus still moves briefly. Avoid typing elsewhere on
  the Mac while the AI is acting.
- **Same Space.** iPhone AI and iPhone Mirroring must be in the same macOS Space.
- **One pointer.** iPhone Mirroring exposes a single touch; true multi-touch is not possible.
  `pinch`/`rotate`/`hold_keys` are not exposed by iPhone AI.
- **No on-screen keyboard**; typing uses the Mac keyboard path. Characters without a key
  mapping (Arabic, emoji, CJK) are pasted through Universal Clipboard and may not arrive.
- **`open_url` is unsupported** for the iPhone target (Mirroir refuses it). The AI opens
  Safari and types the address instead.
- **`press_back` always reports success** in Mirroir; iPhone AI verifies by re-observing.
- **Hovering iPhone Mirroring reads as "paused".** While the iPhone Mirroring window is active
  under the pointer it shows its own toolbar buttons, and Mirroir 0.40.1 reports the session
  as paused until they hide (usually 0.25–4 s, once ~6 s); input is refused meanwhile. Keep the pointer in
  iPhone AI while the AI works.
- **The iPhone must stay locked.** iPhone Mirroring pauses or ends the session when the
  iPhone is unlocked or used (with Face ID, picking it up or looking at it unlocks it — keep it
  face down), and after a few idle minutes. Resuming may ask for Touch ID or the Mac password. Lock the iPhone, keep it
  nearby, then resume.
- **Paused phone.** When iPhone Mirroring is paused, screenshots and input
  would make Mirroir click "Resume"; iPhone AI waits for you instead (a Resume button is
  provided).
- **OCR-based perception.** Screen understanding uses Mirroir's on-device OCR plus
  screenshots for vision models. Icon-only buttons have no labels, so policy rules based
  on labels cannot recognise them; Assisted mode (approve every action) is the strongest
  guarantee for sensitive apps.
- **Mirroir serial processing.** Mirroir handles one request at a time and cannot cancel a
  running tool; STOP therefore terminates and restarts Mirroir when an input action is
  executing.

## Safety-policy trade-offs

- After an approval the screen is checked again. Text that changes on its own away from where
  it was (e.g. "Arriving in 12 min" ticking to "11 min", or new captions under video) cancels an
  approved tap or key press, and the AI asks again. This fails safe by design.
- In Assisted mode, the card for pressing Return or tapping an unlabeled/"Send"-like control
  after typing warns that it may send — even for harmless searches — because the same gesture
  sends messages and submits forms.
- AI Mode never asks for approval: sending, deleting, paying, acting on an auth or payment
  screen, or inside a blocked app that is already open all run without a card. Only denials
  (blocked-app launches/taps/typing, deny rules, typing on password/code screens, actions not
  in the allowed list) and STOP still stop it.
- Keyword rules are English/Arabic substring/word matches on OCR text; they can produce
  false positives (extra approvals) and false negatives (unlabeled icons).
- Blocked-app detection covers launches, taps on labels containing the app name, and
  typing the app name. An app reached another way (e.g. a notification) is detected only
  by its on-screen text.

## AI providers

- **Claude Code login** is for personal use only (Anthropic's terms). It needs the bundled
  Claude Code engine (~240 MB) and an existing Claude Code sign-in; the connection test
  checks that credentials exist, not that they are valid.
- Small local models often cannot drive multi-step tasks reliably or lack tool calling.
- Cloud providers receive screenshots/on-screen text during tasks (disclosed in the app).

## Live view (ScreenCaptureKit)

The `iphone-ai-capture` helper captures only the Mirroring window, never posts input and
never presses Resume. It runs as a background-only process (no Dock icon) and is
attributed to iPhone AI for Screen Recording.

**Why screenshots and not a video stream.** v0.2.0 streamed the window with `SCStream`
(≈29 fps measured on the real iPhone). On macOS 27, a stream makes iPhone Mirroring add an
overlay for the "window is being streamed" state. Mirroir 0.40.1's pause detector reads
that overlay as an interruption and reports **Paused** while the session is live, which
blocks all control. Single ScreenCaptureKit screenshots (what Mirroir itself uses) don't
trigger it, so v0.3.0 captures screenshots at up to 15 fps. As a safety net, if Mirroir
switches to Paused while live capture runs and switches back to Connected once capture
stops, iPhone AI turns live capture off for the session and falls back to polling (toggle
Live capture in Settings to retry). `--mode stream` remains in the helper for diagnostics only.
 Frames are used for display only: the AI and touch mapping still use
Mirroir's own screenshots and window geometry, so a stale or mismatched live frame cannot
misplace a tap. Polling pauses only while live frames actually arrive (one within the last
2 s) and resumes on its own when they stop.

## Not yet verified on a real device

See [TESTING.md](TESTING.md) for exactly which behaviours were verified against the real
iPhone and which only against the mock Mirroir server.
