// IR devices: imports Global Caché IR code files (.csv from the iR Database / Control Tower) and offers each
// device to the remote as a media player of this integration. Codes go out through any IR emitter the remote
// knows (its own IR, a dock port, or an emitter another integration adds, like Global Caché or Broadlink):
// PUT /ir/emitters/{id}/send { code, format: "PRONTO", port_id }.
//
// IR is one-way, so the integration keeps a best guess of what the device is doing (power, input, volume,
// mute, sound mode…), updated by every command sent through it. Triggers, Smart Controls and Smart Layouts
// read it like any other device's values; you can correct it when someone used the original remote.
//
// Config (ir_devices.json): { devices: [{ id, name, kind, file, emitter: { id, port }, added, opts, vals,
// cmds: [{ key, name, sc, code, g, m, on }] }] } — key: the name in the file; name: yours; sc: the simple
// command the remote shows (A-Z 0-9 and a few signs, ≤ 20); code: Pronto hex; g: group; m: what it sets.
import { readJson, writeText, saveLater } from "./safefile.js";

export const IR_PREFIX = "ir_";
export const IR_LIMITS = { devices: 20, cmds: 600, name: 40, file: 3 * 1024 * 1024 };

// ---------------------------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------------------------
/** CSV rows (quotes, doubled quotes, commas and line breaks inside quotes). */
export function csvRows(text) {
  const rows = []; let row = [], f = "", q = false;
  const s = String(text || "").replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"') { if (s[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; continue; }
    if (c === '"') q = true;
    else if (c === ",") { row.push(f); f = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && s[i + 1] === "\n") i++; row.push(f); rows.push(row); row = []; f = ""; }
    else f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows.map((r) => r.map((x) => x.trim())).filter((r) => r.some(Boolean));
}
const isSendir = (s) => /^sendir\s*,/i.test(s);
const isPronto = (s) => /^0000(\s+[0-9a-f]{4}){3,}\s*$/i.test(s);
/** "sendir,1:1,1,38000,1,69,343,172,…" → Pronto hex (raw, exact: Global Caché counts carrier cycles too). */
export function sendirToPronto(s) {
  const p = String(s).split(",").map((x) => x.trim());
  if (!isSendir(s) || p.length < 8) throw new Error("not a sendir code");
  const freq = Number(p[3]), offset = Number(p[5]) || 1, v = p.slice(6).map(Number);
  if (!(freq > 10000 && freq < 500000) || v.some((x) => !Number.isFinite(x) || x < 0)) throw new Error("bad sendir code");
  if (v.length % 2) v.push(v[v.length - 1] || 1);
  // (offset 1: the whole code repeats while held; as Pronto it's the first burst, like the iR Database writes it)
  const once = offset <= 1 ? v.length / 2 : Math.min(v.length / 2, Math.floor((offset - 1) / 2)), rep = v.length / 2 - once;
  const hex = (n) => Math.min(0xffff, Math.round(n)).toString(16).toUpperCase().padStart(4, "0");
  return ["0000", hex(4145146 / freq), hex(once), hex(rep), ...v.map(hex)].join(" ");
}
/** The carrier of a Pronto code in Hz. */
export const prontoFreq = (code) => { const w = parseInt(String(code).split(/[\s,]+/)[1], 16); return w ? Math.round(4145146 / w) : 0; };

