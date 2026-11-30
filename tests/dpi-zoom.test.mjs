// Tests for dpi-zoom's pure helpers: the settings.json splice and the
// DPI-to-zoom mapping. Run: node --test tests/dpi-zoom.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import {
  BASE_FONT_SIZE,
  DEFAULT_ZOOM,
  GEOMETRY_POLL_MS,
  SETTLE_MS,
  STORE_VERSION,
  WRITE_DEBOUNCE_MS,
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
  probeDpi,
  removeDisplay,
  resolveDisplayTarget,
  round4,
  round10,
  scanTopLevelMembers,
  serializeStore,
  shouldDebounceResize,
  shouldTriggerOnSizeChange,
  upsertDisplay,
  withDisplaySettings,
  withZoom,
  writeDisplaySettingsCas,
  writeZoomCas,
  zoomFromText,
} from "../mods/dpi-zoom/zoom.js";

// A snapshot of the real ~/.config/herdr-app/settings.json taken on this
// laptop while it used CRLF line endings and `1.0` spellings, so a round-trip
// through JSON.stringify is visible immediately. Herdr itself rewrites this
// file and has since switched to LF with bare `1`; both spellings are covered
// (see the no-zoom-insert and CRLF tests below).
const REAL = '{\r\n  "zoom": 1.0,\r\n  "sounds": {\r\n    "enabled": true\r\n  },\r\n  "font_ligatures": false,\r\n  "terminal_line_height": 1.0,\r\n  "terminal_cell_width": 1.0,\r\n  "terminal_scroll_speed": 1.0,\r\n  "minimum_contrast": 1.0,\r\n  "font": "CaskaydiaCove Nerd Font",\r\n  "ui_font": "CaskaydiaCove Nerd Font",\r\n  "font_size": 16,\r\n  "font_weight": 400,\r\n  "font_weight_bold": 700\r\n}\r\n';

function differingBytes(a, b) {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  const count = Math.max(bufA.length, bufB.length);
  const spans = [];
  for (let i = 0; i < count; i++) {
    if (bufA[i] !== bufB[i]) spans.push(i);
  }
  return spans;
}

test("real file: 1.0 -> 1.5 splices only the zoom value", () => {
  const out = withZoom(REAL, 1.5);
  assert.equal(JSON.parse(out).zoom, 1.5);
  assert.equal(out.length, REAL.length, "same length: one character replaced");
  const spans = differingBytes(REAL, out);
  assert.deepEqual(spans, [15], "only the digit after '1.' changed");
  assert.equal(REAL[15], "0");
  assert.equal(out[15], "5");
});

test("real file: 1.0 -> 0.9 replaces only the digits after ':'", () => {
  const out = withZoom(REAL, 0.9);
  assert.equal(JSON.parse(out).zoom, 0.9);
  const spans = differingBytes(REAL, out);
  assert.deepEqual(spans, [13, 15]);
  assert.equal(REAL.slice(13, 16), "1.0");
  assert.equal(out.slice(13, 16), "0.9");
});

test("same value is a byte-identical no-op", () => {
  assert.equal(withZoom(REAL, 1), REAL);
});

test("CRLF survives and no bare LF is introduced", () => {
  const out = withZoom(REAL, 2);
  assert.equal((out.match(/\r\n/g) || []).length, 16);
  assert.equal((out.match(/(?<!\r)\n/g) || []).length, 0);
  assert.ok(out.endsWith("}\r\n"));
});

test("unrelated 1.0 values keep their spelling", () => {
  const out = JSON.parse(withZoom(REAL, 1.5));
  for (const key of [
    "terminal_line_height",
    "terminal_cell_width",
    "terminal_scroll_speed",
    "minimum_contrast",
  ]) {
    assert.equal(out[key], 1);
  }
  // ...and the raw text still spells them 1.0, which JSON.parse cannot show.
  const raw = withZoom(REAL, 1.5);
  assert.equal((raw.match(/1\.0,/g) || []).length, 4);
});

test("empty object inserts a valid member with no trailing comma", () => {
  const out = withZoom("{}", 1.5);
  assert.equal(JSON.parse(out).zoom, 1.5);
  assert.ok(!/,\s*}/.test(out), "no dangling comma in an empty object");
  assert.equal(out, '{\n  "zoom": 1.5\n}');
});

test("object with other members but no zoom inserts an indented member", () => {
  const text = '{\n  "sounds": {\n    "enabled": true\n  }\n}\n';
  const out = withZoom(text, 1.2);
  // Exact: one member inserted, no duplicated indent and no blank line.
  assert.equal(
    out,
    '{\n  "zoom": 1.2,\n  "sounds": {\n    "enabled": true\n  }\n}\n',
  );
  assert.deepEqual(JSON.parse(out), { zoom: 1.2, sounds: { enabled: true } });
  assert.equal((out.match(/\r\n/g) || []).length, 0);
});

test("CRLF file with no zoom inserts CRLF, not LF", () => {
  const text = '{\r\n  "font_size": 16\r\n}\r\n';
  const out = withZoom(text, 2);
  assert.equal(out, '{\r\n  "zoom": 2.0,\r\n  "font_size": 16\r\n}\r\n');
  assert.equal(JSON.parse(out).zoom, 2);
  assert.equal((out.match(/(?<!\r)\n/g) || []).length, 0);
});

test("absent zoom inserted right before the closing brace when only whitespace follows", () => {
  // Last member with no trailing comma: the new member owns the comma.
  const out = withZoom('{ "a": 1 }', 1.5);
  assert.equal(out, '{ "zoom": 1.5, "a": 1 }');
  assert.equal(JSON.parse(out).zoom, 1.5);
});

test("nested zoom is untouched", () => {
  const text = '{\n  "zoom": 1,\n  "sounds": {\n    "zoom": 9\n  }\n}\n';
  const out = withZoom(text, 1.5);
  const parsed = JSON.parse(out);
  assert.equal(parsed.zoom, 1.5);
  assert.equal(parsed.sounds.zoom, 9);
});

