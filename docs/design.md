# Design

## The problem

Herdr exposes no scale factor to mods: `window()` reports platform,
maximise/fullscreen flags and visibility, but not DPI, and the app cannot be
rebuilt to pass one. Windows does hand the scale factor to the window, so the
mod asks the OS directly instead of guessing from screen geometry.

## Detection pipeline

1. **Move trigger (zero processes).** Herdr's GPUI layout reports element
   bounds in logical pixels (`device px / scale`). Crossing between displays
   of different DPI changes the root element's logical size immediately, so a
   resize observer on the root `div` is the trigger — no waiting for
   `window.json`, which lags several seconds. A 350 ms write debounce stops
   the mod's own size-changing writes from re-triggering probes.
2. **DPI probe.** `dpi.cs` and `dpi.ps1` ship in the payload **as source and
   are invoked at runtime**: at startup the mod compiles `dpi.cs` with the
   built-in .NET Framework `csc.exe` into `dpi.exe` next to it (normalising
   backslash paths so `csc.exe`'s switch parsing cannot break), then runs
   that executable per probe (~0.2 s). It finds the Herdr window
   (`FindWindowW("Zed::Window")`), calls `GetDpiForWindow` and
   `GetWindowRect`, and prints one JSON line. Where `csc.exe` is missing, the
   mod falls back to `powershell.exe -File dpi.ps1` (~2 s) and stays on that
   path once fallen back. `dpi.exe` is a build artifact: gitignored,
   regenerated after reinstall whenever `dpi.cs` is newer.
3. **Display identity.** `window.json` (app-written) gives the monitor GUID;
   the probe adds DPI and resolution. An entry whose saved DPI disagrees
   with the fresh measurement belongs to the display the window *left* and is
   bypassed, so a value never leaks across displays; reissued GUIDs are
   handled by fuzzy re-matching on DPI + resolution.

## Why zoom is user-owned per display

The mod ships no table of guesses keyed to monitor sizes. Every display
starts neutral at 100% and keeps the values you chose on it: edit `zoom` or
`font_size` in `settings.json` while the window sits on a display, or run
**Pin**, and that display remembers them. User writes are told apart from
the mod's own by transition tracking (`lastApplied`/`lastKnownZoom` per key),
so a self-write is never mistaken for an edit. The consequence:
round-tripping between displays restores each one's own look, and the mod
never re-derives a number it did not write.

## Precedence and the auto-detect fallback

When the window settles on a display:

1. the display's saved `zoom`/`fontSize` (`dpi-zoom.json`), if present;
2. the auto-detect fallback `round10(refZoom * refDpi / dpi)`, clamped to
   0.5..3.0, for displays you have never set; the reference pair comes from
   **Recalibrate** or the first probe;
3. neutral `1.0` when even the reference is unusable.

For the font there is a physical constraint underneath: Herdr's terminal cell
is `font_size * zoom * dpi / 96`, and a constant device-pixel cell keeps text
readable on every display, so the invariant `font_size = round4(14 * 96 /
(zoom * dpi))` supplies the fallback font for an auto-detected zoom. It
overrides a user font only when the cell that font would render falls
outside 7..28 device pixels — otherwise the invariant is a fallback, not law.

## Write discipline

Both keys are spliced into `settings.json` by a compare-and-swap writer:
top-level `"zoom"`/`"font_size"` spans are located textually and replaced in
one write, preserving comments, indentation, line endings and every other
key byte-for-byte; a stale snapshot is retried once. `dpi-zoom.json` follows
the same discipline because several window copies of the mod run concurrently
— read, merge one entry, write with the snapshot as expected text, never
overwrite a file that does not parse.
