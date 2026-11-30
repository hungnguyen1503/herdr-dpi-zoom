// Pure helpers for dpi-zoom: the DPI-to-zoom mapping, per-display resolution,
// and textual settings.json dual-value splice. No host imports, so tests can import
// them directly.

export const MIN_ZOOM = 0.5;
export const MAX_ZOOM = 3.0;
export const ZOOM_STEP = 0.05;

// Sane bounds for a stored or spliced font_size; anything outside is coerced
// back or dropped rather than trusted into settings.json.
export const MIN_FONT_SIZE = 4.0;
export const MAX_FONT_SIZE = 72.0;

// A fresh display with no saved value and no usable reference gets a neutral
// 100%. The mod ships no table of guesses keyed to physical monitor sizes;
// every per-display value is learned from the user on that display.
export const DEFAULT_ZOOM = 1.0;

// Schema of the mod-owned file under the app home (dpi-zoom.json). Versioned
// so a later release can add fields without breaking older readers. The
// optional per-display `fontSize` field was added additively: version-1
// readers ignore it, and entries written before it existed simply have no
// font of their own, so no bump or rewrite is needed.
export const STORE_VERSION = 1;

const GUID_SHAPE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Display identity: GUID + logical resolution + DPI when known.
 * Returns null when the identity is incomplete so callers skip the store
 * instead of keying a value on partial information.
 */
export function displayKey({ guid, w, h, dpi }) {
  if (!guid || !(w > 0) || !(h > 0)) return null;
  return dpi > 0 ? `${guid}@${w}x${h}@${dpi}` : `${guid}@${w}x${h}`;
}

/** Coerces one stored entry, dropping anything without a usable zoom. */
function validEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (typeof entry.zoom !== "number" || !Number.isFinite(entry.zoom)) return null;
  const num = (x) => (typeof x === "number" && Number.isFinite(x) ? x : null);
  const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, round4(entry.zoom)));
  const out = {
    zoom,
    updatedAt: num(entry.updatedAt) ?? 0,
    source: entry.source === "pin" ? "pin" : "user",
  };
  // font_size is user-owned per display exactly like zoom, and optional:
  // entries written before this field existed simply have no fontSize.
  const fontSize = num(entry.fontSize);
  if (fontSize != null && fontSize > 0) {
    out.fontSize = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, round4(fontSize)));
  }
  if (typeof entry.guid === "string" && entry.guid) out.guid = entry.guid;
  const dpi = num(entry.dpi);
  if (dpi != null) out.dpi = dpi;
  const w = num(entry.w);
  if (w != null) out.w = w;
  const h = num(entry.h);
  if (h != null) out.h = h;
  if (typeof entry.note === "string" && entry.note) out.note = entry.note;
  return out;
}

export function blankStore() {
  return { version: STORE_VERSION, displays: {} };
}

/** Coerces any parsed value into a well-shaped store, dropping bad entries. */
export function normalizeStore(value) {
  const store = blankStore();
  const displays = value && typeof value === "object" ? value.displays : null;
  if (displays && typeof displays === "object" && !Array.isArray(displays)) {
    for (const [key, raw] of Object.entries(displays)) {
      const entry = validEntry(raw);
      if (entry) store.displays[key] = entry;
    }
  }
  return store;
}

/**
 * The store held by a file's text, or null when the text is unparsable.
 * A null result means "leave this file alone": corrupt content is never
 * silently clobbered, and the caller must not write over it blind.
 */
export function parseStoreText(text) {
  if (typeof text !== "string") return null;
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  return normalizeStore(data);
}

export function serializeStore(store) {
  const normalized = normalizeStore(store);
  return JSON.stringify({ version: STORE_VERSION, displays: normalized.displays }, null, 2) + "\n";
}

/**
 * Saves user-owned values for one display identity. `zoom` and `fontSize`
 * are independent: a field left null keeps whatever the entry already held
 * (so capturing a font edit never rewrites the saved zoom, and vice versa);
 * on a brand-new entry a null zoom drops the write, because zoom is required.
 */