test("escaped quotes and braces inside strings do not confuse the scanner", () => {
  const text = '{\n  "font": "a\\"b{}\\", c",\n  "zoom": 1\n}\n';
  const out = withZoom(text, 1.5);
  const parsed = JSON.parse(out);
  assert.equal(parsed.zoom, 1.5);
  assert.equal(parsed.font, 'a"b{}", c');
});

test("'zoom' as a substring of a string value is untouched", () => {
  const text = '{\n  "label": "zoom: 1.0",\n  "zoom": 1\n}\n';
  const out = withZoom(text, 1.5);
  const parsed = JSON.parse(out);
  assert.equal(parsed.zoom, 1.5);
  assert.equal(parsed.label, "zoom: 1.0");
});

test("a key named like zoom inside an array is not the top-level member", () => {
  const text = '{\n  "list": [{"zoom": 7}],\n  "zoom": 1\n}\n';
  const out = withZoom(text, 1.5);
  const parsed = JSON.parse(out);
  assert.equal(parsed.zoom, 1.5);
  assert.deepEqual(parsed.list, [{ zoom: 7 }]);
});

test("scanTopLevelMembers reports exact spans", () => {
  const { members } = scanTopLevelMembers('{ "a": 1, "b": {"c": 2}, "d": "x" }');
  assert.deepEqual(
    members.map((m) => m.key),
    ["a", "b", "d"],
  );
  assert.equal('{ "a": 1, "b": {"c": 2}, "d": "x" }'.slice(members[1].valueStart, members[1].valueEnd), '{"c": 2}');
});

test("non-object and truncated JSON throw", () => {
  assert.throws(() => withZoom("[1, 2]", 1));
  assert.throws(() => withZoom('{"zoom": 1', 1.5));
  assert.throws(() => withZoom('{ "zoom" 1 }', 1.5));
});

test("current live spelling: LF, bare 1 -> 1.5 leaves every other byte", () => {
  // What Herdr writes today (339 bytes, 16 LF): bare integers, no CRLF.
  const live = '{\n  "zoom": 1,\n  "sounds": {\n    "enabled": true\n  },\n  "font_ligatures": false,\n  "terminal_line_height": 1,\n  "terminal_cell_width": 1,\n  "terminal_scroll_speed": 1,\n  "minimum_contrast": 1,\n  "font": "CaskaydiaCove Nerd Font",\n  "ui_font": "CaskaydiaCove Nerd Font",\n  "font_size": 15,\n  "font_weight": 400,\n  "font_weight_bold": 700\n}\n';
  const out = withZoom(live, 1.5);
  assert.equal(JSON.parse(out).zoom, 1.5);
  assert.equal((out.match(/\r/g) || []).length, 0, "no CR is introduced");
  assert.equal((out.match(/1\.0/g) || []).length, 0, "bare integers stay bare");
  assert.equal(out.length, live.length + 2, "only '1' -> '1.5' grows the text");
  // The insertion shifts everything after it, so compare the two halves.
  assert.equal(out.slice(0, 12), live.slice(0, 12), "prefix before the value is untouched");
  assert.equal(out.slice(12, 15), "1.5", "exactly the zoom value is rewritten");
  assert.equal(out.slice(15), live.slice(13), "everything after the value is byte-identical");
});

test("computeTarget: 144 dpi reference to 96 dpi is 1.5", () => {
  assert.equal(computeTarget(1, 144, 96), 1.5);
  assert.equal(computeTarget(1, 144, 144), 1);
});

test("computeTarget: DISPLAY2 (96 dpi, 1.2 zoom) <-> DISPLAY1 (144 dpi, 0.8 zoom) round-trips cleanly", () => {
  const toDisplay1 = computeTarget(1.2, 96, 144);
  assert.equal(toDisplay1, 0.8);
  const backToDisplay2 = computeTarget(0.8, 144, 96);
  assert.equal(backToDisplay2, 1.2);
  assert.equal(computeTarget(toDisplay1, 144, 96), 1.2);
});

test("computeTarget: 1.0 at 96 dpi <-> 144 dpi scales accurately", () => {
  assert.equal(computeTarget(1.0, 96, 144), 0.7);
  assert.equal(computeTarget(1.5, 144, 96), 2.3);
});

test("computeTarget: clamps to 0.5 and 3.0", () => {
  assert.equal(computeTarget(1, 144, 480), 0.5);
  assert.equal(computeTarget(3, 144, 96), 3);
  assert.equal(computeTarget(1.2, 144, 96), 1.8);
});

test("computeTarget: missing inputs give null", () => {
  assert.equal(computeTarget(0, 144, 96), null);
  assert.equal(computeTarget(1, 0, 96), null);
  assert.equal(computeTarget(1, 144, 0), null);
});

// A fake settings.json with the host's compare-and-swap semantics: a write is
// rejected when the caller's expected snapshot is no longer the file's text.
function fakeIo(initial) {
  let text = initial;
  const writes = [];
  return {
    reads: 0,
    writes,
    get text() {
      return text;
    },
    // Simulate another writer between our read and our write.
    poke(next) {
      text = next;
    },
    async readTextFile() {
      this.reads++;
      return text;
    },
    async writeTextFile(_path, next, expected) {
      writes.push({ next, expected });
      if (expected !== text) throw new Error("settings.json changed since it was read");
      text = next;
    },
  };
}

test("writeZoomCas: writes once and only the zoom changes", async () => {
  const io = fakeIo(REAL);
  const out = await writeZoomCas(io, "settings.json", 1.5);
  assert.deepEqual(out, { status: "written" });
  assert.equal(io.writes.length, 1);
  assert.equal(JSON.parse(io.text).zoom, 1.5);
  assert.equal(io.text.length, REAL.length);
});

test("writeZoomCas: a file already at the target is never written", async () => {
  const io = fakeIo(REAL);
  const out = await writeZoomCas(io, "settings.json", 1);
  assert.deepEqual(out, { status: "already" });
  assert.equal(io.writes.length, 0);
  assert.equal(io.text, REAL, "byte-identical, no reformatting");
});

test("writeZoomCas: a missing file ends the attempt without creating it", async () => {
  const io = fakeIo(null);
  const out = await writeZoomCas(io, "settings.json", 1.5);
  assert.deepEqual(out, { status: "missing" });
  assert.equal(io.writes.length, 0);
  assert.equal(io.text, null);
});

