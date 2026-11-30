// Keeps Herdr's apparent UI and terminal size constant when the window moves
// between displays with different Windows DPI scales.
//
// Windows reports the window's DPI only to the app, and a mod cannot read it
// through window(). So the bundled dpi probe asks user32 directly
// (GetDpiForWindow) for the herdr-app window and reports DPI and geometry.
//
// Per-display ownership:
// Zoom AND font size belong to the user, per display. The mod ships no table
// of guesses keyed to monitor sizes; it learns each display's values from the
// user's own edits to settings.json (or an explicit "DPI Zoom: Pin"), and
// stores them in dpi-zoom.json under the app home, keyed by display
// GUID + resolution + DPI. When the window settles on a display, zoom follows:
// the value saved for that display -> the auto-detect formula
// (refZoom * refDpi / dpi) -> 1.0. font_size follows: the font saved for that
// display -> the cell invariant 14 * 96 / (zoom * dpi) when the file's current
// font is one the mod itself wrote -> otherwise the font already in
// settings.json is preserved (never rewritten just because the display
// changed), unless the cell it implies renders badly.

import { View, div } from "gpui-kit";
import {
  appHome,
  checking,
  exec,
  nextCommand,
  notify,
  readTextFile,
  setShared,
  settings,
  shared,
  theme,
  window as herdrWindow,
  writeTextFile,
} from "herdr";

import {
  BASE_FONT_SIZE,
  CSC_CANDIDATES,
  DEFAULT_ZOOM,
  STORE_VERSION,
  ZOOM_STEP,
  blankStore,
  classifyZoomChange,
  computeEm,
  computeFontSize,
  computeTarget,
  displayKey,
  ensureProbeRunner,
  findDisplayEntry,
  formatFontSize,
  formatZoom,
  fontSizeFromText,
  migrateLegacyDisplays,
  parseStoreText,
  probeDpi,
  removeDisplay,
  resolveDisplayTarget,
  serializeStore,
  shouldDebounceResize,
  upsertDisplay,
  writeDisplaySettingsCas,
  writeZoomCas,
  zoomFromText,
} from "./zoom.js";

export {
  BASE_FONT_SIZE,
  CSC_CANDIDATES,
  DEFAULT_ZOOM,
  PROBE_TIMEOUT_MS,
  STORE_VERSION,
  blankStore,
  classifyZoomChange,
  computeEm,
  computeFontSize,
  computeTarget,
  displayKey,
  ensureProbeRunner,
  findDisplayEntry,
  fontSizeFromText,
  formatFontSize,
  migrateLegacyDisplays,
  normalizeStore,
  parseStoreText,
  pickFontSize,
  probeDpi,
  removeDisplay,
  resolveDisplayTarget,
  round4,
  round10,
  scanTopLevelMembers,
  serializeStore,
  shouldDebounceResize,
  upsertDisplay,
  withDisplaySettings,
  withZoom,
  writeDisplaySettingsCas,
  writeZoomCas,
} from "./zoom.js";

export const STATE_KEY = "dpi-zoom.state";
// Legacy shared key: read once at startup to migrate the old table into
// dpi-zoom.json, never written again.
export const DISPLAYS_KEY = "dpi-zoom.displays";

// The mod-owned persistence file, at the app home root, following the
// session-restore convention (session.json, session-restore-marker.json).
export const STORE_FILENAME = "dpi-zoom.json";

// A user edit seen while the display is not yet identified is held briefly and
// attributed only to a display measured at the same DPI, so a mid-move edit
// never lands on the wrong monitor.
export const PENDING_USER_MS = 10000;

// Settle and watch timers:
// Zero-process on_size_change triggers settle probe in 100 ms.
// Safety-net geometry polling on window.json every 500 ms (cheap file read, never a probe).
// Write debounce of 350 ms protects against self-induced resize without swallowing real moves.
export const SETTLE_MS = 100;
export const GEOMETRY_POLL_MS = 500;
export const WRITE_DEBOUNCE_MS = 350;