export function upsertDisplay(store, key, { zoom = null, fontSize = null, source = null, guid = null, dpi = null, w = null, h = null, note = null, now = 0 } = {}) {
  const next = normalizeStore(store);
  if (!key) return next;
  const existing = next.displays[key];
  const entry = validEntry({
    zoom: zoom ?? existing?.zoom ?? null,
    fontSize: fontSize ?? existing?.fontSize ?? null,
    source: source ?? existing?.source ?? "user",
    guid: guid ?? existing?.guid ?? null,
    dpi: dpi ?? existing?.dpi ?? null,
    w: w ?? existing?.w ?? null,
    h: h ?? existing?.h ?? null,
    note: note ?? existing?.note ?? null,
    updatedAt: now,
  });
  if (!entry) return next;
  next.displays[key] = entry;
  return next;
}

export function removeDisplay(store, key) {
  const next = normalizeStore(store);
  if (key) delete next.displays[key];
  return next;
}

/**
 * Finds the saved value for a display. Tiers:
 * 1. the exact identity key (GUID + resolution + DPI);
 * 2. the same GUID at the same DPI after a resolution change (e.g. the
 *    monitor's mode was switched);
 * 3. the same DPI + resolution under a different GUID (Windows reissues a
 *    hardware GUID after replug or settings churn).
 * An entry whose recorded DPI disagrees with the probe is a stale window.json
 * GUID — the window moved and the file has not caught up — and is skipped, so
 * one display's value never leaks onto another.
 * The most recently updated entry wins when several candidates match.
 */
export function findDisplayEntry(store, { guid, dpi, w, h }) {
  const displays = normalizeStore(store).displays;
  const exact = displayKey({ guid, w, h, dpi });
  if (exact && displays[exact]) {
    return { key: exact, entry: displays[exact], how: "exact" };
  }
  const entries = Object.entries(displays).sort(
    (a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0)
  );
  if (guid) {
    for (const [key, entry] of entries) {
      if (entry.guid !== guid) continue;
      if (dpi > 0 && entry.dpi > 0 && entry.dpi !== dpi) continue;
      return { key, entry, how: "guid" };
    }
  }
  if (dpi > 0 && w > 0 && h > 0) {
    for (const [key, entry] of entries) {
      if (entry.dpi === dpi && entry.w === w && entry.h === h) {
        return { key, entry, how: "resolution" };
      }
    }
  }
  return null;
}

/**
 * Converts the legacy `dpi-zoom.displays` table (bare GUID or label keys) into
 * the versioned store. Every entry with a numeric zoom becomes a user-owned
 * value under the new identity key; GUID-shaped keys carry their guid field,
 * label keys match by DPI + resolution only. Garbage entries are dropped.
 */
export function migrateLegacyDisplays(table) {
  const store = blankStore();
  if (!table || typeof table !== "object") return store;
  for (const [key, raw] of Object.entries(table)) {
    const source = raw && typeof raw === "object" ? raw : {};
    const entry = validEntry({
      ...source,
      source: "user",
      guid: GUID_SHAPE.test(key) ? key : null,
      updatedAt: 0,
    });
    if (!entry) continue;
    const newKey =
      entry.w > 0 && entry.h > 0
        ? `${key}@${entry.w}x${entry.h}${entry.dpi > 0 ? `@${entry.dpi}` : ""}`
        : key;
    store.displays[newKey] = entry;
  }
  return store;
}

/**
 * Tells a user's edit in settings.json apart from the mod's own write.
 * Generic over any tracked numeric top-level value: the callers run it for
 * `zoom` and, with their own lastKnown/lastApplied font bookkeeping, for
 * `font_size` — the parameter names below are the zoom instantiation.
 * - observed: the value currently held by settings.json (null when unreadable)
 * - lastKnownZoom: the last value this process saw in the file (null before the
 *   first observation, i.e. right after startup)
 * - lastAppliedZoom: the last value the mod itself wrote (persists across
 *   restarts via shared state)
 * Verdicts:
 * - "unknown": no usable number; do nothing
 * - "same": the file has not moved since the last observation
 * - "init": first observation and the file still holds the mod's own value —
 *   a previous session's write, not an edit
 * - "startup-edit": first observation and the file differs from the last
 *   applied value — either a genuine offline edit or a cross-session window
 *   move leaving another display's value behind (callers deduplicate)
 * - "self-write": the file moved to exactly what the mod last wrote
 * - "user-edit": the file moved to something the mod did not write, observed
 *   mid-session while the display identity is known — always the user's choice
 * An in-session user edit that lands on exactly the last applied value is
 * indistinguishable from a self-write and is deliberately not captured.
 */