test("writeZoomCas: stale snapshot is re-read and retried once", async () => {
  const io = fakeIo(REAL);
  const other = REAL.replace('"font_size": 16', '"font_size": 18');
  // Another writer lands between our read and our first write.
  const realWrite = io.writeTextFile.bind(io);
  let first = true;
  io.writeTextFile = async (path, next, expected) => {
    if (first) {
      first = false;
      io.poke(other);
    }
    return realWrite(path, next, expected);
  };
  const out = await writeZoomCas(io, "settings.json", 1.5);
  assert.deepEqual(out, { status: "written" });
  assert.equal(io.writes.length, 2, "one rejected, one accepted");
  const parsed = JSON.parse(io.text);
  assert.equal(parsed.zoom, 1.5);
  assert.equal(parsed.font_size, 18, "the other writer's change survives");
});

test("writeZoomCas: a second rejection propagates, no infinite retry", async () => {
  const io = fakeIo(REAL);
  let attempts = 0;
  io.writeTextFile = async () => {
    attempts++;
    throw new Error("settings.json changed since it was read");
  };
  await assert.rejects(() => writeZoomCas(io, "settings.json", 1.5), /changed since it was read/);
  assert.equal(attempts, 2, "exactly one retry, then the error propagates");
});

test("writeZoomCas: retry finds the target already set and stops", async () => {
  const io = fakeIo(REAL);
  const other = REAL.replace('"zoom": 1.0', '"zoom": 1.5');
  const realWrite = io.writeTextFile.bind(io);
  let first = true;
  io.writeTextFile = async (path, next, expected) => {
    if (first) {
      first = false;
      io.poke(other);
    }
    return realWrite(path, next, expected);
  };
  const out = await writeZoomCas(io, "settings.json", 1.5);
  assert.deepEqual(out, { status: "already" });
  assert.equal(io.writes.length, 1, "no second write after the target appeared");
  assert.equal(io.text, other);
});

test("writeZoomCas: the verify gate refuses a splice that parses to the wrong zoom", async () => {
  // A duplicate key: the scanner splices the first `zoom`, but JSON.parse
  // honours the last, so the written text would not hold the target. The gate
  // must catch that instead of writing a file whose zoom is still 1.
  const io = fakeIo('{\n  "zoom": 1,\n  "zoom": 1\n}\n');
  let wrote = false;
  io.writeTextFile = async () => {
    wrote = true;
  };
  await assert.rejects(() => writeZoomCas(io, "settings.json", 1.5), /does not verify/);
  assert.equal(wrote, false, "nothing reaches the file");
  assert.equal(io.text, '{\n  "zoom": 1,\n  "zoom": 1\n}\n', "the original is untouched");
});

test("writeZoomCas never writes unparsable text (verification is a hard gate)", async () => {
  const io = fakeIo(REAL);
  let seen = [];
  io.writeTextFile = async (_p, text) => {
    seen.push(text);
    JSON.parse(text); // would throw if a bad splice slipped through
  };
  await writeZoomCas(io, "settings.json", 1.5);
  assert.equal(seen.length, 1);
  assert.equal(JSON.parse(seen[0]).zoom, 1.5);
});

// --- New tests for display table, font size decoupling, and fast apply ---

// Real settings.json snapshot with LF and integer 1 values:
const REAL_LF = '{\n  "zoom": 1.2,\n  "sounds": {\n    "enabled": true\n  },\n  "font_ligatures": false,\n  "terminal_line_height": 1,\n  "terminal_cell_width": 1,\n  "terminal_scroll_speed": 1,\n  "minimum_contrast": 1,\n  "font": "CaskaydiaCove Nerd Font",\n  "ui_font": "CaskaydiaCove Nerd Font",\n  "font_size": 13.3333,\n  "font_weight": 400,\n  "font_weight_bold": 700\n}\n';

test("computeFontSize: cell invariant font_size * zoom * dpi/96 = 14 on every display", () => {
  // 27 inch (zoom 1.0, 96 dpi):
  const f27 = computeFontSize(1.0, 96);
  assert.equal(f27, 14.0);
  const em27 = computeEm(f27, 1.0, 96);
  assert.equal(em27, 14.0);
  assert.equal(em27, 14 * (96 / 96));

  // laptop (zoom 0.8, 144 dpi): 14 * 96 / (0.8 * 144) = 11.6667
  const fLap = computeFontSize(0.8, 144);
  assert.equal(fLap, 11.6667);
  const emLap = computeEm(fLap, 0.8, 144);
  assert.equal(Math.round(emLap), 14, `emLap ${emLap} must be 14 device px`);
  assert.ok(Math.abs(emLap - 14.0) < 0.001, `emLap ${emLap} ~ 14.0`);

  // company 25 inch (zoom 1.0, 96 dpi): same as the 27 inch rule
  const f25 = computeFontSize(1.0, 96);
  assert.equal(f25, 14.0);
  assert.equal(computeEm(f25, 1.0, 96), 14.0);

  // unknown dpi assumes 96
  assert.equal(computeFontSize(1.0, null), 14.0);
  assert.equal(computeFontSize(1.0, 0), 14.0);
  assert.equal(computeFontSize(0), null);

  // the invariant holds for any saved per-display value
  for (const [zoom, dpi] of [[1.0, 96], [0.8, 144], [1.35, 120], [2.0, 96]]) {
    const fs = computeFontSize(zoom, dpi);
    const em = computeEm(fs, zoom, dpi);
    assert.equal(Math.round(em), 14, `zoom ${zoom} at ${dpi} dpi: font_size ${fs} gives em ${em}, want 14`);
  }
});

// Two neutral sample identities: the helpers know nothing about sizes,
// brands, or the engineer's monitors — the store is purely user-owned.
const LAP = { guid: "aaaaaaaa-0000-4000-8000-000000000001", w: 1920, h: 1080, dpi: 144 };
const EXT = { guid: "bbbbbbbb-0000-4000-8000-000000000002", w: 2560, h: 1440, dpi: 96 };