export const globalProbeState = {
  method: null,
  checked: false,
};

// One warning per distinct message: a broken probe must not spam the toasts.
const warnedErrors = new Set();

// Palette commands reach every shown copy, and module scope is shared by the
// copies of one build. Remember the last delivery so two copies cannot flip a
// toggle twice (a net no-op) or write zoom back to back.
const DUPLICATE_COMMAND_MS = 400;
let lastCommand = { name: "", at: 0 };

function claimCommand(name) {
  const now = Date.now();
  if (lastCommand.name === name && now - lastCommand.at < DUPLICATE_COMMAND_MS) return false;
  lastCommand = { name, at: now };
  return true;
}

export function storePath() {
  return `${appHome()}/${STORE_FILENAME}`;
}

/**
 * The store file's text plus parsed store. `store` is null when the file
 * exists but is unparsable — callers must not write over it blind.
 */
export async function loadStoreFile() {
  const raw = await readTextFile(storePath());
  if (raw == null) return { store: blankStore(), raw: null };
  return { store: parseStoreText(raw), raw };
}

/**
 * Read-modify-write of the store through the host's compare-and-swap file
 * API. A concurrent write (another copy of this mod) invalidates the snapshot:
 * re-read, re-apply the mutation, retry once. A corrupt file is never clobbered.
 */
export async function mutateStore(mutator) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { store, raw } = await loadStoreFile();
    if (store == null) return { status: "corrupt" };
    const next = mutator(store);
    try {
      await writeTextFile(storePath(), serializeStore(next), raw);
      return { status: "written", store: next };
    } catch {
      // expected-text mismatch: retry against a fresh read
    }
  }
  return { status: "conflict" };
}

/**
 * One-time import of the legacy `dpi-zoom.displays` shared table into the
 * store file. Runs only when no file exists yet, so it is idempotent and a
 * hand-placed file is left untouched.
 */
export async function migrateLegacyStore() {
  const { raw } = await loadStoreFile();
  if (raw != null) return false;
  const legacy = shared(DISPLAYS_KEY);
  if (!legacy || typeof legacy !== "object") return false;
  const store = migrateLegacyDisplays(legacy);
  if (Object.keys(store.displays).length === 0) return false;
  const outcome = await mutateStore(() => store);
  return outcome.status === "written";
}

/** The zoom a settings.json text holds, or null when unreadable. */
function fileZoom(raw) {
  if (raw == null) return null;
  try {
    return zoomFromText(raw);
  } catch {
    return null;
  }
}

/** The font_size a settings.json text holds (null when absent or unreadable). */
function fileFontSize(raw) {
  if (raw == null) return null;
  try {
    return fontSizeFromText(raw);
  } catch {
    return null;
  }
}

function normalizeState(value) {
  const v = value && typeof value === "object" ? value : {};
  const num = (x, fallback) => (typeof x === "number" && Number.isFinite(x) ? x : fallback);
  return {
    refDpi: num(v.refDpi, 0),
    refZoom: num(v.refZoom, 0),
    enabled: v.enabled !== false,
    lastDpi: num(v.lastDpi, 0),
    lastApplied: num(v.lastApplied, null),
    lastFontSize: num(v.lastFontSize, null),
    lastMatch: typeof v.lastMatch === "string" ? v.lastMatch : null,
  };
}

function readState() {
  return normalizeState(shared(STATE_KEY));
}

function writeState(state) {
  setShared(STATE_KEY, {
    refDpi: state.refDpi,
    refZoom: state.refZoom,
    enabled: state.enabled,
    lastDpi: state.lastDpi,
    lastApplied: state.lastApplied,
    lastFontSize: state.lastFontSize,
    lastMatch: state.lastMatch,
  });
}

function currentZoom() {
  const z = settings().zoom;
  return typeof z === "number" && Number.isFinite(z) ? z : 1;
}

function currentFontSize() {
  const s = settings().font_size;
  return typeof s === "number" && Number.isFinite(s) ? s : BASE_FONT_SIZE;
}