export function classifyZoomChange(observed, { lastKnownZoom = null, lastAppliedZoom = null } = {}) {
  if (typeof observed !== "number" || !Number.isFinite(observed)) return "unknown";
  if (lastKnownZoom == null) {
    if (lastAppliedZoom == null) return "init";
    return observed === lastAppliedZoom ? "init" : "startup-edit";
  }
  if (observed === lastKnownZoom) return "same";
  if (lastAppliedZoom != null && observed === lastAppliedZoom) return "self-write";
  return "user-edit";
}

export function round10(n) {
  return Math.round(n * 10 + 1e-6) / 10;
}

export function round4(n) {
  return Math.round(n * 10000 + 1e-6) / 10000;
}

export const BASE_FONT_SIZE = 14.0;

// Bounds (device px) for the terminal cell implied by a preserved user font.
// A user-chosen font_size is kept across a display change while the resulting
// cell stays inside this range; outside it the cell would be too small or too
// large to render correctly, and the invariant value is written instead.
export const MIN_CELL_EM = BASE_FONT_SIZE / 2; // 7
export const MAX_CELL_EM = BASE_FONT_SIZE * 2; // 28

/** Reference zoom at the reference DPI, scaled to another display's DPI. */
export function computeTarget(refZoom, refDpi, dpi) {
  if (!(refDpi > 0) || !(dpi > 0) || !(refZoom > 0)) return null;
  const raw = round10((refZoom * refDpi) / dpi);
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, raw));
}

/**
 * Terminal font size target. Herdr renders a cell as font_size * zoom * (dpi / 96)
 * device px, so the terminal cell is a constant size on every display when
 *
 *   font_size * zoom * (dpi / 96) = BASE_FONT_SIZE (14)
 *
 * i.e. font_size = 14 * 96 / (zoom * dpi): 14.0 at zoom 1.0 / 96 dpi,
 * 11.6667 at zoom 0.8 / 144 dpi. Unknown dpi (0/null) assumes 96.
 */
export function computeFontSize(zoom, dpi) {
  if (!(zoom > 0)) return null;
  const effectiveDpi = dpi > 0 ? dpi : 96;
  return round4((BASE_FONT_SIZE * 96) / (zoom * effectiveDpi));
}

/**
 * Terminal cell em in device pixels: font_size * zoom * (dpi / 96).
 */
export function computeEm(fontSize, zoom, dpi) {
  if (!(fontSize > 0) || !(zoom > 0) || !(dpi > 0)) return null;
  return round4(fontSize * zoom * (dpi / 96));
}

/**
 * Picks the font_size to apply on a settle. Precedence:
 * 1. the font saved for this display (a captured user edit or a pin);
 * 2. the invariant value — but only when the current file font is one the
 *    mod itself wrote (`lastAppliedFont`): a mod-derived number is ours to
 *    re-derive, so it follows the new zoom/DPI;
 * 3. otherwise the font already in settings.json is PRESERVED: a number the
 *    user chose (or a pristine config) is never rewritten just because the
 *    display changed, unless the cell it implies falls outside
 *    [MIN_CELL_EM, MAX_CELL_EM] device px, where rendering genuinely needs
 *    the invariant;
 * 4. no usable file font at all: the invariant value.
 */
export function pickFontSize({ entry = null, zoom, dpi, currentFont = null, lastAppliedFont = null } = {}) {
  if (entry && typeof entry.fontSize === "number") {
    return { fontSize: entry.fontSize, fontSource: "user" };
  }
  const derived = computeFontSize(zoom, dpi);
  if (typeof currentFont !== "number" || !Number.isFinite(currentFont) || currentFont <= 0) {
    return { fontSize: derived, fontSource: "derived" };
  }
  const modOwned =
    typeof lastAppliedFont === "number" &&
    Number.isFinite(lastAppliedFont) &&
    Math.abs(currentFont - lastAppliedFont) < 1e-4;
  if (modOwned) return { fontSize: derived, fontSource: "derived" };
  const em = computeEm(currentFont, zoom, dpi);
  const renders = em == null || (em >= MIN_CELL_EM && em <= MAX_CELL_EM);
  if (renders) return { fontSize: round4(currentFont), fontSource: "preserved" };
  return { fontSize: derived, fontSource: "derived" };
}

