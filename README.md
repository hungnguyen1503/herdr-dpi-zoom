# DPI Zoom

Keeps Herdr's apparent UI and terminal size constant when the window moves
between displays with different Windows DPI scale. On a laptop with a 150%
(144 dpi) internal panel and a 100% (96 dpi) external monitor, every
px-defined size, font and terminal cell otherwise jumps by 1.5x the moment
the window straddles the other screen.

Zoom is **yours, per display**. The mod ships no table of guesses keyed to
monitor sizes — every display starts neutral at 100%. Your own choices are
what drive it: change `zoom` in `settings.json` while the window sits on a
display (or run **DPI Zoom: Pin**), and that display remembers your number.
Moving to another display applies that display's own remembered number.

## Why a probe & Fast-Apply Architecture

`window()` gives a mod the platform, maximize/fullscreen flags and visibility,
but no scale factor, and the app cannot be rebuilt to pass one. Windows itself
does hand the scale to the window, so this mod asks user32 directly:

### 1. Compiled C# Probe (`dpi.cs` -> `dpi.exe`)

At startup, the mod compiles a minimal Win32 C# executable (`dpi.cs` -> `dpi.exe`)
using the built-in .NET Framework compiler (`csc.exe` at
`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`).
- Executes in **0.16–0.37 s** (compared to 2.0–2.7 s for `powershell.exe`).
- Discovers the Herdr window (`FindWindowW("Zed::Window", null)`), queries
  `GetDpiForWindow` and `GetWindowRect`, and outputs a compact JSON line:
  `{"dpi":96,"x":0,"y":0,"w":1920,"h":1080,"win_w":1856,"win_h":1080}`.
- If `csc.exe` is not available, gracefully falls back to `dpi.ps1`.
- Compiles with backslash-normalized Windows paths to prevent `csc.exe` switch
  parsing errors.

### 2. Instant Move Detection via GPUI Logical Size

Herdr's GPUI layout engine reports element bounds in **logical pixels**
(`device px / scale`). When the window crosses between displays of different
DPI (e.g. 96 dpi to 144 dpi), the root element's logical dimensions change
immediately (e.g. `1856x1080` at 96 dpi becomes `1237.3x720` at 144 dpi).
- Zero-process signal: `root div on_size_change` triggers an immediate probe
  without waiting for `window.json` to settle (which lags by 4.5–5.9 s).
- Write debounce (`WRITE_DEBOUNCE_MS = 350` ms) prevents self-induced size
  changes from zoom/font adjustments from triggering false re-probes.

### 3. Stale GUID Bypass

During the 4.5–5.9 s lag before Herdr rewrites `window.json`, `window.json`
retains the previous display's GUID. A saved value whose DPI disagrees with
the freshly measured probe DPI is treated as belonging to the display the
window *left*, never the one it is on: the mod skips that entry and matches
by the probe's DPI + resolution instead. A saved value never leaks from one
display onto another.

`window.json` looks like this and is written by the app:

```json
{ "state": "maximized", "bounds": [-45.0, -18.0, 1573.0, 722.0],
  "display": "92ad53a4-b389-52ef-afab-a27406d2e276" }
```

## Per-Display Zoom Ownership

Each display's zoom lives in the mod-owned file
`%USERPROFILE%\.config\herdr-app\dpi-zoom.json` (never in `settings.json`,
which only ever holds the single currently-active value), keyed by display
identity — GUID + logical resolution + DPI:

```json
{
  "version": 1,
  "displays": {
    "78692035-3a04-52f3-a2bf-1133155ae828@1280x720@144": {
      "zoom": 0.8,
      "updatedAt": 1764470000000,
      "source": "user",
      "guid": "78692035-3a04-52f3-a2bf-1133155ae828",
      "dpi": 144,
      "w": 1280,
      "h": 720
    }
  }
}
```

`source` records where the value came from: `"user"` (captured from your
`settings.json` edit) or `"pin"` (saved via **DPI Zoom: Pin**). Both are
user-owned and take the same precedence; the newest write wins. The structure
is versioned so future fields can be added without breaking old readers.

### Precedence when the window settles on a display

1. **Your saved value for that display** (exact identity key, else the same
   GUID at the same DPI after a resolution change, else the same DPI +
   resolution under a reissued GUID — a fuzzy hit is re-keyed to the current
   identity).
2. **Auto-detect formula**: `round10(refZoom * refDpi / dpi)` clamped to
   `0.5 .. 3.0`, where the reference is captured by **DPI Zoom: Recalibrate**
   or on first probe.
3. **Neutral default 1.0** when even the reference is unusable.

### Terminal Cell Invariant (Constant Device Pixels)

Herdr derives terminal cell dimensions from `font_size * zoom * (dpi / 96)`.
The terminal target is a cell of a constant device-pixel size on every display,
so the invariant is:

```
font_size * zoom * dpi / 96 = 14
```

i.e.

```
font_size = round4(14 * 96 / (zoom * dpi))
```

The 14 is what `font_size = 14.0` gives at `zoom = 1.0` on a 96 dpi display;
`dpi` unknown (null or 0) is treated as 96. `font_size` is always recomputed
from the measured DPI of the display in use, never from the remembered one.

- 96 dpi display, your zoom 1.0 -> `font_size = 14.0` (cell = 14 px)
- 144 dpi display, your zoom 0.8 -> `font_size = 11.6667` (11.6667 * 0.8 * 1.5 = 14)

Both values are spliced atomically in one CAS write to `settings.json`.