function sampleStore() {
  let s = blankStore();
  s = upsertDisplay(s, displayKey(LAP), { zoom: 0.8, source: "user", ...LAP, now: 10 });
  s = upsertDisplay(s, displayKey(EXT), { zoom: 1.2, source: "pin", ...EXT, now: 20 });
  return s;
}

test("displayKey: GUID + resolution + DPI identity; incomplete identity is null", () => {
  assert.equal(displayKey({ guid: "g1", w: 1920, h: 1080, dpi: 144 }), "g1@1920x1080@144");
  assert.equal(displayKey({ guid: "g1", w: 1920, h: 1080, dpi: 0 }), "g1@1920x1080");
  assert.equal(displayKey({ guid: null, w: 1920, h: 1080, dpi: 96 }), null);
  assert.equal(displayKey({ guid: "g1", w: 0, h: 1080, dpi: 96 }), null);
});

test("store round-trip: serialize then parse preserves entries; corrupt text refuses", () => {
  const store = sampleStore();
  const text = serializeStore(store);
  assert.equal(JSON.parse(text).version, STORE_VERSION);
  const again = parseStoreText(text);
  assert.deepEqual(again.displays, store.displays);
  assert.equal(parseStoreText("{ not json"), null);
  assert.equal(parseStoreText("[1,2]"), null);
  assert.equal(parseStoreText(null), null);
});

test("normalizeStore: junk dropped, zoom clamped, source defaulted", () => {
  const store = normalizeStore({
    displays: {
      ok: { zoom: 1.5, source: "pin", updatedAt: 5 },
      str: { zoom: "1.5" },
      nan: { zoom: NaN },
      huge: { zoom: 9 },
      tiny: { zoom: 0.01 },
      weird: { zoom: 1.1, source: "bogus" },
      nul: null,
    },
  });
  assert.deepEqual(Object.keys(store.displays).sort(), ["huge", "ok", "tiny", "weird"]);
  assert.equal(store.displays.huge.zoom, 3.0);
  assert.equal(store.displays.tiny.zoom, 0.5);
  assert.equal(store.displays.weird.source, "user");
  assert.equal(store.version, STORE_VERSION);
});

test("precedence: saved user value wins over the auto-detect formula", () => {
  const store = sampleStore();
  // On the laptop, the formula (ref 1.5 @ 96 dpi) would say 1.0; the saved
  // value 0.8 wins, and font_size follows the saved zoom at the probe DPI.
  const t = resolveDisplayTarget({ ...LAP, store, refZoom: 1.5, refDpi: 96 });
  assert.equal(t.match, "user");
  assert.equal(t.how, "exact");
  assert.equal(t.zoom, 0.8);
  assert.equal(t.fontSize, 11.6667);
  assert.equal(t.displayKey, displayKey(LAP));
});

test("per-display isolation: a value saved for one display never answers for another", () => {
  const store = sampleStore();
  // Third display: same DPI as the laptop but different resolution, no GUID
  // hit — nothing is saved for it, so it must fall to the formula, not 0.8.
  const t = resolveDisplayTarget({
    store,
    guid: "cccccccc-0000-4000-8000-000000000003",
    dpi: 144,
    w: 3840,
    h: 2160,
    refZoom: 1.5,
    refDpi: 96,
  });
  assert.equal(t.match, "formula");
  assert.equal(t.zoom, 1.0);
  // ...and the external display keeps its own saved 1.2, not the laptop's 0.8.
  const e = resolveDisplayTarget({ ...EXT, store, refZoom: 1.5, refDpi: 96 });
  assert.equal(e.zoom, 1.2);
  assert.equal(e.matchedEntry.source, "pin");
});

test("unknown display with no user value: auto-detect formula applies", () => {
  const res = resolveDisplayTarget({
    store: blankStore(),
    guid: "unseen-monitor-4k-guid",
    dpi: 192,
    w: 3840,
    h: 2160,
    refZoom: 1.0,
    refDpi: 96,
  });
  assert.equal(res.match, "formula");
  // refZoom 1.0 * refDpi 96 / 192 = 0.5
  assert.equal(res.zoom, 0.5);
  // font_size = 14 * 96 / (0.5 * 192) = 14.0: the cell stays 14 device px
  assert.equal(res.fontSize, 14.0);
  assert.equal(res.displayKey, null);
});

test("neutral default: no saved value and no reference gives 1.0, not a size table", () => {
  const res = resolveDisplayTarget({
    store: blankStore(),
    guid: "brand-new-display",
    dpi: 168,
    w: 2560,
    h: 1440,
    refZoom: 0,
    refDpi: 0,
  });
  assert.equal(res.match, "default");
  assert.equal(res.zoom, DEFAULT_ZOOM);
  assert.equal(res.fontSize, computeFontSize(1.0, 168));
});

test("fuzzy match by resolution after a reissued GUID keeps the display's value", () => {
  const store = sampleStore();
  // Same physical display (dpi + resolution), brand-new hardware GUID.
  const t = resolveDisplayTarget({
    store,
    guid: "zzzz-new-guid-after-replug",
    dpi: LAP.dpi,
    w: LAP.w,
    h: LAP.h,
    refZoom: 1.5,
    refDpi: 96,
  });
  assert.equal(t.match, "user");
  assert.equal(t.how, "resolution");
  assert.equal(t.zoom, 0.8);
  assert.equal(t.displayKey, displayKey(LAP));
});

test("fuzzy match by GUID after a resolution change at the same DPI", () => {
  const store = sampleStore();
  // Same GUID, same DPI, the monitor's mode changed: the saved value follows.
  const t = resolveDisplayTarget({
    store,
    guid: LAP.guid,
    dpi: LAP.dpi,
    w: 2560,
    h: 1440,
    refZoom: 1.5,
    refDpi: 96,
  });
  assert.equal(t.match, "user");
  assert.equal(t.how, "guid");
  assert.equal(t.zoom, 0.8);
});