/**
 * Resolves the target zoom and font_size for the display the window settled on.
 * Zoom precedence:
 * 1. the value saved for this display (a captured user edit or a pin),
 * 2. the auto-detect formula round10(refZoom * refDpi / dpi),
 * 3. the neutral DEFAULT_ZOOM (1.0).
 * The returned `match` names the zoom tier and `how` refines a tier-1 hit:
 * "exact" identity, "guid" (resolution drift) or "resolution" (new GUID).
 * font_size is user-owned per display like zoom — see `pickFontSize` for its
 * precedence — and `fontSource` names the tier that answered.
 */
export function resolveDisplayTarget({ store, guid, dpi, w, h, refZoom, refDpi, currentFont = null, lastAppliedFont = null }) {
  const found = findDisplayEntry(store, { guid, dpi, w, h });
  if (found) {
    const zoom = found.entry.zoom;
    const font = pickFontSize({ entry: found.entry, zoom, dpi, currentFont, lastAppliedFont });
    return {
      zoom,
      fontSize: font.fontSize,
      fontSource: font.fontSource,
      match: "user",
      how: found.how,
      matchedEntry: found.entry,
      displayKey: found.key,
    };
  }
  const fallbackZoom = computeTarget(refZoom, refDpi, dpi);
  if (fallbackZoom != null) {
    const font = pickFontSize({ entry: null, zoom: fallbackZoom, dpi, currentFont, lastAppliedFont });
    return {
      zoom: fallbackZoom,
      fontSize: font.fontSize,
      fontSource: font.fontSource,
      match: "formula",
      how: null,
      matchedEntry: null,
      displayKey: null,
    };
  }
  const font = pickFontSize({ entry: null, zoom: DEFAULT_ZOOM, dpi, currentFont, lastAppliedFont });
  return {
    zoom: DEFAULT_ZOOM,
    fontSize: font.fontSize,
    fontSource: font.fontSource,
    match: "default",
    how: null,
    matchedEntry: null,
    displayKey: null,
  };
}

export const SETTLE_MS = 100;
export const GEOMETRY_POLL_MS = 500;
export const WRITE_DEBOUNCE_MS = 350;
export const PROBE_TIMEOUT_MS = 15000;
// Fast-path budget for the already-built dpi.exe: a probe that has not answered
// within this is not a runner, and the slow path below decides what is.
export const EXE_PROBE_TIMEOUT_MS = 2500;

export const CSC_CANDIDATES = [
  "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
  "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe",
];

/**
 * Checks whether a logical size change from GPUI should trigger a settle probe.
 * Returns true if both previous and next exist and their width or height differ.
 */
export function shouldTriggerOnSizeChange(previousSize, nextSize) {
  if (!nextSize) return false;
  if (!previousSize) return false;
  return previousSize.width !== nextSize.width || previousSize.height !== nextSize.height;
}

/**
 * Determines whether a size/resize callback should be ignored because
 * it was triggered by our own recent write to settings.json.
 */
export function shouldDebounceResize(lastWriteAt, now = Date.now(), debounceMs = WRITE_DEBOUNCE_MS) {
  if (!(lastWriteAt > 0)) return false;
  return now - lastWriteAt < debounceMs;
}

/**
 * Ensures a probe runner is available: checks if dpi.exe exists and is up to date,
 * attempts csc compilation if missing or stale, and falls back to powershell.
 */
