# Recall Agent: overlay UX

One rule: **just get the work done.** The page keeps its full width. Recall Agent shows up when you call it, shows one
line while it works, and goes away when it's finished.

| Before: a side panel takes 400 px from the page | After: a floating bar over a full-width page |
|---|---|
| ![before](screenshots/before_side_panel.png) | ![idle](screenshots/1_idle.png) |

## Surfaces

The overlay shows the outcome and nothing else. The details live on their own page.

1. **Command bar** (summoned). It's a 620 px translucent glass bar, 18% down the page, like Spotlight or Raycast.
   It holds a mic, one input line, `↵` once you have typed, and a faint `⋯` menu (Pause recording, Settings &
   export, Keyboard shortcuts).
2. **Pill** (while working and just after). One 44 px glass capsule in a corner, like a macOS notification. Drag it
   to any corner and it stays there. It never stacks. It has one line only: no step counter, no timer, no narration.
   Click it (or press Enter on it) to open the details page. While a task runs, `■` appears on hover and stops it.
3. **Details page** (`run.html?id=…`, a full extension tab). It shows everything: the outcome, what you asked, time,
   tool calls, browser actions, replays, model time and tokens. It compares this run with the first time (or with
   doing it by hand), shows the recorded request that was replayed (method, URL pattern, parameters, CSRF, success
   check, card id), and lists every step in plain words with its arguments, timing and raw output. The model's plan
   notes, the confirmations and their answers, and any errors are there too. A sidebar holds the last 20 tasks. The
   page updates live while a task runs and follows light/dark.

## States (overlay)

| State | The one line |
|---|---|
| Idle | Bar: "What should I do?" (or "Bridge offline" plus a red dot) |
| Working | Quiet spinner and the task you gave, in muted text |
| Replaying | Green bolt · "Replaying from memory…" |
| Done | Green check · "Added the comment to order #7303". Fades after ~4 s; hovering keeps it |
| Done from memory | Green bolt and a soft green glow · "Added the comment to order #7307" · **from memory · 60 ms** |
| Declined | Grey mark · "Not canceled: you declined" |
| Failed | Red mark · "Failed: Order #99999 does not exist" (exception names stripped). Fades after ~7 s |
| Confirm (only when enabled) | The only card: **Click “Cancel Order”?** · "Looks like a cancel. It only happens if you allow it." · `Deny esc` `Allow ⌘↵` |

## Keys

| Key | Where | Does |
|---|---|---|
| `⌥ Space` (Alt+Space) | anywhere | open/close the bar. During a task it brings the pill forward |
| `⌥⇧ Space` | anywhere | open the bar and start listening |
| `↵` | bar | run the task |
| `Esc` | bar | stop listening, close the menu, or close the bar (focus goes back to the page) |
| `↵` / click | pill | open the details page |
| `Esc` | pill | hide the pill. The task keeps running |
| `Esc` | confirm | **deny** |
| `⌘↵` / `Ctrl+↵` | confirm | **allow** |
| `↵` | confirm | nothing. A plain Enter never allows a risky action |
| `Tab` / `↑↓` | everywhere / menu | every control is reachable with the keyboard and has a visible focus ring |

You can change the shortcuts at `brave://extensions/shortcuts` (also linked from the menu).

**Voice:** tap the mic to start and tap again to stop, or hold it and let go to send (push-to-talk). The mic ring
follows your input level. When the transcript is final, the task runs. If the task was spoken, the answer is read
aloud. The page never gets the microphone: an offscreen extension document records. It uses Web Speech where the
browser has it; in Brave the Recall Server transcribes the clip.

## Confirm gate (off by default)

By default the agent just does the action, as in eval and training, where nothing asks for approval. The details
page shows the trace afterwards. Settings → **Ask before risky actions** turns the gate on. Each task carries the
setting as `ask` in the Recall Server's `task` message; a task without it does not ask. When the gate is on, the Recall Server
decides what is risky (buy, pay, delete, send, cancel and the rest) and fails closed: no answer in 3 minutes or a
lost connection counts as deny. On the overlay side:

- If the confirm arrives while the task's tab is in front, the overlay shows itself and takes focus. If the overlay
  was hidden, the tab navigated or the user dismissed the pill, the overlay comes back in that tab. The toolbar badge
  shows an amber `?` until someone answers.
- Allow only accepts trusted input (`event.isTrusted`), so page scripts cannot press it. They cannot reach the closed
  shadow root either. If a page removes the overlay, nobody can answer, so the action is denied.
- The first answer wins. If the confirm shows in two places, it is answered once.

## Not in the way of the page

- **No layout space.** The overlay is one `<recall-agent>` element in the browser's top layer (a manual popover). It
  covers the viewport with `pointer-events: none`, so the page under it still gets clicks. When nothing is showing, it
  leaves the top layer.
- **Isolated.** The shadow root is closed and its styles are a constructed stylesheet. The host's few inline styles
  are `!important`, so page CSS cannot hide or restyle it. Keys typed in the overlay are stopped by a window capture
  listener added at `document_start`, so site shortcuts (GitHub's `s`, Gmail's `c`) never fire. Their default action,
  typing, still works.
- **One per tab.** The overlay runs in the top frame only. A second injection after an extension reload replaces the
  old copy, and a removed host is re-attached.
- **Light and dark** follow the system. The font is the system font (SF Pro on macOS). Text uses tabular numerals for
  timers.
- **Motion.** Elements enter and leave with a 180 ms fade and lift. The pill snaps to a corner with a FLIP animation,
  and the bolt pops when a task is recalled. `prefers-reduced-motion` turns all of this off.

## Architecture change

The side panel used to be the engine: the WebSocket to the Recall Server, the tool executor and the task recorder. That
code moved to the background service worker (`extension/agent.js`). A 20 s ping keeps the worker and its socket alive.
The overlay (`extension/ui.js`) only draws state and sends intents over a `ui` port. The Recall Server protocol is unchanged
(the Recall Server ignores the new `ping`). Run events are kept in the engine, so an overlay that mounts mid-task (because the
agent navigated the tab) shows the same state. `panel.html` is now only a fallback that hosts the same `ui.js` on
pages content scripts cannot run on (chrome://, brave://, the Web Store).

## Storage

The details page reads the last 20 runs from `chrome.storage.local` (`run:<id>`, with tool outputs cut to 1,500
characters). Settings → Forget everything also clears them.

## Tests and screenshots

- `cd server && uv run --group dev pytest -q`: the Recall Server's unit tests plus e2e tests that load this extension
  unpacked in headless Chromium, drive the overlay with the real keyboard (reaching the closed shadow root through
  the extension's isolated world over CDP) and check the details page, history and the one-line offline message.
- `screenshots/`: the overlay states, light and `_dark` (1440×900 @2x): `1_idle`, `2_working`, `3_recalled`,
  `4_confirm` (only when "Ask before risky actions" is on), `5_done_first_time`, `6_failed`, `7_details` (the recalled
  run), `8_details_first_time`. `before_side_panel.png` is the old UI. They were shot over Halo's RecallBench demo shop.