test("stale window.json GUID never applies: saved DPI disagrees with probe", () => {
  const store = sampleStore();
  // window.json still names the external display (1.2 saved at 96 dpi) while
  // the probe measures the laptop at 144 dpi: the laptop's own value answers
  // by resolution; the external value must not leak.
  const t = resolveDisplayTarget({
    store,
    guid: EXT.guid,
    dpi: 144,
    w: LAP.w,
    h: LAP.h,
    refZoom: 1.5,
    refDpi: 96,
  });
  assert.equal(t.match, "user");
  assert.equal(t.how, "resolution");
  assert.equal(t.zoom, 0.8);
  assert.equal(t.displayKey, displayKey(LAP));

  // With no laptop entry either, the stale GUID yields the formula, never 1.2.
  const bare = upsertDisplay(blankStore(), displayKey(EXT), { zoom: 1.2, source: "pin", ...EXT, now: 5 });
  const u = resolveDisplayTarget({
    store: bare,
    guid: EXT.guid,
    dpi: 144,
    w: 1000,
    h: 600,
    refZoom: 1.5,
    refDpi: 96,
  });
  assert.equal(u.match, "formula");
  assert.equal(u.zoom, 1.0);
});

test("pin then edit: the newer user value replaces the pinned one on the same display", () => {
  let store = sampleStore(); // EXT pinned at 1.2
  store = upsertDisplay(store, displayKey(EXT), { zoom: 1.4, source: "user", ...EXT, now: 30 });
  const t = resolveDisplayTarget({ ...EXT, store, refZoom: 1.5, refDpi: 96 });
  assert.equal(t.zoom, 1.4);
  assert.equal(t.matchedEntry.source, "user");
  // removeDisplay drops only its own display
  const trimmed = removeDisplay(store, displayKey(EXT));
  assert.equal(trimmed.displays[displayKey(LAP)].zoom, 0.8);
  assert.equal(trimmed.displays[displayKey(EXT)], undefined);
});

test("migrateLegacyDisplays: old size table becomes versioned user-owned values", () => {
  const legacy = {
    "92ad53a4-b389-52ef-afab-a27406d2e276": { zoom: 1.0, dpi: 96, w: 1920, h: 1200, note: "company 25 inch" },
    "78692035-3a04-52f3-a2bf-1133155ae828": { zoom: 0.8, dpi: 144, w: 1280, h: 720, note: "laptop 15.6 inch" },
    "27-inch": { zoom: 1.0, dpi: 96, w: 1920, h: 1080, note: "27 inch" },
    junk: { note: "no zoom" },
  };
  const store = migrateLegacyDisplays(legacy);
  assert.equal(store.version, STORE_VERSION);
  const office = store.displays["92ad53a4-b389-52ef-afab-a27406d2e276@1920x1200@96"];
  assert.equal(office.zoom, 1.0);
  assert.equal(office.guid, "92ad53a4-b389-52ef-afab-a27406d2e276");
  assert.equal(office.source, "user");
  const label = store.displays["27-inch@1920x1080@96"];
  assert.equal(label.zoom, 1.0);
  assert.equal(label.guid, undefined); // labels are not GUIDs: resolution match only
  assert.equal(store.displays.junk, undefined);
  // A migrated GUID entry answers an exact probe.
  const hit = findDisplayEntry(store, {
    guid: "78692035-3a04-52f3-a2bf-1133155ae828",
    dpi: 144,
    w: 1280,
    h: 720,
  });
  assert.equal(hit.how, "exact");
  assert.equal(hit.entry.zoom, 0.8);
  assert.equal(hit.entry.source, "user");
});

test("classifyZoomChange: user edits, self writes, and startup carry-over", () => {
  // No usable number.
  assert.equal(classifyZoomChange(null, {}), "unknown");
  assert.equal(classifyZoomChange(NaN, { lastKnownZoom: 1 }), "unknown");

  // Fresh process, nothing ever applied: the first observation is neutral.
  assert.equal(classifyZoomChange(1.2, { lastKnownZoom: null, lastAppliedZoom: null }), "init");
  // Fresh process, the file still holds the mod's own last write: carry-over.
  assert.equal(classifyZoomChange(0.8, { lastKnownZoom: null, lastAppliedZoom: 0.8 }), "init");
  // Fresh process, the file differs: an edit made while the app was closed —
  // or a cross-session move leaving a value behind; callers deduplicate.
  assert.equal(classifyZoomChange(1.4, { lastKnownZoom: null, lastAppliedZoom: 0.8 }), "startup-edit");

  // Mid-session, the file has not moved.
  assert.equal(classifyZoomChange(1.0, { lastKnownZoom: 1.0, lastAppliedZoom: 1.0 }), "same");
  // Mid-session, the file moved to exactly what the mod last wrote: the
  // observation of our own CAS write landing, never an edit.
  assert.equal(classifyZoomChange(0.9, { lastKnownZoom: 1.0, lastAppliedZoom: 0.9 }), "self-write");
  // Mid-session, the file moved to something the mod did not write: the user.
  assert.equal(classifyZoomChange(1.35, { lastKnownZoom: 1.0, lastAppliedZoom: 0.9 }), "user-edit");
  // Mid-session with no recorded write yet: any move is the user's.
  assert.equal(classifyZoomChange(1.1, { lastKnownZoom: 1.0, lastAppliedZoom: null }), "user-edit");
});

test("dual-value splice: real-shaped settings.json with LF and integer 1 values", () => {
  const out = withDisplaySettings(REAL_LF, { zoom: 1.0, font_size: 14.0 });
  const parsed = JSON.parse(out);

  assert.equal(parsed.zoom, 1.0);
  assert.equal(parsed.font_size, 14.0);
  assert.equal(parsed.terminal_line_height, 1);
  assert.equal(parsed.terminal_cell_width, 1);
  assert.equal(parsed.terminal_scroll_speed, 1);
  assert.equal(parsed.minimum_contrast, 1);

  // LF preserved, no CRLF introduced
  assert.equal((out.match(/\r/g) || []).length, 0);

  // Exact preservation of integer 1 spellings
  assert.ok(out.includes('"terminal_line_height": 1,'));
  assert.ok(out.includes('"terminal_cell_width": 1,'));
  assert.ok(out.includes('"terminal_scroll_speed": 1,'));
  assert.ok(out.includes('"minimum_contrast": 1,'));

  // Only zoom and font_size values changed
  assert.ok(out.includes('"zoom": 1.0,'));
  assert.ok(out.includes('"font_size": 14.0,'));
});