export async function ensureProbeRunner({
  appHomeDir,
  execFn,
  cscCandidates = CSC_CANDIDATES,
  state = { checked: false, method: null },
}) {
  if (state.checked && state.method) return state.method;

  const modDir = `${appHomeDir}/mods/dpi-zoom`;
  const csPath = `${modDir}/dpi.cs`;
  const exePath = `${modDir}/dpi.exe`;
  const winCsPath = csPath.replace(/\//g, "\\");
  const winExePath = exePath.replace(/\//g, "\\");

  // 1. Check if dpi.exe exists and is newer than dpi.cs
  const checkCmd = `if ((Test-Path '${winExePath}') -and (Get-Item '${winExePath}').LastWriteTimeUtc -ge (Get-Item '${winCsPath}').LastWriteTimeUtc) { exit 0 } else { exit 1 }`;
  const checkRes = await execFn("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    checkCmd,
  ]).catch(() => ({ code: 1 }));

  if (checkRes && checkRes.code === 0) {
    state.method = "compiled";
    state.checked = true;
    return "compiled";
  }

  // 2. Try compiling with csc
  for (const csc of cscCandidates) {
    try {
      const res = await execFn(csc, [
        "/nologo",
        "/optimize+",
        `/out:${winExePath}`,
        winCsPath,
      ]);
      if (res && res.code === 0) {
        state.method = "compiled";
        state.checked = true;
        return "compiled";
      }
    } catch {
      // Candidate unavailable or compile failed
    }
  }

  // 3. Fallback to powershell.exe dpi.ps1
  state.method = "powershell";
  state.checked = true;
  return "powershell";
}

/**
 * Core probe executor: prefers the prebuilt dpi.exe directly (fast path, the only
 * path a healthy startup should take), falling back to the runner-deciding chain
 * and dpi.ps1 otherwise.
 */
export async function probeDpi({
  execFn,
  appHomeDir,
  cscCandidates = CSC_CANDIDATES,
  state = { checked: false, method: null },
}) {
  const modDir = `${appHomeDir}/mods/dpi-zoom`;
  const exePath = `${modDir}/dpi.exe`;
  const ps1Path = `${modDir}/dpi.ps1`;

  let stdout = "";
  let usedMethod = "compiled";

  // Fast path: run the built probe directly. The powershell.exe freshness check
  // in ensureProbeRunner costs a cold spawn (~0.4 s, and the ps1 probe ~1.2 s)
  // and only decides WHICH runner to use, so it must not sit between startup
  // and the first DPI value; it runs here only on the slow path, and as a
  // background verification at startup.
  if (state.method !== "powershell") {
    const res = await execFn(exePath, [], { timeout: EXE_PROBE_TIMEOUT_MS }).catch(() => null);
    const out = String(res?.stdout ?? "");
    if (res && res.code === 0 && out.trim()) {
      stdout = out;
      state.method = "compiled";
    }
  }

  if (!stdout) {
    const method = await ensureProbeRunner({ appHomeDir, execFn, cscCandidates, state });
    usedMethod = method;

    if (method === "compiled") {
      try {
        const res = await execFn(exePath, [], { timeout: PROBE_TIMEOUT_MS });
        stdout = String(res?.stdout ?? "");
      } catch {
        stdout = "";
      }
      if (!stdout.trim()) {
        usedMethod = "powershell";
        state.method = "powershell";
      }
    }

    if (usedMethod === "powershell") {
      const res = await execFn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ps1Path],
        { timeout: PROBE_TIMEOUT_MS }
      );
      stdout = String(res?.stdout ?? "");
    }
  }

  const lines = stdout
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  const line = lines.length > 0 ? lines[lines.length - 1] : "";
  if (!line) throw new Error(`dpi probe printed nothing`);
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error(`dpi probe printed invalid JSON: ${line.slice(0, 120)}`);
  }
  const dpi = Number(parsed?.dpi);
  if (!Number.isFinite(dpi)) throw new Error(`dpi probe printed no dpi: ${line.slice(0, 120)}`);
  return {
    dpi,
    w: Number(parsed?.w) || 0,
    h: Number(parsed?.h) || 0,
    win_w: Number(parsed?.win_w) || 0,
    win_h: Number(parsed?.win_h) || 0,
    error: typeof parsed?.error === "string" ? parsed.error : null,
    method: usedMethod,
  };
}

function detectEol(text) {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

/** Index just past the JSON string starting at `i` (text[i] === '"'). */
function skipString(text, i) {
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === "\\") {
      j++;
    } else if (text[j] === '"') {
      return j + 1;
    }
  }
  return text.length;
}