/** "Marantz_SR5011_Filtered.csv" → "Marantz SR5011". */
export function nameFromFile(file) {
  const base = String(file || "").replace(/^.*[\\/]/, "").replace(/\.[a-z0-9]+$/i, "").replace(/^[0-9a-f]{8}-/i, "");
  return base.replace(/[_]+/g, " ").replace(/\b(filtered|codes?|ir|global ?cach[eé]|export)\b/gi, "").replace(/\s+/g, " ").trim().slice(0, IR_LIMITS.name) || "IR device";
}
const tc = (s) => String(s).toLowerCase().replace(/\b(hdmi|usb|bd|dvd|cd|tv|dtv|pc|av|aux|sat|fm|am|ipod|cec|dts|eq|osd|hd|uhd|4k|dc|ip)\b/g, (m) => m.toUpperCase()).replace(/(^|[\s/(-])([a-z])/g, (m, a, b) => a + b.toUpperCase());

/** What a command tells us about the device, guessed from its name: { v, to } | { v, flip } | { v, step } | null. */
export function meaning(n, kind) {
  const N = String(n).toUpperCase().trim();
  let m;
  if (/^POWER ON$/.test(N)) return { v: "power", to: "On" };
  if (/^POWER OFF( SYSTEM)?$/.test(N)) return { v: "power", to: "Off" };
  if (/^POWER( TOGGLE)?$/.test(N)) return { v: "power", flip: true };
  if (/^MUTE ON$/.test(N)) return { v: "mute", to: "On" };
  if (/^MUTE OFF$/.test(N)) return { v: "mute", to: "Off" };
  if (/^MUTE( TOGGLE)?$/.test(N)) return { v: "mute", flip: true };
  if (/^VOLUME UP$/.test(N)) return { v: "volume", step: 1 };
  if (/^VOLUME DOWN$/.test(N)) return { v: "volume", step: -1 };
  if ((m = /^DIRECT VOLUME (-?\d+(?:\.\d+)?) ?DB$/.exec(N))) return { v: "volume", to: `${Number(m[1])} dB` };
  if (/^DIRECT VOLUME -INF$/.test(N)) return { v: "volume", to: "-99 dB" };
  if ((m = /^INPUT (.+)$/.exec(N)) && !/^(MODE|SCROLL|MULTI CHAN|SELECT)|TOGGLE|ALTERNATE|SCROLL/.test(m[1])) return { v: "input", to: tc(m[1]) };
  if (kind === "receiver" && (m = /^MODE (.+)$/.exec(N)) && !/SCROLL|ALL ZONE|TOGGLE/.test(m[1])) return { v: "sound", to: tc(m[1]) };
  if ((m = /^PICTURE MODE (.+)$/.exec(N))) return { v: "picture", to: tc(m[1]) };
  if ((m = /^ECO MODE (ON|OFF|AUTO)$/.exec(N))) return { v: "eco", to: tc(m[1]) };
  if ((m = /^SLEEP (\d+|OFF)$/.exec(N))) return { v: "sleep", to: m[1] === "OFF" ? "Off" : `${m[1]} min` };
  return null;
}
export const VALUES = {
  power: "Power", input: "Input", volume: "Volume", mute: "Mute", sound: "Sound mode", picture: "Picture mode", eco: "Eco mode", sleep: "Sleep timer"
};
/**
 * Values with a range, raised and lowered one press at a time (volume without direct codes, bass, treble,
 * a speaker level…): { id: { name, min, max, step } }. A count stops at the bottom and the top of its range,
 * so lowering until the device shows its lowest puts it back in step; from unknown, a lower starts at the bottom.
 */
export const RANGE_DEFAULTS = [
  [/^BASS|^TREBLE/, { min: -6, max: 6, step: 1 }],
  [/^(LEVEL|CHANNEL LEVEL)\b/, { min: -12, max: 12, step: 0.5 }],
  [/^(BRIGHTNESS|CONTRAST|BACKLIGHT|SHARPNESS|COLOR|COLOUR)/, { min: 0, max: 50, step: 1 }]
];
const NOT_A_RANGE = /^(CURSOR|CHANNEL|PAGE|PRESET|TUNE|SKIP|TRACK|IPOD|USB|TUNER|MENU|ZOOM|SCROLL|INPUT)\b|PRESET|PAGE|CURSOR/;
export const rangeId = (name) => String(name).toLowerCase().replace(/\([^)]*\)/g, "").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 30) || "level";
/** The range of a counted value (volume falls back to its old options: 0 to volMax, volStep a press). */
export function rangeOf(d, v) {
  const r = d.ranges?.[v];
  if (r) return r;
  if (v === "volume") return { name: "Volume", min: 0, max: d.opts?.volMax || 100, step: d.opts?.volStep || 1 };
  return null;
}
const clampTo = (r, x) => Math.max(r.min, Math.min(r.max, Math.round(x * 100) / 100));
export const GROUPS = ["Power", "Inputs", "Volume", "Sound modes", "Picture modes", "Navigation", "Playback", "Digits", "Colors", "Other", "Rarely used"];
export function group(n, kind, m = meaning(n, kind)) {
  const N = String(n).toUpperCase();
  if (m?.v === "power" || /^POWER/.test(N)) return "Power";
  if (m?.v === "input" || /^INPUT /.test(N)) return "Inputs";
  if ((m && (m.v === "volume" || m.v === "mute")) || /^(VOLUME|MUTE)/.test(N)) return "Volume";
  if (m?.v === "sound" || (kind === "receiver" && /^MODE /.test(N))) return "Sound modes";
  if (m?.v === "picture") return "Picture modes";
  if (/^(IPOD USB|TUNER|INTERNET RADIO|LEVEL |AUDYSSEY|ZONE|I P CONV|IPOD)/.test(N)) return "Rarely used";
  if (/^(CURSOR|MENU|BACK|RETURN|EXIT|ENTER|HOME|OPTION|INFO|GUIDE|ONE GUIDE|TOOLS|VIEW|OSD|SMART HUB|SEARCH|SETTINGS|SETUP)/.test(N)) return "Navigation";
  if (/^DIGIT/.test(N)) return "Digits";
  if (/^FUNCTION (RED|GREEN|YELLOW|BLUE)$/.test(N)) return "Colors";
  if (/^(PLAY|PAUSE|STOP|NEXT|PREVIOUS|FORWARD|REVERSE|REWIND|FAST FORWARD|RECORD|MEDIA PLAY|SKIP)/.test(N)) return "Playback";
  return "Other";
}
/** The kind of device the file looks like. */
export function guessKind(names, file = "") {
  const has = (re) => names.some((n) => re.test(n));
  if (/avr|receiver|marantz|denon|onkyo|yamaha|pioneer|sound ?bar|\bsr\d|\bnr\d/i.test(file) || has(/^(DIRECT VOLUME|MODE DOLBY|MODE STEREO|AUDYSSEY)/)) return "receiver";
  if (/\btv\b|tele|qn\d|oled|bravia|projector/i.test(file) || has(/^(PICTURE MODE|INPUT HDMI 1|INPUT ANTENNA|CHANNEL LIST)/)) return "tv";
  return "player";
}
const ABBR = { TOGGLE: "TGL", ANTENNA: "ANT", AUDYSSEY: "AUDY", DYNAMIC: "DYN", POWER: "PWR", PICTURE: "PIC", STANDARD: "STD", RECOMEND: "RCMD", RECOMMEND: "RCMD", RECOMENDED: "RCMD",
  SURROUND: "SURR", SUROUND: "SURR", CHANNEL: "CH", VOLUME: "VOL", DIRECT: "DIR", OFFSET: "OFS", STEREO: "STEREO", SECOND: "2ND", LEVEL: "LVL", FRONT: "FR", HEIGHT: "HT",
  LEFT: "L", RIGHT: "R", MIDDLE: "MID", SUBWOOFER: "SUB", CENTER: "CTR", CURSOR: "CUR", FUNCTION: "FN", INTERNET: "NET", PRESET: "PRE", RANDOM: "RND", REPEAT: "RPT",
  FORWARD: "FWD", REVERSE: "REV", PREVIOUS: "PREV", ALTERNATE: "ALT", RESOLUTION: "RES", CONTROL: "CTL", MANAGEMENT: "MGMT", BROWSE: "BRWS", CHARACTER: "CHAR", ENABLE: "ON", DISABLE: "OFF", TRIGGER: "TRG", ZONE: "Z", OUTPUT: "OUT", INPUT: "IN" };