test("writeDisplaySettingsCas: atomic dual-key write on REAL_LF", async () => {
  const io = fakeIo(REAL_LF);
  const out = await writeDisplaySettingsCas(io, "settings.json", { zoom: 1.0, fontSize: 14.0 });
  assert.deepEqual(out, { status: "written" });
  assert.equal(io.writes.length, 1);

  const parsed = JSON.parse(io.text);
  assert.equal(parsed.zoom, 1.0);
  assert.equal(parsed.font_size, 14.0);
  assert.equal(parsed.terminal_line_height, 1);

  // Second call with same target is a byte-identical no-op
  const second = await writeDisplaySettingsCas(io, "settings.json", { zoom: 1.0, fontSize: 14.0 });
  assert.deepEqual(second, { status: "already" });
  assert.equal(io.writes.length, 1);
});

test("no-double-probe-after-write: debounce protects against self-induced resize without swallowing real moves", () => {
  const writeAt = 10000;

  // 100 ms after write: resize event from zoom change is debounced
  assert.equal(shouldDebounceResize(writeAt, writeAt + 100, 500), true);

  // 350 ms after write: layout settle event from write is debounced
  assert.equal(shouldDebounceResize(writeAt, writeAt + 350, 500), true);

  // 499 ms after write: still debounced
  assert.equal(shouldDebounceResize(writeAt, writeAt + 499, 500), true);

  // 600 ms after write: user drag/resize is allowed through
  assert.equal(shouldDebounceResize(writeAt, writeAt + 600, 500), false);

  // Unrelated check when no write has occurred (lastWriteAt = 0)
  assert.equal(shouldDebounceResize(0, 15000, 500), false);
});

test("logical-size trigger: detects cross-display logical size changes and ignores unchanged sizes", () => {
  // Missing either size returns false (e.g. initial render)
  assert.equal(shouldTriggerOnSizeChange(null, { width: 1000, height: 600 }), false);
  assert.equal(shouldTriggerOnSizeChange({ width: 1000, height: 600 }, null), false);
  assert.equal(shouldTriggerOnSizeChange(undefined, undefined), false);

  // Unchanged logical size returns false
  assert.equal(
    shouldTriggerOnSizeChange({ width: 1856, height: 1080 }, { width: 1856, height: 1080 }),
    false
  );

  // Cross-display move from 27" (96 dpi, scale 1.0) to laptop (144 dpi, scale 1.5)
  // Immediate logical px change from 1856x1080 to 1237.33x720
  assert.equal(
    shouldTriggerOnSizeChange({ width: 1856, height: 1080 }, { width: 1237.33, height: 720 }),
    true
  );

  // Move back from laptop to 27"
  assert.equal(
    shouldTriggerOnSizeChange({ width: 1237.33, height: 720 }, { width: 1856, height: 1080 }),
    true
  );
});

test("compiled-probe-preferred-over-ps1: probeDpi selects compiled executable when available", async () => {
  const executed = [];
  const mockExec = async (cmd, args, opts) => {
    executed.push({ cmd, args, opts });
    if (cmd === "powershell.exe" && args.includes("-Command")) {
      // Test-Path check succeeds
      return { code: 0, stdout: "" };
    }
    if (cmd.endsWith("dpi.exe")) {
      return {
        code: 0,
        stdout: '{"dpi":96,"x":0,"y":0,"w":1920,"h":1080,"win_w":1856,"win_h":1080}\n',
      };
    }
    return { code: 1, stdout: "" };
  };

  const res = await probeDpi({
    appHomeDir: "C:/Users/a5134005/.config/herdr-app",
    execFn: mockExec,
    state: { checked: false, method: null },
  });

  assert.equal(res.method, "compiled");
  assert.equal(res.dpi, 96);
  assert.equal(res.w, 1920);
  assert.equal(res.h, 1080);
  assert.equal(res.win_w, 1856);
  assert.equal(res.win_h, 1080);
  assert.equal(res.error, null);
});

test("csc-missing fallback: probeDpi falls back to powershell.exe when csc is missing", async () => {
  const executed = [];
  const mockExec = async (cmd, args, opts) => {
    executed.push({ cmd, args, opts });
    if (cmd === "powershell.exe" && args.includes("-Command")) {
      // Exe check fails (does not exist)
      return { code: 1, stdout: "" };
    }
    if (cmd.includes("csc.exe")) {
      // csc.exe not found or fails to compile
      throw new Error("csc.exe not found");
    }
    if (cmd === "powershell.exe" && args.includes("-File")) {
      // Fallback powershell probe
      return {
        code: 0,
        stdout: '{"dpi":144,"x":-1920,"y":0,"w":1280,"h":720,"win_w":1280,"win_h":700}\n',
      };
    }
    return { code: 1, stdout: "" };
  };

  const res = await probeDpi({
    appHomeDir: "C:/Users/a5134005/.config/herdr-app",
    execFn: mockExec,
    state: { checked: false, method: null },
  });

  assert.equal(res.method, "powershell");
  assert.equal(res.dpi, 144);
  assert.equal(res.w, 1280);
  assert.equal(res.h, 720);
  assert.equal(res.win_w, 1280);
  assert.equal(res.win_h, 700);
});

test("startup-exe-first: probeDpi runs dpi.exe directly and never spawns powershell.exe for the freshness check", async () => {
  const executed = [];
  const mockExec = async (cmd, args) => {
    executed.push(cmd);
    if (cmd.endsWith("dpi.exe")) {
      return {
        code: 0,
        stdout: '{"dpi":120,"x":0,"y":0,"w":2560,"h":1440,"win_w":1856,"win_h":1080}\n',
      };
    }
    return { code: 1, stdout: "" };
  };

  const res = await probeDpi({
    appHomeDir: "C:/Users/a5134005/.config/herdr-app",
    execFn: mockExec,
    state: { checked: false, method: null },
  });

  assert.equal(res.method, "compiled");
  assert.equal(res.dpi, 120);
  // Exactly one process: the compiled probe. The 0.4 s powershell.exe timestamp
  // check must not sit between startup and the first DPI value.
  assert.equal(executed.length, 1);
  assert.ok(executed[0].endsWith("dpi.exe"));
});