/** Index just past the JSON value starting at `i`, honouring nesting and strings. */
function skipValue(text, i) {
  let j = i;
  while (j < text.length && /\s/.test(text[j])) j++;
  if (text[j] === '"') return skipString(text, j);
  if (text[j] === "{" || text[j] === "[") {
    let depth = 0;
    for (let k = j; k < text.length; k++) {
      if (text[k] === '"') {
        k = skipString(text, k) - 1;
        continue;
      }
      if (text[k] === "{" || text[k] === "[") depth++;
      else if (text[k] === "}" || text[k] === "]") {
        depth--;
        if (depth === 0) return k + 1;
      }
    }
    return text.length;
  }
  // Scalar: ends at the member or object delimiter.
  while (j < text.length && text[j] !== "," && text[j] !== "}" && text[j] !== "]") j++;
  while (j > i && /\s/.test(text[j - 1])) j--;
  return j;
}

/**
 * The top-level members of a JSON object text, in order.
 * Each value span is exact, so a caller can splice it without reparsing.
 */
export function scanTopLevelMembers(text) {
  let i = 0;
  while (i < text.length && /\s/.test(text[i])) i++;
  if (text[i] !== "{") throw new Error("settings.json is not a JSON object");
  const braceAt = i;
  i++;
  const members = [];
  for (;;) {
    while (i < text.length && /[\s,]/.test(text[i])) i++;
    if (i >= text.length) throw new Error("settings.json ends before its closing brace");
    if (text[i] === "}") return { braceAt, members, endAt: i };
    if (text[i] !== '"') throw new Error("settings.json has an unexpected token");
    const keyEnd = skipString(text, i);
    const key = JSON.parse(text.slice(i, keyEnd));
    let k = keyEnd;
    while (k < text.length && /\s/.test(text[k])) k++;
    if (text[k] !== ":") throw new Error("settings.json member has no colon");
    k++;
    while (k < text.length && /\s/.test(text[k])) k++;
    const valueEnd = skipValue(text, k);
    members.push({ key, keyStart: i, keyEnd, valueStart: k, valueEnd });
    i = valueEnd;
  }
}

export function formatZoom(zoom) {
  return Number.isInteger(zoom) ? zoom.toFixed(1) : String(zoom);
}

export function formatFontSize(fontSize) {
  const rounded = round4(fontSize);
  return Number.isInteger(rounded) ? rounded.toFixed(1) : String(rounded);
}

export function formatValue(key, value) {
  if (key === "zoom") return formatZoom(value);
  if (key === "font_size") return formatFontSize(value);
  return String(value);
}

/**
 * Splicing both `zoom` and `font_size` (or any set of top-level keys) into JSON text.
 * Preserves line endings (CRLF/LF), indentation, and all other keys byte-for-byte.
 */
export function withDisplaySettings(text, updates) {
  if (!updates || typeof updates !== "object") return text;
  const normalizedUpdates = {};
  if (updates.zoom != null) normalizedUpdates.zoom = updates.zoom;
  if (updates.font_size != null) normalizedUpdates.font_size = updates.font_size;
  else if (updates.fontSize != null) normalizedUpdates.font_size = updates.fontSize;

  const keysToUpdate = Object.keys(normalizedUpdates);
  if (keysToUpdate.length === 0) return text;

  const { braceAt, members, endAt } = scanTopLevelMembers(text);
  const present = [];
  const missing = [];

  for (const key of keysToUpdate) {
    const value = normalizedUpdates[key];
    const formatted = formatValue(key, value);
    const member = members.find((m) => m.key === key);
    if (member) {
      present.push({ member, formatted, key });
    } else {
      missing.push({ key, formatted });
    }
  }

  // If nothing actually changes and no keys are missing, return unchanged text
  const noChanges =
    missing.length === 0 &&
    present.every(({ member, formatted }) => text.slice(member.valueStart, member.valueEnd) === formatted);
  if (noChanges) return text;

  let result = text;

  // Replace existing members from back of file to front so earlier offsets remain valid
  present.sort((a, b) => b.member.valueStart - a.member.valueStart);
  for (const { member, formatted } of present) {
    if (result.slice(member.valueStart, member.valueEnd) !== formatted) {
      result = result.slice(0, member.valueStart) + formatted + result.slice(member.valueEnd);
    }
  }

  // If there are missing keys to insert, re-scan and insert them
  if (missing.length > 0) {
    const scan = scanTopLevelMembers(result);
    const afterBrace = scan.braceAt + 1;
    const first = scan.members[0];

    if (first) {
      const lead = result.slice(afterBrace, first.keyStart);
      const formattedInsertions = missing
        .map(({ key, formatted }) => `"${key}": ${formatted},`)
        .join(lead);
      result =
        result.slice(0, afterBrace) +
        lead +
        formattedInsertions +
        lead +
        result.slice(first.keyStart);
    } else {
      const eol = detectEol(result);
      const inner = result.slice(afterBrace, scan.endAt);
      const closingIndent = /[ \t]*$/.exec(inner)[0];
      const memberIndent = closingIndent + "  ";
      const formattedInsertions = missing
        .map(({ key, formatted }) => `${memberIndent}"${key}": ${formatted}`)
        .join("," + eol);
      result =
        result.slice(0, afterBrace) +
        eol +
        formattedInsertions +
        eol +
        closingIndent +
        result.slice(scan.endAt);
    }
  }

  return result;
}