function settingsPath() {
  return `${appHome()}/settings.json`;
}

/** Sets settings.json's zoom and font_size through the compare-and-swap file API. */
function applyTarget(zoom, fontSize) {
  return writeDisplaySettingsCas(
    { readTextFile, writeTextFile },
    settingsPath(),
    { zoom, fontSize }
  );
}

/**
 * Host-backed probe, delegating to zoom.js's testable probeDpi with the real
 * process spawner and home directory. Its fast path runs the built dpi.exe
 * directly (~0.2 s), so a startup never waits on powershell.exe first.
 */
export function hostProbeDpi() {
  return probeDpi({
    execFn: exec,
    appHomeDir: appHome(),
    cscCandidates: CSC_CANDIDATES,
    state: globalProbeState,
  });
}

async function readWindowDisplayGuid() {
  let raw;
  try {
    raw = await readTextFile(`${appHome()}/window.json`);
  } catch {
    return null;
  }
  if (raw == null) return null;
  try {
    const data = JSON.parse(raw);
    return typeof data?.display === "string" ? data.display : null;
  } catch {
    return null;
  }
}

/**
 * Herdr's own window.json names the display the window is on. The `display`
 * GUID flips the moment the window moves to another monitor.
 * Returns a stable signature string, or null while the file is unreadable.
 */
async function readWindowGeometry() {
  let raw;
  try {
    raw = await readTextFile(`${appHome()}/window.json`);
  } catch {
    return null;
  }
  if (raw == null) return null;
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object") return null;
  return `${data.state ?? ""}|${data.display ?? ""}`;
}

export default class DpiZoom extends View {
  init(_props, cx) {
    this.busy = false;
    this.queuedReason = null;
    this.settleTask = null;
    this.watchTask = null;
    this.wasMaximized = false;
    this.lastLogicalSize = null;
    this.lastGeometry = null;
    this.fallbackReported = false;
    // Changing zoom/font_size resizes elements; those size events are ours,
    // so they are debounced by WRITE_DEBOUNCE_MS.
    this.lastWriteAt = 0;
    // Zoom ownership bookkeeping:
    // lastKnownZoom: the last settings.json zoom this process observed; the
    // transition counter that separates our own writes from user edits.
    this.lastKnownZoom = null;
    // Font bookkeeping mirrors the zoom one, fully independent: the mod's own
    // font writes must never be captured as user values, and user font edits
    // must be. lastKnownFont is null before the first observation; the font
    // the mod last wrote lives in shared state as lastFontSize.
    this.lastKnownFont = null;
    // lastIdentity: {guid,w,h,dpi} of the most recent probe with a complete
    // display identity; a user edit is attributed to it.
    this.lastIdentity = null;
    // pendingUserZoom/pendingUserFont: edits seen while no identity exists,
    // held briefly.
    this.pendingUserZoom = null;
    this.pendingUserFont = null;
    this.status = "Starting";

    // `herdr-app check` runs init() without a window and with real exec():
    // never probe, write, or start timers there.
    if (checking()) return;
    if (herdrWindow()?.platform !== "windows") {
      this.status = "Windows only";
      return;
    }

    this.wasMaximized = herdrWindow()?.maximized ?? false;

    // Safety-net watch on window.json (display GUID flip) and settings.json
    // (user zoom edits), one small file read per 500 ms tick, never a probe.
    this.watchTask = cx.timer.every(GEOMETRY_POLL_MS, async (timerCx) => {
      if (checking()) return;
      const w = herdrWindow();
      if (!w || w.platform !== "windows") return;
      if (!w.visible) return;
      if (w.maximized !== this.wasMaximized) {
        this.wasMaximized = w.maximized;
        this.scheduleSettleProbe(timerCx, "maximized", SETTLE_MS);
      }
      const geometry = await readWindowGeometry();
      if (geometry != null) {
        const previous = this.lastGeometry;
        this.lastGeometry = geometry;
        if (previous != null && previous !== geometry) {
          this.scheduleSettleProbe(timerCx, "display", SETTLE_MS);
        }
      }
      const raw = await readTextFile(settingsPath()).catch(() => null);
      await this.observeSettingsFile(fileZoom(raw), fileFontSize(raw), timerCx);
    });

    // Startup probe to capture initial display state and seed geometry baseline.
    cx.spawn(async (spawnCx) => {
      await migrateLegacyStore().catch(() => {});
      await this.runProbe(spawnCx, "start");
      // The fast path never pays the powershell.exe freshness check, so verify
      // the compiled probe here, off the styling critical path: if dpi.cs is
      // newer than dpi.exe (edited and reinstalled), this recompiles it and
      // later probes pick up the fresh binary; meanwhile the working exe answers.
      ensureProbeRunner({
        appHomeDir: appHome(),
        execFn: exec,
        cscCandidates: CSC_CANDIDATES,
        state: { checked: false, method: null },
      }).catch(() => {});
      this.lastGeometry = await readWindowGeometry();
      spawnCx.notify();
    });

    // Palette commands (dpi-zoom.toggle / .recalibrate / .pin / .status).
    cx.spawn(async (spawnCx) => {
      for (;;) {
        const command = await nextCommand();
        if (command) await this.handleCommand(command, spawnCx);
        spawnCx.notify();
      }
    });
  }