test("powershell-sticky: probeDpi goes straight to dpi.ps1 once the runner fell back", async () => {
  const executed = [];
  const mockExec = async (cmd, args) => {
    executed.push(cmd);
    if (cmd === "powershell.exe" && args.includes("-File")) {
      return {
        code: 0,
        stdout: '{"dpi":144,"x":-1920,"y":0,"w":1280,"h":720,"win_w":1280,"win_h":700}\n',
      };
    }
    throw new Error("dpi.exe must not be attempted after fallback");
  };

  const res = await probeDpi({
    appHomeDir: "C:/Users/a5134005/.config/herdr-app",
    execFn: mockExec,
    state: { checked: true, method: "powershell" },
  });

  assert.equal(res.method, "powershell");
  assert.equal(res.dpi, 144);
  assert.equal(executed.length, 1);
  assert.equal(executed[0], "powershell.exe");
});

test("guid-stale probe without a monitor size falls to the formula, not the stale entry", () => {
  let store = blankStore();
  store = upsertDisplay(store, displayKey(EXT), { zoom: 1.2, source: "pin", ...EXT, now: 7 });

  // window.json is stuck on the external GUID (saved at 96 dpi) while the
  // probe measures 144 dpi, and the monitor size is unavailable (w/h 0): the
  // stale entry must be bypassed and the auto-detect formula used.
  const target = resolveDisplayTarget({
    store,
    guid: EXT.guid,
    dpi: 144,
    w: 0,
    h: 0,
    refZoom: 1.2,
    refDpi: 96,
  });
  assert.equal(target.match, "formula");
  assert.equal(target.zoom, 0.8);
  assert.equal(target.fontSize, 11.6667);
  assert.equal(target.displayKey, null);
});

test("do-not-swallow-after-write: debounce protects against self-induced resize without swallowing real moves", () => {
  const writeAt = 50000;
  const debounceMs = 350; // WRITE_DEBOUNCE_MS

  // 210 ms after write (settings.json hot-reload): debounced
  assert.equal(shouldDebounceResize(writeAt, writeAt + 210, debounceMs), true);

  // 360 ms after write (settle complete): not debounced
  assert.equal(shouldDebounceResize(writeAt, writeAt + 360, debounceMs), false);

  // 400 ms after write: not debounced
  assert.equal(shouldDebounceResize(writeAt, writeAt + 400, debounceMs), false);
});

// --- font_size user ownership (2.1.0) ---

test("cross-display move keeps the per-display font, not the other display's invariant", () => {
  let store = blankStore();
  store = upsertDisplay(store, displayKey(LAP), { zoom: 0.8, fontSize: 12.0, source: "user", ...LAP, now: 10 });
  store = upsertDisplay(store, displayKey(EXT), { zoom: 1.2, fontSize: 16.5, source: "user", ...EXT, now: 20 });
  // Settling on the laptop: its own saved 12.0 answers even though the file
  // still holds the external display's 16.5 and the invariant would say
  // 11.6667 at 0.8 zoom / 144 dpi.
  const lap = resolveDisplayTarget({
    ...LAP, store, refZoom: 1.5, refDpi: 96, currentFont: 16.5, lastAppliedFont: 13.3333,
  });
  assert.equal(lap.zoom, 0.8);
  assert.equal(lap.fontSize, 12.0);
  assert.equal(lap.fontSource, "user");
  // Settling on the external monitor keeps its own 16.5, not the laptop's
  // font and not the laptop-derived invariant 11.6667.
  const ext = resolveDisplayTarget({
    ...EXT, store, refZoom: 1.5, refDpi: 96, currentFont: 12.0, lastAppliedFont: 11.6667,
  });
  assert.equal(ext.zoom, 1.2);
  assert.equal(ext.fontSize, 16.5);
  assert.equal(ext.fontSource, "user");
});

test("user font edit is captured: verdict plus zoom-preserving store merge", () => {
  // Mid-session, the file's font moved to a number the mod did not write.
  assert.equal(
    classifyZoomChange(13.5, { lastKnownZoom: 12.7273, lastAppliedZoom: 12.7273 }),
    "user-edit",
  );
  let store = blankStore();
  store = upsertDisplay(store, displayKey(LAP), { zoom: 0.8, fontSize: 12.7273, source: "user", ...LAP, now: 10 });
  // Capturing the font edit must not rewrite the saved zoom or source.
  store = upsertDisplay(store, displayKey(LAP), { fontSize: 13.5, ...LAP, now: 30 });
  const e = store.displays[displayKey(LAP)];
  assert.equal(e.fontSize, 13.5);
  assert.equal(e.zoom, 0.8);
  assert.equal(e.source, "user");
  // And a later zoom capture must not drop the saved font.
  store = upsertDisplay(store, displayKey(LAP), { zoom: 0.9, source: "user", ...LAP, now: 40 });
  assert.equal(store.displays[displayKey(LAP)].fontSize, 13.5);
  assert.equal(store.displays[displayKey(LAP)].zoom, 0.9);
});

test("the mod's own font write is never captured as a user value", () => {
  // Observation right after the mod's derived write landed mid-session.
  assert.equal(
    classifyZoomChange(11.6667, { lastKnownZoom: 12.7273, lastAppliedZoom: 11.6667 }),
    "self-write",
  );
  // Unchanged since the last observation.
  assert.equal(
    classifyZoomChange(11.6667, { lastKnownZoom: 11.6667, lastAppliedZoom: 11.6667 }),
    "same",
  );
  // Fresh process, the file still holds the persisted mod write: carry-over.
  assert.equal(
    classifyZoomChange(11.6667, { lastKnownZoom: null, lastAppliedZoom: 11.6667 }),
    "init",
  );
  // Resolution side: a mod-owned font re-derives under the invariant for the
  // new zoom/DPI — it is not mistaken for a saved user value.
  const t = resolveDisplayTarget({
    ...EXT, store: blankStore(), refZoom: 1.2, refDpi: 96, currentFont: 13.3333, lastAppliedFont: 13.3333,
  });
  assert.equal(t.fontSource, "derived");
  assert.equal(t.fontSize, computeFontSize(1.2, 96)); // 11.6667
});