## Learning Your Choices (User-Edit Capture)

The mod distinguishes *your* writes to `settings.json` from its own by
tracking transitions of the file's `zoom` value:

- `lastKnownZoom` — the zoom the mod last saw in the file this session.
- `lastApplied` — the last zoom the mod itself wrote (persisted across
  restarts in shared state).

Verdicts (`classifyZoomChange` in `zoom.js`):

| Observation | Verdict | Action |
| --- | --- | --- |
| File unchanged | `same` | nothing |
| File moved to exactly `lastApplied` | `self-write` | it was the mod's own CAS write; not captured |
| File moved elsewhere, mid-session | `user-edit` | saved as the current display's value, `source: "user"` |
| First observation, file equals `lastApplied` | `init` | previous session's carry-over; not captured |
| First observation, file differs | `startup-edit` | an edit made while the app was closed — captured, **unless** the number already belongs to another saved display (a cross-session window move), in which case it is a leftover and left alone |

An edit observed before the display identity is known (e.g. `window.json`
unreadable) is held briefly (10 s) and only attributed to a display measured
at the same DPI. Two independent observers run the same classification: the
settle probe triggered by the resize your edit causes, and a 500 ms settings
poll — whichever sees the transition first records it, the other sees
`same`, so a single edit is never recorded twice.

Deliberate limits: an edit that lands on exactly the value the mod last
wrote is indistinguishable from the mod's own write and is not captured;
an edit made while the app is closed is attributed to the display the
window opens on.

## Reference State

Runtime tracking lives in `shared("dpi-zoom.state")`:

```json
{
  "refDpi": 96,
  "refZoom": 1.2,
  "enabled": true,
  "lastDpi": 96,
  "lastApplied": 1.0,
  "lastFontSize": 14.0,
  "lastMatch": "user"
}
```

`lastMatch` names the precedence tier that answered: `user`, `formula` or
`default`. `enabled` is what **DPI Zoom: Toggle** flips.

The legacy `shared("dpi-zoom.displays")` table (the old per-size defaults)
is imported once into `dpi-zoom.json` on first startup after upgrading,
converted to identity keys with `source: "user"`, and never written again.

## How Settings are Written

The mod uses the compare-and-swap file API to update `settings.json` without
reflowing formatting or mutating unrelated keys:

1. `readTextFile(appHome() + "/settings.json")`; missing file ends silently.
2. If both `zoom` and `font_size` already match targets, no write occurs.
3. `writeDisplaySettingsCas` (`zoom.js`) scans top-level spans for `"zoom"` and
   `"font_size"` and splices replacements from back-to-front. Line endings
   (CRLF/LF), indentation, comments, and integer values (`1`) in other keys are
   strictly preserved.
4. The write uses `writeTextFile(path, spliced, expectedOldText)`; stale snapshots
   are rejected and retried once.
5. Spliced output passes a verification gate (`JSON.parse` check) before touching
   the disk.

`dpi-zoom.json` itself is written through the same CAS discipline: read,
merge one entry, write with the snapshot as expected text, retry once on a
conflict (the mod runs in several window copies), and never overwrite a file
it cannot parse.

## Commands

| Palette entry | Command | Effect |
| --- | --- | --- |
| DPI Zoom: Toggle | `dpi-zoom.toggle` | Enables/disables compensation; persisted in shared state |
| DPI Zoom: Recalibrate | `dpi-zoom.recalibrate` | Re-baselines detection: the current display's DPI and zoom become the auto-detect reference |
| DPI Zoom: Pin | `dpi-zoom.pin` | Saves the current zoom as this display's own value in `dpi-zoom.json` (`source: "pin"`) |
| DPI Zoom: Status | `dpi-zoom.status` | Triggers a probe and reports DPI, the display's saved value and its source, the reference, and the enabled flag |

## Manual Installation

1. Clone this repository and copy its folder (or the checked-out tree itself)
   to `%USERPROFILE%\.config\herdr-app\mods\dpi-zoom`.
2. Add a zero-height block to your layout in `layouts/Customized.json`:

   ```json
   {
     "id": "dpi-zoom",
     "type": "block",
     "content": { "mod": "dpi-zoom" },
     "size": { "px": 0 },
     "min": 0
   }
   ```

3. Optionally bind keys in `keys.json`:
   `"dpi-zoom": { "ctrl-alt-z": "dpi-zoom.toggle" }`.
4. Reload or restart `herdr-app`.

## Validation

```powershell
# run inside the checked-out mod folder (this repo root is the mod folder)
herdr-app check .
```

Expected: exits 0 and prints `check passed`.

Unit test suite (53 tests):

```powershell
node --test tests\dpi-zoom.test.mjs
```

Covers:
- Dual-key CAS writer preserving CRLF/LF, indentation, integer values
- Terminal cell font size calculation for the constant-cell invariant (font_size * zoom * dpi/96 = 14)
- Per-display identity keys, versioned store round-trip, corrupt-file refusal
- Precedence: saved user value wins over formula; neutral 1.0 without a reference
- Per-display isolation and stale-GUID bypass (saved DPI disagrees with probe)
- Fuzzy re-matching by GUID and by DPI + resolution after hardware churn
- Legacy table migration into the versioned store
- User-edit classification: self-write vs user-edit vs startup carry-over
- Pin command save-and-replace semantics
- Debounce guard against write-induced resize events
- Logical size trigger detecting cross-display moves immediately
- Win32 compiled C# probe selection and fallback to PowerShell