/** The name the remote shows for a command (its "simple command"): A-Z 0-9 _ and a few signs, at most 20. */
export function simpleName(name, used = new Set()) {
  let s = String(name).toUpperCase().replace(/&/g, "AND").replace(/[^A-Z0-9/_.:+#*@%()?-]+/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "") || "CMD";
  if (s.length > 20) s = s.split("_").map((w) => ABBR[w] || w).join("_");
  if (s.length > 20) {
    // shorten the longest words first (keep the first letter and the consonants), then cut
    const w = s.split("_");
    for (let guard = 0; w.join("_").length > 20 && guard < 40; guard++) {
      const i = w.reduce((b, x, j) => (x.length > w[b].length ? j : b), 0);
      const short = w[i].length > 4 ? w[i][0] + w[i].slice(1).replace(/[AEIOU]/g, "") : w[i];
      w[i] = short.length < w[i].length ? short : w[i].slice(0, Math.max(1, w[i].length - 1));
    }
    s = w.join("_").slice(0, 20).replace(/_$/, "");
  }
  let out = s, n = 2;
  while (used.has(out)) { const suf = String(n++); out = s.slice(0, 20 - suf.length) + suf; }
  used.add(out);
  return out;
}
/**
 * Reads a Global Caché file: [{ key, code }] with Pronto codes, plus what it found.
 * Columns are found by their contents (sendir, Pronto), so other layouts of the same idea work too.
 */
export function parseFile(text, file = "") {
  if (String(text || "").length > IR_LIMITS.file) throw new Error("The file is too big (3 MB at most).");
  const rows = csvRows(text);
  if (!rows.length) throw new Error("The file is empty.");
  const head = /^(key|function|name|command)$/i.test(rows[0][0]) || rows[0].some((x) => /^code|hexcode/i.test(x));
  const out = [], seen = new Map(), problems = [];
  let sendir = 0, pronto = 0;
  for (const r of head ? rows.slice(1) : rows) {
    const key = r[0];
    if (!key || isSendir(key) || isPronto(key)) continue;
    const sd = r.slice(1).find(isSendir), pr = r.slice(1).find(isPronto);
    if (sd) sendir++;
    if (pr) pronto++;
    let code = pr ? pr.trim().toUpperCase().replace(/\s+/g, " ") : null;
    if (!code && sd) { try { code = sendirToPronto(sd); } catch (e) { problems.push(`${key}: ${e.message}`); } }
    if (!code) { problems.push(`${key}: no code`); continue; }
    let k = key, n = 2;
    while (seen.has(k)) k = `${key} (${n++})`;
    seen.set(k, 1);
    out.push({ key: k, code });
    if (out.length >= IR_LIMITS.cmds) { problems.push(`only the first ${IR_LIMITS.cmds} commands were read`); break; }
  }
  if (!out.length) throw new Error("No IR codes found: a Global Caché file has a name and a sendir or Pronto code on each line.");
  return { cmds: out, stats: { count: out.length, sendir, pronto, freqs: [...new Set(out.map((c) => prontoFreq(c.code)))].filter(Boolean).slice(0, 4) }, problems };
}
/** A new device from a file (not saved yet): names, groups, meanings and which commands are kept. */
export function draftFromFile(text, file = "") {
  const p = parseFile(text, file);
  const kind = guessKind(p.cmds.map((c) => c.key.toUpperCase()), file);
  const used = new Set(), byCode = new Map();
  for (const c of p.cmds) byCode.set(c.code, [...(byCode.get(c.code) || []), c.key]);
  const cmds = p.cmds.map((c) => {
    const m = meaning(c.key, kind), g = group(c.key, kind, m);
    return { key: c.key, name: tc(c.key), sc: simpleName(c.key, used), code: c.code, g, m, on: g !== "Rarely used" && !/ALTERNATE|SECOND PRESS/i.test(c.key), same: byCode.get(c.code).filter((k) => k !== c.key).slice(0, 3) };
  });
  // "<X> UP" and "<X> DOWN" both there (and not a cursor, channel, preset…): a value with a range
  const ranges = {}, upper = new Map(cmds.map((c) => [c.key.toUpperCase(), c]));
  for (const c of cmds) {
    const m = /^(.+) UP$/.exec(c.key.toUpperCase());
    if (!m || c.m || NOT_A_RANGE.test(m[1]) || m[1] === "VOLUME") continue;
    const down = upper.get(`${m[1]} DOWN`); if (!down || down.m) continue;
    let id = rangeId(m[1]); if (VALUES[id] || ranges[id]) id = `${id}_2`;
    ranges[id] = { name: tc(m[1]).slice(0, 30), ...(RANGE_DEFAULTS.find(([re]) => re.test(m[1]))?.[1] || { min: 0, max: 100, step: 1 }) };
    c.m = { v: id, step: 1 }; down.m = { v: id, step: -1 };
  }
  if (cmds.some((c) => c.m?.v === "volume" && c.m.step) && !cmds.some((c) => c.m?.v === "volume" && c.m.to)) ranges.volume = { name: "Volume", min: 0, max: 100, step: 1 };
  return { name: nameFromFile(file), kind, file: String(file || "").replace(/^.*[\\/]/, "").replace(/^[0-9a-f]{8}-/i, "").slice(0, 80), cmds, ranges, stats: { ...p.stats, same: cmds.filter((c) => c.same.length).length }, problems: p.problems };
}

// ---------------------------------------------------------------------------------------------
// The remote's commands for a device: standard media player commands mapped to IR commands
// ---------------------------------------------------------------------------------------------
const STD = [
  ["on", /^POWER ON$/], ["off", /^POWER OFF$/], ["toggle", /^POWER( TOGGLE)?$/],
  ["volume_up", /^VOLUME UP$/], ["volume_down", /^VOLUME DOWN$/], ["mute_toggle", /^MUTE( TOGGLE)?$/], ["mute", /^MUTE ON$/], ["unmute", /^MUTE OFF$/],
  ["cursor_up", /^CURSOR UP$/], ["cursor_down", /^CURSOR DOWN$/], ["cursor_left", /^CURSOR LEFT$/], ["cursor_right", /^CURSOR RIGHT$/], ["cursor_enter", /^(CURSOR ENTER|OK|SELECT)$/],
  ["home", /^(MENU HOME|HOME)$/], ["menu", /^(MENU MAIN|MENU|MENU SETUP)$/], ["back", /^(BACK|RETURN|MENU RETURN)$/], ["context_menu", /^(OPTION|OPTIONS|TOOLS|MORE)$/],
  ["guide", /^(GUIDE|ONE GUIDE|CHANNEL GUIDE)$/], ["info", /^(INFO|INFORMATION|STATUS)$/], ["settings", /^(SETTINGS|SETUP)$/],
  ["play_pause", /^(PLAY PAUSE( TOGGLE)?|PLAY\/PAUSE)$/], ["stop", /^STOP$/], ["next", /^(NEXT|SKIP FORWARD|FORWARD\/NEXT)$/], ["previous", /^(PREVIOUS|SKIP BACK|REVERSE\/PREVIOUS)$/],
  ["fast_forward", /^(FORWARD|FAST FORWARD|FFWD)$/], ["rewind", /^(REVERSE|REWIND|REW)$/], ["record", /^RECORD$/], ["open_close", /^(OPEN\/CLOSE|EJECT)$/],
  ["channel_up", /^CHANNEL UP$/], ["channel_down", /^CHANNEL DOWN$/],
  ["function_red", /^FUNCTION RED$/], ["function_green", /^FUNCTION GREEN$/], ["function_yellow", /^FUNCTION YELLOW$/], ["function_blue", /^FUNCTION BLUE$/],
  ...[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [`digit_${n}`, new RegExp(`^DIGIT ${n}$`)])
];
const FEATURE_OF = {
  on: "on_off", off: "on_off", toggle: "toggle", volume_up: "volume_up_down", volume_down: "volume_up_down", mute_toggle: "mute_toggle", mute: "mute", unmute: "unmute",
  cursor_up: "dpad", cursor_down: "dpad", cursor_left: "dpad", cursor_right: "dpad", cursor_enter: "dpad", home: "home", menu: "menu", back: "menu", context_menu: "context_menu",
  guide: "guide", info: "info", settings: "settings", play_pause: "play_pause", stop: "stop", next: "next", previous: "previous", fast_forward: "fast_forward", rewind: "rewind",
  record: "record", open_close: "open_close", channel_up: "channel_switcher", channel_down: "channel_switcher",
  function_red: "color_buttons", function_green: "color_buttons", function_yellow: "color_buttons", function_blue: "color_buttons"
};
for (let n = 0; n <= 9; n++) FEATURE_OF[`digit_${n}`] = "numpad";

/** { std: { cmd: key }, sources: [name], modes: [name], abs: [{ db, key }] } for the kept commands. */
export function commandMap(d) {
  const kept = d.cmds.filter((c) => c.on), std = {};
  for (const [cmd, re] of STD) { const c = kept.find((x) => re.test(String(x.key).toUpperCase())); if (c) std[cmd] = c.key; }
  if (!std.play_pause) { const p = kept.find((x) => /^PLAY$/i.test(x.key)); if (p) std.play_pause = p.key; }
  if (!std.cursor_enter) { const p = kept.find((x) => /^ENTER$/i.test(x.key)); if (p) std.cursor_enter = p.key; }
  const list = (v) => { const out = []; for (const c of kept) if (c.m?.v === v && c.m.to && !out.includes(c.m.to)) out.push(c.m.to); return out; };
  const abs = kept.filter((c) => c.m?.v === "volume" && c.m.to).map((c) => ({ db: parseFloat(c.m.to), key: c.key })).filter((x) => Number.isFinite(x.db)).sort((a, b) => a.db - b.db);
  return { std, sources: list("input"), modes: list("sound"), abs };
}
export function features(d) {
  const { std, sources, modes, abs } = commandMap(d), f = new Set(["media_title"]);
  for (const k of Object.keys(std)) if (FEATURE_OF[k]) f.add(FEATURE_OF[k]);
  if (std.on || std.off) f.add("on_off");
  if (sources.length) f.add("select_source");
  if (modes.length) f.add("select_sound_mode");
  if (abs.length >= 2 || (std.volume_up && std.volume_down)) f.add("volume"); // (counted: works once the count is known)
  return [...f];
}

// ---------------------------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------------------------
const slug = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 30) || "ir";
const clean = (d) => ({ id: d.id, name: d.name, kind: d.kind, file: d.file || "", emitter: d.emitter || null, added: !!d.added, opts: d.opts, vals: d.vals, ranges: d.ranges || {},
  cmds: d.cmds.map(({ key, name, sc, code, g, m, on }) => ({ key, name, sc, code, g, m: m || null, on: !!on })) });

/** Checks a device sent by the builder; returns the problems. */
export function checkDevice(d) {
  const e = [];
  if (!d || typeof d !== "object") return ["no device"];
  if (typeof d.name !== "string" || !d.name.trim() || d.name.length > IR_LIMITS.name) e.push(`name: 1 to ${IR_LIMITS.name} characters`);
  if (!["tv", "receiver", "player", "other"].includes(d.kind)) e.push("kind: tv, receiver, player or other");
  if (!Array.isArray(d.cmds) || !d.cmds.length) e.push("no commands");
  else if (d.cmds.length > IR_LIMITS.cmds) e.push(`at most ${IR_LIMITS.cmds} commands`);
  else {
    const sc = new Set();
    d.cmds.forEach((c, i) => {
      if (!c || typeof c.key !== "string" || !c.key) e.push(`command ${i + 1}: no name`);
      else if (typeof c.code !== "string" || !/^0000([\s,][0-9a-fA-F]{4}){3,}$/.test(c.code.trim())) e.push(`${c.key}: the code isn't a raw Pronto code`);
      if (c.on) {
        if (typeof c.sc !== "string" || !/^[A-Z0-9/_.:+#*°@%()?-]{1,20}$/.test(c.sc)) e.push(`${c.key}: the name on the remote must be 1–20 of A–Z 0–9 _ . : + # * @ % ( ) ? - /`);
        else if (sc.has(c.sc)) e.push(`${c.key}: the name on the remote "${c.sc}" is used twice`);
        else sc.add(c.sc);
      }
      if (c.m != null && (typeof c.m !== "object" || !(VALUES[c.m.v] || d.ranges?.[c.m.v]) || (c.m.to == null && !c.m.flip && !c.m.step))) e.push(`${c.key}: what it sets isn't understood`);
    });
  }
  if (d.ranges != null) {
    if (typeof d.ranges !== "object" || Array.isArray(d.ranges) || Object.keys(d.ranges).length > 40) e.push("ranges: at most 40");
    else for (const [id, r] of Object.entries(d.ranges)) {
      if (!/^[a-z][a-z0-9_]{0,29}$/.test(id) || (VALUES[id] && id !== "volume")) e.push(`range ${id}: a name of a-z, 0-9 and _`);
      else if (!r || typeof r.name !== "string" || !r.name.trim() || r.name.length > 30) e.push(`range ${id}: a name of 1–30 characters`);
      else if (![r.min, r.max, r.step].every(Number.isFinite) || r.min >= r.max || r.step <= 0 || r.step > r.max - r.min) e.push(`${r.name}: lowest below highest, and a step that fits`);
    }
  }
  if (d.emitter != null && (typeof d.emitter !== "object" || typeof d.emitter.id !== "string" || !d.emitter.id)) e.push("emitter: pick where the codes go out");
  return e;
}

export class IrDevices {
  /** o: { file, getCore, onChange(entityId, attrs), setVar(name, value), log, warn } */
  constructor(o) {
    this.o = o; this.devices = [];
    this.saver = saveLater(() => this.write());
    this.load();
  }
  load() {
    let d = null;
    try { d = readJson(this.o.file); } catch { return; }
    this.devices = (Array.isArray(d?.devices) ? d.devices : []).filter((x) => x && x.id && Array.isArray(x.cmds)).map((x) => ({ opts: {}, vals: {}, ...x }));
  }
  write() { try { writeText(this.o.file, JSON.stringify({ devices: this.devices.map(clean) }, null, 1)); } catch (e) { this.o.warn?.("ir devices: couldn't save:", e.message); } }
  save(now = false) { if (now) this.write(); else this.saver.schedule(); }
  dev(id) { return this.devices.find((d) => d.id === id); }
  entityId(d) { return IR_PREFIX + d.id; }
  byEntity(eid) { return this.devices.find((d) => this.entityId(d) === String(eid).replace(/^.*\./, "")); }

  /** Adds or replaces a device (from the builder). Keeps what it guessed so far. */
  put(body) {
    const errs = checkDevice(body);
    if (errs.length) throw Object.assign(new Error(errs.slice(0, 6).join("; ")), { code: 422 });
    let d = body.id ? this.dev(body.id) : null;
    if (!d) {
      if (this.devices.length >= IR_LIMITS.devices) throw Object.assign(new Error(`at most ${IR_LIMITS.devices} IR devices`), { code: 422 });
      let id = typeof body.id === "string" && /^[a-z0-9_]{1,40}$/.test(body.id) && !this.dev(body.id) ? body.id : slug(body.name), n = 2;
      while (this.dev(id)) id = `${slug(body.name).slice(0, 27)}_${n++}`;
      d = { id, added: false, vals: { power: "Off", mute: "Off" }, opts: {} };
      this.devices.push(d);
    }
    const ranges = {};
    for (const [id, r] of Object.entries(body.ranges || {})) ranges[id] = { name: r.name.trim(), min: Number(r.min), max: Number(r.max), step: Number(r.step) };
    // values that no longer have a range or a command are dropped
    Object.assign(d, { ranges, name: body.name.trim(), kind: body.kind, file: body.file || d.file || "", emitter: body.emitter || null,
      opts: { turnOnFirst: body.opts?.turnOnFirst !== false, skipSame: !!body.opts?.skipSame, onWait: Math.min(10, Math.max(0, Number(body.opts?.onWait ?? 2))), volStep: Math.min(5, Math.max(0.1, Number(body.opts?.volStep ?? 1))), volMax: Math.min(200, Math.max(1, Math.round(Number(body.opts?.volMax ?? 100)))) },
      cmds: body.cmds.map((c) => ({ key: c.key, name: String(c.name || c.key).slice(0, 60), sc: c.sc, code: c.code.trim().replace(/,/g, " ").toUpperCase(), g: GROUPS.includes(c.g) ? c.g : group(c.key, body.kind), m: c.m || null, on: !!c.on })) });
    this.save(true);
    return d;
  }
  remove(id) { this.devices = this.devices.filter((d) => d.id !== id); this.save(true); }

  /** The entity's attributes from the guessed values. */
  attrs(d) {
    const v = d.vals || {}, { sources, modes, abs } = commandMap(d);
    const a = { state: v.power === "On" ? "ON" : v.power === "Off" ? "OFF" : "UNKNOWN", media_title: v.input || "" };
    if (sources.length) { a.source = v.input || ""; a.source_list = sources; }
    if (modes.length) { a.sound_mode = v.sound || ""; a.sound_mode_list = modes; }
    if ((v.mute === "On" || v.mute === "Off") && d.cmds.some((c) => c.on && c.m?.v === "mute")) a.muted = v.mute === "On";
    const db = parseFloat(v.volume);
    if (abs.length >= 2 && Number.isFinite(db)) { const lo = abs[0].db, hi = abs[abs.length - 1].db; a.volume = Math.round(Math.max(0, Math.min(100, ((db - lo) / (hi - lo || 1)) * 100))); }
    else if (abs.length < 2 && Number.isFinite(db)) { const r = rangeOf(d, "volume"); a.volume = Math.round(Math.max(0, Math.min(100, ((db - r.min) / (r.max - r.min || 1)) * 100))); } // counted: on its range
    return a;
  }
  /** Memory value names: "<device>_<value>" (e.g. marantz_sr5011_input). */
  varName(d, v) { return `${d.id}_${v}`; }
  publish(d) {
    try { this.o.onChange?.(this.entityId(d), this.attrs(d)); } catch {}
    for (const [v, x] of Object.entries(d.vals || {})) if (x != null && (VALUES[v] || d.ranges?.[v])) { try { this.o.setVar?.(this.varName(d, v), String(x)); } catch {} }
  }
  /** Sets a value by hand (nothing is sent): "correct it". */
  setValue(id, v, to) {
    const d = this.dev(id);
    if (!d) throw Object.assign(new Error("no such device"), { code: 404 });
    if (!VALUES[v] && !d.ranges?.[v]) throw Object.assign(new Error("no such value"), { code: 400 });
    const r = d.ranges?.[v] || (v === "volume" && commandMap(d).abs.length < 2 ? rangeOf(d, v) : null);
    if (r && to != null && to !== "" && to !== "Unknown") { const n = parseFloat(to); if (!Number.isFinite(n)) throw Object.assign(new Error(`${r.name}: a number from ${r.min} to ${r.max}`), { code: 400 }); to = String(clampTo(r, n)); }
    d.vals = { ...(d.vals || {}), [v]: to == null || to === "" || to === "Unknown" ? null : String(to).slice(0, 40) };
    this.save(); this.publish(d);
    return d.vals;
  }
  /** What a command does to the values. */
  apply(d, c) {
    const m = c.m; if (!m) return;
    const v = (d.vals ||= {});
    if (m.to != null) v[m.v] = m.to;
    else if (m.flip) v[m.v] = v[m.v] === "On" ? "Off" : v[m.v] === "Off" ? "On" : null;
    else if (m.step) {
      const cur = parseFloat(v.volume);
      const abs = commandMap(d).abs.length >= 2;
      if (m.v === "volume" && abs) { if (Number.isFinite(cur)) v.volume = `${Math.round((cur + m.step * (d.opts?.volStep || 1)) * 10) / 10} dB`; }
      else {
        // a counted value: stops at the bottom and the top of its range, so lowering until the device shows its
        // lowest puts it back in step; from unknown, a lower starts at the bottom (a raise needs a known start)
        const r = rangeOf(d, m.v), now = parseFloat(v[m.v]);
        if (r) {
          if (Number.isFinite(now)) v[m.v] = String(clampTo(r, now + m.step * r.step));
          else if (m.step < 0) v[m.v] = String(r.min);
        }
      }
    }
    if (m.v === "input" || m.v === "sound" || m.v === "picture" || (m.v === "volume" && m.to)) { if (v.power == null) v.power = "On"; }
  }
  /** Sends one IR command (by its key) through the device's emitter. */
  async sendKey(d, key, { test = false } = {}) {
    const c = d.cmds.find((x) => x.key === key);
    if (!c) throw Object.assign(new Error(`no command ${key}`), { code: 404 });
    if (!d.emitter?.id) throw Object.assign(new Error("Pick where the codes go out (an IR emitter) first."), { code: 409 });
    const core = this.o.getCore();
    if (!core) throw Object.assign(new Error("The integration isn't connected to the remote."), { code: 503 });
    const body = { code: c.code, format: "PRONTO" };
    if (d.emitter.port != null && d.emitter.port !== "") body.port_id = String(d.emitter.port);
    const t0 = Date.now();
    await core.request("PUT", `/ir/emitters/${encodeURIComponent(d.emitter.id)}/send`, body);
    // how long the remote took to send it (through its emitter); kept for the builder and the log
    const ms = Date.now() - t0;
    (this.timing ||= {})[d.id] = { key: c.key, ms, at: Date.now(), avg: Math.round(((this.timing[d.id]?.avg ?? ms) * 3 + ms) / 4) };
    this.o.log?.(`ir devices: ${d.name}: ${c.sc} sent in ${ms} ms`);
    if (!test) { this.apply(d, c); this.save(); this.publish(d); }
    return c;
  }
  /** Sends a command found by a test: a key, its simple command name, or the remote's standard command. */
  async send(id, key, opts) { const d = this.dev(id); if (!d) throw Object.assign(new Error("no such device"), { code: 404 }); return this.sendKey(d, key, opts); }

  /** A command from the remote for a device's entity: 200 / 400 / 404 / 503. */
  async command(id, cmdId, params = {}) {
    const d = this.dev(id); if (!d) return 404;
    const cmd = String(cmdId).replace(/^media_player\./, ""), map = commandMap(d), v = d.vals || {};
    const kept = d.cmds.filter((c) => c.on);
    const go = (key) => this.sendKey(d, key);
    const wait = (s) => new Promise((r) => setTimeout(r, s * 1000));
    const powerOnFirst = async () => {
      if (d.opts?.turnOnFirst !== false && v.power === "Off" && map.std.on) { await go(map.std.on); await wait(d.opts?.onWait ?? 2); }
    };
    const skip = (k) => { if (!d.opts?.skipSame) return false; const c = d.cmds.find((x) => x.key === k); return !!(c?.m?.to != null && d.vals?.[c.m.v] === c.m.to); };
    try {
      if (cmd === "select_source" || cmd === "select_sound_mode") {
        const want = String(params.source ?? params.mode ?? "");
        const c = kept.find((x) => x.m?.v === (cmd === "select_source" ? "input" : "sound") && x.m.to === want);
        if (!c) return 400;
        await powerOnFirst();
        if (!skip(c.key)) await go(c.key);
        return 200;
      }
      if (cmd === "volume" && map.abs.length < 2) {
        // counted: press up / down the difference (needs the count to be known; at most 25 presses)
        const cur = parseFloat(v.volume), r = rangeOf(d, "volume");
        if (!Number.isFinite(cur) || !map.std.volume_up || !map.std.volume_down) return 400;
        const want = r.min + (Math.max(0, Math.min(100, Number(params.volume) || 0)) / 100) * (r.max - r.min);
        let n = Math.max(-25, Math.min(25, Math.round((want - cur) / r.step)));
        while (n !== 0) { await go(n > 0 ? map.std.volume_up : map.std.volume_down); n += n > 0 ? -1 : 1; if (n) await wait(0.12); }
        return 200;
      }
      if (cmd === "volume") {
        if (map.abs.length < 2) return 400;
        const lo = map.abs[0].db, hi = map.abs[map.abs.length - 1].db, want = lo + (Math.max(0, Math.min(100, Number(params.volume) || 0)) / 100) * (hi - lo);
        const best = map.abs.reduce((b, x) => (Math.abs(x.db - want) < Math.abs(b.db - want) ? x : b));
        await go(best.key); return 200;
      }
      if (cmd === "on" || cmd === "off") {
        if (map.std[cmd]) { if (!skip(map.std[cmd])) await go(map.std[cmd]); return 200; }
        if (map.std.toggle) { if ((cmd === "on") !== (v.power === "On")) await go(map.std.toggle); return 200; }
        return 400;
      }
      if (cmd === "toggle") {
        if (map.std.toggle) { await go(map.std.toggle); return 200; }
        const k = v.power === "On" ? map.std.off : map.std.on; if (!k) return 400; await go(k); return 200;
      }
      if (map.std[cmd]) { await go(map.std[cmd]); return 200; }
      const c = kept.find((x) => x.sc === String(cmdId));
      if (c) { await go(c.key); return 200; }
      return 400;
    } catch (e) { this.o.warn?.(`ir devices: ${d.name}: ${cmd}: ${e.message}`); return e.code === 404 ? 404 : 503; }
  }

  /** The remote's commands that send this IR command: [{ cmd_id, params? }] (for "used in"). */
  remoteCommands(d, c) {
    const map = commandMap(d), out = [{ cmd_id: c.sc }];
    for (const [cmd, key] of Object.entries(map.std)) if (key === c.key) out.push({ cmd_id: `media_player.${cmd}` });
    if (c.m?.v === "input" && c.m.to) out.push({ cmd_id: "media_player.select_source", params: { source: c.m.to } });
    if (c.m?.v === "sound" && c.m.to) out.push({ cmd_id: "media_player.select_sound_mode", params: { mode: c.m.to } });
    if (c.m?.v === "power" && c.m.flip && !map.std.toggle) {} // (toggle made of on/off: counted on those)
    if ((c.key === map.std.on || c.key === map.std.off) && !map.std.toggle) out.push({ cmd_id: "media_player.toggle" });
    return out;
  }
  /**
   * Where each command of a device is used: activities (sequences, physical keys, pages), macros, plus the
   * places the integration knows itself (extra: [{ where, entity, cmd_id, params }]). { key: ["where", …] }.
   */
  async usage(id, extra = []) {
    const d = this.dev(id); if (!d) throw Object.assign(new Error("no such device"), { code: 404 });
    const core = this.o.getCore(); if (!core) throw Object.assign(new Error("The integration isn't connected to the remote."), { code: 503 });
    const ent = this.o.prefix + this.entityId(d), refs = [];
    const mine = (e) => e === ent || e === this.entityId(d);
    // a command for this device, in any of the shapes the remote keeps them: { entity_id, cmd_id, params },
    // { entity_id, command: "…" }, or a command object nested in a step
    const take = (where, c) => {
      if (!c || typeof c !== "object") return;
      if (mine(c.entity_id)) refs.push({ where, cmd_id: String((typeof c.cmd_id === "string" && c.cmd_id) || (typeof c.command === "string" && c.command) || ""), params: c.params && typeof c.params === "object" ? c.params : {} });
      else if (c.command && typeof c.command === "object") take(where, c.command);
    };
    // anything else in an activity that names this device (other places, future shapes): looked through as a whole
    const walk = (x, where, seen) => {
      if (!x || typeof x !== "object" || seen.has(x)) return;
      seen.add(x);
      if (Array.isArray(x)) { for (const y of x) walk(y, where, seen); return; }
      if (mine(x.entity_id)) take(where, x);
      for (const v of Object.values(x)) if (v && typeof v === "object") walk(v, where, seen);
    };
    const acts = await core.getPaged("/activities");
    let next = 0;
    const one = async () => {
      for (let i = next++; i < acts.length; i = next++) {
        const a = acts[i], aid = a.entity_id || a.id, name = txt(a.name) || aid;
        let full = null, pages = null;
        try { full = await core.get(`/activities/${encodeURI(aid)}`); } catch { continue; }
        pages = full?.options?.user_interface?.pages;
        if (!Array.isArray(pages)) { try { pages = await core.get(`/activities/${encodeURI(aid)}/ui/pages`); } catch { pages = []; } }
        // (pages are read for every activity: a page can use a device the activity doesn't list)
        if (!JSON.stringify(full?.options || {}).includes(ent) && !JSON.stringify(pages || []).includes(ent)) continue;
        const n0 = refs.length, seen = new Set();
        for (const [when, steps] of Object.entries(full.options?.sequences || {})) for (const st of steps || []) { take(`${name} · ${when === "on" ? "start" : when === "off" ? "power off" : when} sequence`, st.command || st); seen.add(st); }
        for (const b of full.options?.button_mapping || []) { take(`${name} · ${b.button} key`, b.short_press); take(`${name} · ${b.button} key (long)`, b.long_press); take(`${name} · ${b.button} key (double)`, b.double_press); seen.add(b); }
        for (const pg of pages || []) { for (const it of pg.items || []) { take(`${name} · page ${txt(pg.name) || pg.page_id || ""}`.trim(), it.command); seen.add(it); } }
        if (refs.length === n0) walk(full.options, name, seen);
      }
    };
    await Promise.all([one(), one(), one(), one()]);
    try {
      const macros = await core.getPaged("/macros");
      for (const m of macros) {
        const mid = m.entity_id || m.id;
        let full = m;
        if (!JSON.stringify(m).includes(ent)) { try { full = await core.get(`/macros/${encodeURI(mid)}`); } catch { continue; } if (!JSON.stringify(full || {}).includes(ent)) continue; }
        const steps = full.options?.sequence || full.sequence || [];
        for (const st of steps) take(`Macro ${txt(m.name) || mid}`, st.command || st);
      }
    } catch {}
    for (const x of extra) take(x.where, { entity_id: x.entity, cmd_id: x.cmd_id, params: x.params });
    // matching: "media_player.on" = "on"; a simple command by its name, also when sent as { command: NAME }
    const norm = (x) => String(x || "").replace(/^media_player\./, "");
    const out = {};
    for (const c of d.cmds) {
      const want = this.remoteCommands(d, c);
      const hits = refs.filter((r) => {
        const names = [norm(r.cmd_id), norm(r.params?.command), norm(r.params?.cmd_id)].filter(Boolean);
        return want.some((m) => names.includes(norm(m.cmd_id)) && (!m.params || Object.entries(m.params).every(([k, val]) => String(r.params?.[k]) === String(val))));
      });
      if (hits.length) out[c.key] = [...new Set(hits.map((h) => h.where))];
    }
    this.lastRefs = refs; // (for the builder's "what was found")
    return out;
  }

  view(id) {
    const one = (d) => ({ ...clean(d), entity: this.o.prefix + this.entityId(d), map: commandMap(d), features: features(d), attrs: this.attrs(d), timing: this.timing?.[d.id] || null });
    return id ? one(this.dev(id)) : { devices: this.devices.map(one) };
  }
}
const txt = (n) => (typeof n === "string" ? n : n && typeof n === "object" ? n.en || Object.values(n)[0] || "" : "");