  async close(_cx) {
    this.settleTask?.cancel();
    this.watchTask?.cancel();
  }

  scheduleSettleProbe(cx, reason, delay = SETTLE_MS) {
    if (checking()) return;
    if (!readState().enabled) return;
    this.settleTask?.cancel();
    this.settleTask = cx.timer.after(delay, async (timerCx) => {
      this.settleTask = null;
      await this.runProbe(timerCx, reason);
      timerCx.notify();
    });
  }

  warnOnce(err) {
    const message = err instanceof Error ? err.message : String(err);
    if (warnedErrors.has(message)) return;
    warnedErrors.add(message);
    notify({ title: "DPI Zoom", body: message, level: "warning" });
  }

  /**
   * Saves the user-owned value(s) for the given display identity. Fields
   * left null keep whatever the entry already held, so a font capture never
   * rewrites the saved zoom and a zoom capture never drops the saved font.
   */
  async saveUserValues(identity, { zoom = null, fontSize = null }, source) {
    const key = displayKey(identity);
    if (!key) return false;
    const outcome = await mutateStore((store) =>
      upsertDisplay(store, key, { zoom, fontSize, source, ...identity, now: Date.now() })
    );
    return outcome.status === "written";
  }

  /**
   * Second pair of eyes on settings.json between probes. A user edit usually
   * arrives through the resize it causes (settle probe path), but an edit
   * that lands without a probe — or during the debounce window of an earlier
   * one — is caught here. Both `zoom` and `font_size` are judged, each with
   * its own lastKnown/lastApplied pair, so the mod's own writes to either
   * value are never mistaken for edits. The classification is identical to
   * runProbe's, so the two paths cannot double-record: whichever observes
   * the transition first moves the lastKnown value, and the other sees
   * "same".
   */
  async observeSettingsFile(observedZoom, observedFont, cx) {
    // The startup probe owns the first observation: it judges the file against
    // the persisted last-applied values with a display identity in hand.
    if (this.lastKnownZoom == null) return;
    const state = readState();
    if (observedZoom != null) {
      const verdict = classifyZoomChange(observedZoom, {
        lastKnownZoom: this.lastKnownZoom,
        lastAppliedZoom: state.lastApplied,
      });
      if (verdict !== "same" && verdict !== "unknown") {
        this.lastKnownZoom = observedZoom;
        // "startup-edit" is left for the probe path, which deduplicates it
        // against the store before capturing.
        if (verdict === "user-edit") {
          if (this.lastIdentity) {
            if (await this.saveUserValues(this.lastIdentity, { zoom: observedZoom }, "user")) {
              notify({
                title: "DPI Zoom",
                body: `Recorded zoom ${formatZoom(observedZoom)} as this display's own value.`,
                level: "info",
              });
            }
            // Re-run so the settle honors the new zoom (and the font tiers).
            this.scheduleSettleProbe(cx, "user", SETTLE_MS);
          } else {
            this.pendingUserZoom = { zoom: observedZoom, dpi: 0, at: Date.now() };
          }
        }
      }
    }
    if (observedFont != null && this.lastKnownFont != null) {
      const verdict = classifyZoomChange(observedFont, {
        lastKnownZoom: this.lastKnownFont,
        lastAppliedZoom: state.lastFontSize,
      });
      if (verdict !== "same" && verdict !== "unknown") {
        this.lastKnownFont = observedFont;
        if (verdict === "user-edit") {
          if (this.lastIdentity) {
            // Seed a brand-new entry with the file's current zoom: the user
            // chose this font while that zoom was in force. An existing entry
            // keeps its own saved zoom untouched.
            const { store } = await loadStoreFile();
            const seed = store ? findDisplayEntry(store, this.lastIdentity) : null;
            if (await this.saveUserValues(this.lastIdentity, {
              zoom: seed ? null : currentZoom(),
              fontSize: observedFont,
            }, "user")) {
              notify({
                title: "DPI Zoom",
                body: `Recorded font size ${formatFontSize(observedFont)} as this display's own value.`,
                level: "info",
              });
            }
          } else {
            this.pendingUserFont = { fontSize: observedFont, dpi: 0, at: Date.now() };
          }
        }
      }
    }
  }

