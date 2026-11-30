# Configuration

DPI Zoom has no settings of its own beyond the two app keys it manages
(`zoom`, `font_size` in `settings.json`). Everything else is driven by the
four palette commands and one per-display state file.

## Palette commands

| Option | Default | Values |
| --- | --- | --- |
| `dpi-zoom.toggle` | enabled | Switches automatic compensation on/off. The flag lives in `shared("dpi-zoom.state")` and survives restarts. While disabled the mod observes but writes nothing. |
| `dpi-zoom.recalibrate` | first probe | Re-baselines auto-detect: the current display's DPI and the `zoom` currently in `settings.json` become the reference pair for the fallback formula. One-shot action, no argument. |
| `dpi-zoom.pin` | — | Saves the current `zoom` **and** `font_size` as the current display's own values in `dpi-zoom.json` (`source: "pin"`). Replaces any previous pin for that display. |
| `dpi-zoom.status` | — | Probes the window's DPI and reports it, this display's saved zoom and font (or "auto (invariant)") with their source, the reference DPI/zoom, and whether compensation is enabled. One-shot action. |

## Per-display state: `dpi-zoom.json`

Located at `<app home>/dpi-zoom.json` (`~/.config/herdr-app/dpi-zoom.json`,
i.e. `%USERPROFILE%\.config\herdr-app\dpi-zoom.json` on Windows). Written
with compare-and-swap; the mod refuses to overwrite a file it cannot parse.

| Option | Default | Values |
| --- | --- | --- |
| `version` | `1` | Schema marker; unknown versions are read but never written back. |
| `displays` | `{}` | One entry per display identity, keyed `guid@WxH@dpi`. |
| `displays.<key>.zoom` | — | The display's own zoom, e.g. `0.8`. Applied when the window settles on that display. |
| `displays.<key>.fontSize` | absent | The display's own font size, e.g. `12.0`. Optional: entries from older versions simply lack it and keep working. |
| `displays.<key>.source` | `"user"` | `"user"` — captured from an edit you made to `settings.json`; `"pin"` — saved by **DPI Zoom: Pin**. Same precedence; newest write wins. |
| `displays.<key>.updatedAt` | write time | Epoch ms of the last change, for tie-breaks and debugging. |

An entry is matched by exact identity key first, then the same GUID at the
same DPI after a resolution change, then the same DPI + resolution under a
reissued GUID; a fuzzy hit is re-keyed to the current identity.

## Runtime state: `shared("dpi-zoom.state")`

| Option | Default | Values |
| --- | --- | --- |
| `enabled` | `true` | Flipped by **Toggle**. |
| `refDpi` / `refZoom` | first probe | Reference pair for the auto-detect formula; re-baselined by **Recalibrate**. |
| `lastDpi` | — | DPI measured at the most recent probe. |
| `lastApplied` / `lastFontSize` | — | The last `zoom`/`font_size` the mod itself wrote; used to tell its own writes from user edits. |
| `lastMatch` | — | Which precedence tier answered on the last move: `user`, `formula` or `default`. |

## Key bindings

Optional, in `keys.json`:

```json
{ "dpi-zoom": { "ctrl-alt-z": "dpi-zoom.toggle" } }
```

Any of the four command ids may be bound.