/**
 * The text with only the top-level `zoom` value changed.
 * Backward compatible helper for existing callers and tests.
 */
export function withZoom(text, zoom) {
  return withDisplaySettings(text, { zoom });
}

/** The `zoom` value a settings.json text holds, defaulting to 1. */
export function zoomFromText(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("settings.json is not valid JSON");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("settings.json is not a JSON object");
  }
  return typeof data.zoom === "number" && Number.isFinite(data.zoom) ? data.zoom : 1;
}

/** The `font_size` value a settings.json text holds, or null if absent. */
export function fontSizeFromText(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("settings.json is not valid JSON");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("settings.json is not a JSON object");
  }
  return typeof data.font_size === "number" && Number.isFinite(data.font_size) ? data.font_size : null;
}

/**
 * Writes zoom and font_size through the host's compare-and-swap file API.
 * Atomically splices both values in one write and preserves all formatting.
 */
export async function writeDisplaySettingsCas(io, path, { zoom = null, fontSize = null }) {
  let raw = await io.readTextFile(path);
  if (raw == null) return { status: "missing" };

  const targetZoom = typeof zoom === "number" && Number.isFinite(zoom) ? zoom : null;
  const targetFontSize = typeof fontSize === "number" && Number.isFinite(fontSize) ? round4(fontSize) : null;

  const currentZ = zoomFromText(raw);
  const currentF = fontSizeFromText(raw);
  const zoomMatches = targetZoom == null || currentZ === targetZoom;
  const fontMatches = targetFontSize == null || (currentF != null && Math.abs(currentF - targetFontSize) < 1e-4);
  if (zoomMatches && fontMatches) return { status: "already" };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const next = withDisplaySettings(raw, { zoom: targetZoom, font_size: targetFontSize });
      let check;
      try {
        check = JSON.parse(next);
      } catch {
        throw new Error("refusing to write settings.json: the spliced text is not valid JSON");
      }
      if (!check || typeof check !== "object" || Array.isArray(check)) {
        throw new Error("refusing to write settings.json: spliced text is not an object");
      }
      if (targetZoom != null && check.zoom !== targetZoom) {
        throw new Error("refusing to write settings.json: the spliced zoom does not verify");
      }
      if (targetFontSize != null && Math.abs(check.font_size - targetFontSize) > 1e-4) {
        throw new Error("refusing to write settings.json: the spliced font_size does not verify");
      }
      await io.writeTextFile(path, next, raw);
      return { status: "written" };
    } catch (err) {
      if (attempt === 1) throw err instanceof Error ? err : new Error(String(err));
      raw = await io.readTextFile(path);
      if (raw == null) return { status: "missing" };
      const freshZ = zoomFromText(raw);
      const freshF = fontSizeFromText(raw);
      const freshZMatches = targetZoom == null || freshZ === targetZoom;
      const freshFMatches = targetFontSize == null || (freshF != null && Math.abs(freshF - targetFontSize) < 1e-4);
      if (freshZMatches && freshFMatches) return { status: "already" };
    }
  }
  return { status: "missing" };
}

/**
 * Backward compatible CAS writer. Accepts either target zoom number or an options object.
 */
export async function writeZoomCas(io, path, target, maybeFontSize = null) {
  if (typeof target === "object" && target !== null) {
    return writeDisplaySettingsCas(io, path, {
      zoom: target.zoom,
      fontSize: target.fontSize ?? target.font_size,
    });
  }
  return writeDisplaySettingsCas(io, path, {
    zoom: target,
    fontSize: maybeFontSize,
  });
}