  async runProbe(cx, reason) {
    if (this.busy) {
      this.queuedReason = reason;
      return;
    }
    const state = readState();
    if (!state.enabled && reason !== "status" && reason !== "recalibrate" && reason !== "pin") {
      this.status = "Disabled";
      return;
    }

    this.busy = true;
    try {
      const probe = await hostProbeDpi();
      if (probe.dpi === 0) {
        this.status = probe.error ? `No window: ${probe.error}` : "No herdr-app window";
        return;
      }

      const raw = await readTextFile(settingsPath());
      if (raw == null) {
        this.status = "settings.json is missing";
        return;
      }

      const zoomNow = currentZoom();
      const fontNow = currentFontSize();
      let refDpi = state.refDpi;
      let refZoom = state.refZoom;
      let lastApplied = state.lastApplied;
      let lastFontSize = state.lastFontSize;

      if (reason === "recalibrate" || !(refDpi > 0) || !(refZoom > 0)) {
        refDpi = probe.dpi;
        refZoom = zoomNow;
        lastApplied = null;
        lastFontSize = null;
      }

      const guid = await readWindowDisplayGuid();
      const identity = { guid, dpi: probe.dpi, w: probe.w, h: probe.h };
      const key = displayKey(identity);
      if (key) this.lastIdentity = identity;

      // A user edit captured while the display was not yet identified: apply
      // it now if it is still fresh and the DPI matches the display it was
      // made on, so it is never attributed to the wrong monitor.
      if (this.pendingUserZoom) {
        const pending = this.pendingUserZoom;
        const fresh = Date.now() - pending.at <= PENDING_USER_MS;
        const sameDpi = pending.dpi === 0 || pending.dpi === probe.dpi;
        if (!fresh) {
          this.pendingUserZoom = null;
        } else if (key && sameDpi) {
          this.pendingUserZoom = null;
          if (await this.saveUserValues(identity, { zoom: pending.zoom }, "user")) {
            notify({
              title: "DPI Zoom",
              body: `Recorded zoom ${formatZoom(pending.zoom)} as this display's own value.`,
              level: "info",
            });
          }
        }
      }
      if (this.pendingUserFont) {
        const pending = this.pendingUserFont;
        const fresh = Date.now() - pending.at <= PENDING_USER_MS;
        const sameDpi = pending.dpi === 0 || pending.dpi === probe.dpi;
        if (!fresh) {
          this.pendingUserFont = null;
        } else if (key && sameDpi) {
          this.pendingUserFont = null;
          const seedNow = fileFontSize(raw);
          const { store: pre } = await loadStoreFile();
          const seed = pre && findDisplayEntry(pre, identity);
          if (await this.saveUserValues(identity, {
            zoom: seed ? null : fileZoom(raw),
            fontSize: pending.fontSize ?? seedNow,
          }, "user")) {
            notify({
              title: "DPI Zoom",
              body: `Recorded font size ${formatFontSize(pending.fontSize ?? seedNow)} as this display's own value.`,
              level: "info",
            });
          }
        }
      }

      const { store: stored } = await loadStoreFile();
      let store = stored ?? blankStore();

      // Capture a user-authored zoom change BEFORE resolving, so this very
      // probe applies the user's number instead of clobbering it. The verdict
      // machinery lives in zoom.js's classifyZoomChange; a transition to
      // exactly what the mod last wrote is a self-write, never an edit.
      const observed = fileZoom(raw);
      const verdict = classifyZoomChange(observed, {
        lastKnownZoom: this.lastKnownZoom,
        lastAppliedZoom: state.lastApplied,
      });
      // A first-observation divergence can be a cross-session window move
      // that left the previous display's value in the file: when that number
      // already belongs to a saved display it is a leftover, not an edit
      // made here, and capturing it would pin the wrong value to this one.
      const residual =
        verdict === "startup-edit" &&
        Object.values(store.displays).some((e) => e.zoom === observed);
      if ((verdict === "user-edit" || verdict === "startup-edit") && observed != null && !residual) {
        if (key) {
          if (await this.saveUserValues(identity, { zoom: observed }, "user")) {
            notify({
              title: "DPI Zoom",
              body: `Recorded zoom ${formatZoom(observed)} as this display's own value.`,
              level: "info",
            });
            store = (await loadStoreFile()).store ?? store;
          }
        } else {
          // window.json unreadable: hold the edit for a display measured at
          // the same DPI within PENDING_USER_MS.
          this.pendingUserZoom = { zoom: observed, dpi: probe.dpi, at: Date.now() };
        }
      }
      if (observed != null) this.lastKnownZoom = observed;

      // The same verdict machinery runs for font_size, with its own
      // lastKnown/lastApplied pair, so a font the mod derived and wrote is
      // never captured as a user value — and a font the user typed is.
      const observedFont = fileFontSize(raw);
      const fontVerdict = classifyZoomChange(observedFont, {
        lastKnownZoom: this.lastKnownFont,
        lastAppliedZoom: state.lastFontSize,
      });
      // As with zoom: a first-observation font that already belongs to a
      // saved display is a cross-session move leftover, not an edit here.
      const fontResidual =
        fontVerdict === "startup-edit" &&
        Object.values(store.displays).some((e) => e.fontSize === observedFont);
      if ((fontVerdict === "user-edit" || fontVerdict === "startup-edit") && observedFont != null && !fontResidual) {
        if (key) {
          const seed = findDisplayEntry(store, identity);
          if (await this.saveUserValues(identity, {
            zoom: seed ? null : observed,
            fontSize: observedFont,
          }, "user")) {
            notify({
              title: "DPI Zoom",
              body: `Recorded font size ${formatFontSize(observedFont)} as this display's own value.`,
              level: "info",
            });
            store = (await loadStoreFile()).store ?? store;
          }
        } else {
          this.pendingUserFont = { fontSize: observedFont, dpi: probe.dpi, at: Date.now() };
        }
      }
      if (observedFont != null) this.lastKnownFont = observedFont;

      const resolved = resolveDisplayTarget({
        store,
        guid,
        dpi: probe.dpi,
        w: probe.w,
        h: probe.h,
        refZoom,
        refDpi,
        currentFont: observedFont,
        // The recalibrate-local copy: after a re-baseline the file's current
        // font is no longer treated as one the mod owns, so a user's number
        // survives the recalibration.
        lastAppliedFont: lastFontSize,
      });

      // A fuzzy hit is this display's value recorded under an older identity
      // (drifted resolution or reissued GUID): move it to the exact key.
      if (resolved.match === "user" && resolved.how !== "exact" && key && resolved.displayKey !== key) {
        const moved = await mutateStore((s) =>
          upsertDisplay(removeDisplay(s, resolved.displayKey), key, {
            zoom: resolved.matchedEntry.zoom,
            fontSize: resolved.matchedEntry.fontSize ?? null,
            source: resolved.matchedEntry.source,
            ...identity,
            note: resolved.matchedEntry.note ?? null,
            now: resolved.matchedEntry.updatedAt,
          })
        );
        if (moved.status === "written") {
          store = moved.store;
          notify({
            title: "DPI Zoom",
            body: `Adopted the saved zoom ${formatZoom(resolved.matchedEntry.zoom)} (matched by ${resolved.how}) as this display's value.`,
            level: "info",
          });
        }
      }

      const { zoom: targetZoom, fontSize: targetFontSize, match, matchedEntry } = resolved;

      let writtenZoom = null;
      let writtenFont = null;
      const zoomDiff = Math.abs(targetZoom - zoomNow) >= ZOOM_STEP;
      // Judge the font against the file's own number (null = key absent),
      // not the in-memory settings(): a preserved or already-saved value must
      // leave settings.json byte-identical.
      const fontDiff =
        targetFontSize != null &&
        (observedFont == null || Math.abs(targetFontSize - observedFont) >= 0.005);

      // Write only the key that actually moved: splicing a within-tolerance
      // value would reformat the user's own spelling (`13` -> `13.0`,
      // `12.72731` -> `12.7273`) on the way past, violating "a preserved
      // user font is never rewritten just because the display changed".
      if (state.enabled && (zoomDiff || fontDiff)) {
        const outcome = await applyTarget(
          zoomDiff ? targetZoom : null,
          fontDiff ? targetFontSize : null,
        );
        if (outcome.status === "written") {
          this.lastWriteAt = Date.now();
          if (zoomDiff) {
            writtenZoom = targetZoom;
            // The file now holds exactly what we wrote; record the
            // transition so the next observation sees "same", and a later
            // poll never mistakes our own write for a user edit.
            this.lastKnownZoom = targetZoom;
          }
          if (fontDiff) {
            writtenFont = targetFontSize;
            this.lastKnownFont = targetFontSize;
          }
        }
      }

      writeState({
        refDpi,
        refZoom,
        enabled: state.enabled,
        lastDpi: probe.dpi,
        lastApplied: writtenZoom ?? lastApplied,
        lastFontSize: writtenFont ?? lastFontSize,
        lastMatch: match,
      });

      let matchDesc = "";
      if (match === "user") {
        matchDesc =
          resolved.how === "exact"
            ? `your value for this display (${matchedEntry.source})`
            : `your value adopted by ${resolved.how} match (${matchedEntry.source})`;
      } else if (match === "formula") {
        matchDesc = `auto-detect: ref ${refDpi} dpi @ ${refZoom.toFixed(2)}`;
      } else {
        matchDesc = `default ${formatZoom(DEFAULT_ZOOM)}`;
      }

      let fallbackNote = "";
      if (probe.method === "powershell" && !this.fallbackReported) {
        this.fallbackReported = true;
        fallbackNote = " (csc probe unavailable; using powershell fallback)";
      }

      if (writtenZoom != null || writtenFont != null) {
        this.status = `DPI ${probe.dpi}: zoom ${zoomNow.toFixed(2)} → ${targetZoom.toFixed(2)}, font ${fontNow} → ${targetFontSize.toFixed(4)} (${matchDesc})${fallbackNote}`;
      } else {
        this.status = `DPI ${probe.dpi} (${matchDesc}): zoom ${targetZoom.toFixed(2)}, font ${targetFontSize.toFixed(4)}${fallbackNote}`;
      }
    } catch (err) {
      this.warnOnce(err);
      this.status = `Error: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      this.busy = false;
      const queued = this.queuedReason;
      this.queuedReason = null;
      if (queued) await this.runProbe(cx, queued);
    }
  }

  async handleCommand(command, cx) {
    if (!command) return;
    if (!claimCommand(command)) return;

    if (command === "dpi-zoom.toggle" || command === "toggle") {
      const state = readState();
      const enabled = !state.enabled;
      writeState({ ...state, enabled });
      notify({
        title: "DPI Zoom",
        body: enabled
          ? "Zoom compensation on; recalibrating from this display."
          : "Zoom compensation off; the current zoom stays as it is.",
        level: "info",
      });
      if (enabled) this.scheduleSettleProbe(cx, "start");
      return;
    }

    if (command === "dpi-zoom.recalibrate" || command === "recalibrate") {
      await this.runProbe(cx, "recalibrate");
      notify({
        title: "DPI Zoom",
        body: this.status,
        level: "info",
      });
      return;
    }

    if (command === "dpi-zoom.pin" || command === "pin") {
      try {
        const probe = await hostProbeDpi();
        const guid = await readWindowDisplayGuid();
        const zoomNow = currentZoom();
        const raw = await readTextFile(settingsPath()).catch(() => null);
        const fontNow = fileFontSize(raw) ?? currentFontSize();
        const identity = { guid, dpi: probe.dpi, w: probe.w, h: probe.h };
        const key = displayKey(identity);
        if (!key) {
          notify({
            title: "DPI Zoom",
            body: "Cannot identify this display (no GUID or resolution yet); nothing saved.",
            level: "warning",
          });
          return;
        }
        const saved = await this.saveUserValues(identity, { zoom: zoomNow, fontSize: fontNow }, "pin");
        notify({
          title: "DPI Zoom",
          body: saved
            ? `Saved zoom ${formatZoom(zoomNow)} and font ${formatFontSize(fontNow)} as this display's own values (${probe.dpi} dpi, ${probe.w}x${probe.h}).`
            : "Could not write dpi-zoom.json; nothing saved.",
          level: saved ? "info" : "warning",
        });
        await this.runProbe(cx, "pin");
      } catch (err) {
        this.warnOnce(err);
      }
      return;
    }

    if (command === "dpi-zoom.status" || command === "status") {
      if (this.busy) {
        notify({ title: "DPI Zoom", body: "A probe is already running.", level: "info" });
        return;
      }
      await this.runProbe(cx, "status");
      const state = readState();
      const ref = state.refDpi > 0 ? `${state.refDpi} dpi at zoom ${state.refZoom.toFixed(2)}` : "not captured yet";
      const guid = await readWindowDisplayGuid();
      const { store } = await loadStoreFile();
      const identity = this.lastIdentity || { guid, dpi: state.lastDpi, w: 0, h: 0 };
      const found = store ? findDisplayEntry(store, identity) : null;
      const savedDesc = found
        ? `zoom ${formatZoom(found.entry.zoom)}, font ${
            found.entry.fontSize != null ? formatFontSize(found.entry.fontSize) : "auto (invariant)"
          } (source: ${found.entry.source}, matched ${found.how})`
        : "none yet — auto-detect or 1.0 applies";
      notify({
        title: "DPI Zoom",
        body: `${this.status}\nDisplay GUID: ${guid || "unknown"}\nSaved value for this display: ${savedDesc}\nReference: ${ref}\nStore: ${STORE_FILENAME}\nEnabled: ${state.enabled ? "yes" : "no"}`,
        level: "info",
      });
    }
  }

  render() {
    const t = theme();
    return div()
      .id("root")
      .size_full()
      .on_size_change((size, cx) => {
        if (checking()) return;
        if (shouldDebounceResize(this.lastWriteAt, Date.now(), WRITE_DEBOUNCE_MS)) return;
        const previous = this.lastLogicalSize;
        this.lastLogicalSize = size;
        if (!previous) return;
        if (previous.width === size.width && previous.height === size.height) return;
        this.scheduleSettleProbe(cx, "size", SETTLE_MS);
      })
      .child(
        div()
          .p(6)
          .text_size(12)
          .text_color(t.muted ?? "#a1a1aa")
          .child(this.status)
      );
  }
}