test("unowned font preservation: user number survives the move, wild cells fall to the invariant", () => {
  // A font the mod never wrote (user-chosen or pristine config) is kept
  // across a display change while the terminal cell still renders:
  // zoom 1.2 at 96 dpi with font 16.0 gives a 19.2 px cell, inside [7, 28].
  const keep = resolveDisplayTarget({
    ...EXT, store: blankStore(), refZoom: 1.2, refDpi: 96, currentFont: 16.0, lastAppliedFont: 11.6667,
  });
  assert.equal(keep.fontSize, 16.0);
  assert.equal(keep.fontSource, "preserved");
  // A font whose cell exceeds the 28 px ceiling genuinely needs the
  // invariant for correct rendering, so it is rewritten.
  const wild = resolveDisplayTarget({
    ...EXT, store: blankStore(), refZoom: 1.2, refDpi: 96, currentFont: 50.0, lastAppliedFont: 11.6667,
  });
  assert.equal(wild.fontSource, "derived");
  assert.equal(wild.fontSize, computeFontSize(1.2, 96));
  // A foreign display's derived value left in the file is not mod-owned on
  // this display: unknown provenance, cell renders — preserved, not re-rolled.
  const foreign = resolveDisplayTarget({
    ...EXT, store: blankStore(), refZoom: 1.2, refDpi: 96, currentFont: 11.6667, lastAppliedFont: null,
  });
  assert.equal(foreign.fontSource, "preserved");
});

test("old store without fontSize migrates: parses, round-trips, and gains the field later", () => {
  // A dpi-zoom.json exactly as 2.0.0 wrote it: no fontSize anywhere.
  const oldText = JSON.stringify(
    {
      version: 1,
      displays: {
        [displayKey(LAP)]: {
          zoom: 0.8, updatedAt: 1764470000000, source: "user",
          guid: LAP.guid, dpi: LAP.dpi, w: LAP.w, h: LAP.h,
        },
      },
    },
    null,
    2,
  ) + "\n";
  const store = parseStoreText(oldText);
  assert.ok(store, "the old file parses");
  const e = store.displays[displayKey(LAP)];
  assert.equal(e.zoom, 0.8);
  assert.equal(e.fontSize, undefined);
  // A font capture later adds the field; serialize round-trips it.
  const updated = upsertDisplay(store, displayKey(LAP), { fontSize: 13.5, ...LAP, now: e.updatedAt + 1 });
  assert.equal(updated.displays[displayKey(LAP)].zoom, 0.8);
  assert.equal(updated.displays[displayKey(LAP)].fontSize, 13.5);
  assert.equal(parseStoreText(serializeStore(updated)).displays[displayKey(LAP)].fontSize, 13.5);
  // First settle on the upgraded store with a mod-owned font in the file:
  // re-derivation equals the file value, so nothing moves.
  const keep = resolveDisplayTarget({
    ...LAP, store, refZoom: 1.5, refDpi: 96, currentFont: 11.6667, lastAppliedFont: 11.6667,
  });
  assert.equal(keep.fontSize, 11.6667);
  assert.equal(keep.fontSource, "derived");
});

test("no-change settle leaves settings.json byte-identical", async () => {
  // The engineer's own font on a display with a saved entry: every tier of
  // the resolution says "keep", and the CAS writer refuses to touch a file
  // that already holds the targets.
  const store = upsertDisplay(blankStore(), displayKey(EXT), {
    zoom: 1.2, fontSize: 13.3333, source: "user", ...EXT, now: 5,
  });
  const t = resolveDisplayTarget({
    ...EXT, store, refZoom: 1.2, refDpi: 96, currentFont: 13.3333, lastAppliedFont: 13.3333,
  });
  assert.equal(t.zoom, 1.2);
  assert.equal(t.fontSize, 13.3333);
  assert.equal(t.fontSource, "user");
  const io = fakeIo(REAL_LF);
  const out = await writeDisplaySettingsCas(io, "settings.json", { zoom: t.zoom, fontSize: t.fontSize });
  assert.deepEqual(out, { status: "already" });
  assert.equal(io.writes.length, 0);
  assert.equal(io.text, REAL_LF, "byte-identical");
});

test("store entry bounds: fontSize clamps at the font limits, junk drops the field", () => {
  const s = normalizeStore({
    displays: {
      big: { zoom: 1, fontSize: 500 },
      small: { zoom: 1, fontSize: 0.5 },
      str: { zoom: 1, fontSize: "13" },
      neg: { zoom: 1, fontSize: -4 },
    },
  });
  assert.equal(s.displays.big.fontSize, 72);
  assert.equal(s.displays.small.fontSize, 4);
  assert.equal(s.displays.str.fontSize, undefined);
  assert.equal(s.displays.neg.fontSize, undefined);
  // A font-only upsert on an unknown display cannot form a valid entry:
  // dropped, never written as a zoom-less record.
  const orphan = upsertDisplay(blankStore(), displayKey(LAP), { fontSize: 13.5, ...LAP, now: 1 });
  assert.equal(orphan.displays[displayKey(LAP)], undefined);
});

test("zoom-only write leaves the user's font_size spelling byte-identical", async () => {
  // Regression guard for the cross-display zoom change next to a preserved
  // user font: passing a null font target must leave the key exactly as the
  // user wrote it — no `12.72731` -> `12.7273` rounding, no `13` -> `13.0`.
  const io = fakeIo('{\n  "zoom": 1.1,\n  "font_size": 12.72731\n}\n');
  const out = await writeDisplaySettingsCas(io, "settings.json", { zoom: 0.8, fontSize: null });
  assert.deepEqual(out, { status: "written" });
  assert.equal(io.text, '{\n  "zoom": 0.8,\n  "font_size": 12.72731\n}\n');
  const io2 = fakeIo('{\r\n  "zoom": 1.1,\r\n  "font_size": 13\r\n}\r\n');
  const out2 = await writeDisplaySettingsCas(io2, "settings.json", { zoom: 1.2, fontSize: null });
  assert.deepEqual(out2, { status: "written" });
  assert.equal(io2.text, '{\r\n  "zoom": 1.2,\r\n  "font_size": 13\r\n}\r\n', "integer spelling survives");
});
