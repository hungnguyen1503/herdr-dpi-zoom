# DPI Zoom

<p align="center">
  <a href="https://github.com/hungnguyen1503/herdr-dpi-zoom/actions/workflows/ci.yml"><img alt="tests" src="https://github.com/hungnguyen1503/herdr-dpi-zoom/actions/workflows/ci.yml/badge.svg?branch=master"></a>
  <img alt="Node 22" src="https://img.shields.io/badge/Node-22-3C873A?logo=node.js&logoColor=white">
  <img alt="Herdr 0.1.18+" src="https://img.shields.io/badge/Herdr-0.1.18%2B-89b4fa">
  <a href="LICENSE"><img alt="license MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

<p align="center">
  <a href="#features">Features</a> •
  <a href="#install">Install</a> •
  <a href="#configuration">Configuration</a> •
  <a href="#troubleshooting">Troubleshooting</a> •
  <a href="#development">Development</a> •
  <a href="#license">License</a>
</p>

A background mod for the Herdr desktop app that keeps the apparent UI and
terminal size constant when the window moves between displays with different
Windows DPI scaling. It measures the window's DPI with a small compiled Win32
probe and rewrites only `zoom` and `font_size` in `settings.json`, so a 150%
laptop panel and a 100% external monitor render the same physical content.
Zoom and font are per-display and user-owned: a value edited or pinned on a
display is reapplied there and never recomputed behind the user's back. It
never starts, prompts or stops the app, never touches other setting keys, and
never downloads anything.

## Features

![dpi-zoom: a window crosses to a 100% display and its UI stays the same apparent size](docs/demo/dpi-zoom.gif)

- **Cross-display zoom compensation.** A window move between displays of
  different DPI is detected the instant GPUI's logical root size changes — no
  polling — and the DPI-matched zoom is applied, so px-defined sizes, fonts
  and terminal cells stop jumping by the scale ratio on every straddle.
- **Per-display pin and recalibrate.** Each display keeps its own `zoom` and
  `font_size` in `dpi-zoom.json`, keyed by display identity (GUID + logical
  resolution + DPI). Editing either value in `settings.json`, or running
  **DPI Zoom: Pin**, attributes it to the display the window sits on; **DPI
  Zoom: Recalibrate** re-baselines the auto-detect fallback
  `round10(refZoom * refDpi / dpi)` for displays you have not set yet.
- **Status probe.** **DPI Zoom: Status** measures the window and reports its
  DPI, this display's saved zoom and font and their source, the auto-detect
  reference, and whether compensation is enabled.
- **Surgical settings writes.** Values are spliced into `settings.json` with a
  compare-and-swap writer: comments, indentation, line endings and unrelated
  keys stay byte-identical, and a stale snapshot is retried, never forced.
- **Fast, self-building probe.** A minimal C# DPI probe (`dpi.cs` →
  `dpi.exe`, compiled with the built-in .NET Framework `csc.exe`) answers in
  ~0.2 s; where `csc.exe` is unavailable it falls back to `dpi.ps1`.

## Install

Copy the payload folder into the app's mods directory:

```powershell
robocopy mods\dpi-zoom %USERPROFILE%\.config\herdr-app\mods\dpi-zoom /E
```

`place` is `"none"`, so add a zero-height block naming the mod to your layout
(`%USERPROFILE%\.config\herdr-app\layouts\*.json`):

```json
{ "id": "dpi-zoom", "type": "block", "content": { "mod": "dpi-zoom" },
  "size": { "px": 0 }, "min": 0 }
```

Then verify and reload:

```powershell
herdr-app check mods/dpi-zoom
```

> [!IMPORTANT]
> Without a layout block that names `dpi-zoom`, the mod never loads — it
> claims no automatic panel. Reload or restart `herdr-app` after both steps.

## Configuration

| Option | Default | Values |
| --- | --- | --- |
| `dpi-zoom.toggle` | enabled | Enable or disable automatic compensation; persisted in `shared("dpi-zoom.state")`. |
| `dpi-zoom.recalibrate` | first probe | Re-baseline auto-detect: the current display's DPI and zoom become the reference for displays with no saved value. |
| `dpi-zoom.pin` | — | Save the current `zoom` **and** `font_size` as this display's own values in `dpi-zoom.json` (`source: "pin"`); they are reapplied here instead of recomputed. |
| `dpi-zoom.status` | — | Probe the window and report its DPI, this display's saved zoom and font (or "auto") with their source, the reference, and the enabled flag. |
| `dpi-zoom.json` | created on first save | Per-display store at `%USERPROFILE%\.config\herdr-app\dpi-zoom.json`: `zoom`, `fontSize`, `source` (`"user"` \| `"pin"`), keyed by `guid@WxH@dpi`. |
| key binding | none | Optional entry in `keys.json`, e.g. `"dpi-zoom": { "ctrl-alt-z": "dpi-zoom.toggle" }`. |

## Troubleshooting

```powershell
herdr-app check mods/dpi-zoom   # manifest + clean init
node --test tests/*.test.mjs    # pure-helper unit suite
```

Then run **DPI Zoom: Status** from the palette.

- **The mod never loads.** No layout block names `dpi-zoom` (see Install), or
  `check` fails — `check` must print `check passed`.
- **Zoom does not follow the window across displays.** The probe failed: if
  `csc.exe` is missing, `dpi.exe` cannot compile and the mod falls back to
  `powershell.exe dpi.ps1` (slower but functional). `Status` reports the
  measured DPI — a stale or absent number means the probe is not answering.
- **A saved value seems to belong to the wrong display.** An entry whose DPI
  disagrees with the fresh probe is treated as belonging to the display the
  window *left* and skipped; matching continues by DPI + resolution, so a
  saved value never leaks between displays.
- **My font size was changed after a move.** Only fonts the mod itself wrote
  are re-derived on moves. Your number stays unless the terminal cell it
  renders (`font_size * zoom * dpi / 96`) would fall outside 7..28 device
  pixels, where the invariant value takes over — Pin the font to keep it.
- **An edit right after startup was not saved.** Edits made while the app was
  closed are attributed to the display the window opens on; an edit that
  lands on exactly the value the mod last wrote is indistinguishable from the
  mod's own write and is not captured.

## Development

```bash
npm test          # node --test tests/*.test.mjs
npm run check     # herdr-app check mods/dpi-zoom
```

The payload lives in `mods/dpi-zoom/`: `main.js` is the view and command
layer, `zoom.js` holds the pure helpers (identity keys, precedence, the CAS
writer, font/zoom maths) and carries the unit tests in
`tests/dpi-zoom.test.mjs`. `dpi.exe` is compiled at runtime from `dpi.cs` and
is not committed. `mods/dpi-zoom/gpui-kit.d.ts` is generated by the app —
never hand-edit it.

## License

MIT, see [LICENSE](LICENSE). No third-party source is vendored; the DPI probe
compiles at runtime against the Windows built-in .NET Framework compiler and
`user32`.
