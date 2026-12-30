// Remote Self-Control: an integration driver that runs on the Remote 3 and exposes
// the remote's own settings as entities (lights, switches, selects).
//
// Settings are read with GET /api/cfg and changed with PATCH /api/cfg/<section>
// on the remote itself, authenticated with an API key created during setup.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as uc from "@unfoldedcircle/integration-api";
import { CoreClient, CoreError } from "./core.js";
import { SmartEngine, validateRules, vCond, vActions } from "./smart.js";
import { Triggers, validateTriggers, TRIGGER_LIMITS } from "./triggers.js";
import { startWebServer, builderUrls, lanAddresses, panelToken, fwAtLeast } from "./web.js";
import { RemotePages, REMOTE_PAGES } from "./remotepages.js";
import { checkBackup } from "./backup.js";
import { listActivities, addTile, PAGE_NAME } from "./tile.js";
import { ReturnTracker, activityGroups } from "./returnbtn.js";
import { StateIcons, validateIcons } from "./stateicons.js";
import { Extras, validateExtras } from "./extras.js";
import { Controls, validateControls } from "./controls.js";
import { DeviceStates } from "./states.js";
import { CoreEvents } from "./coreevents.js";
import { PageJumper, validateStarts } from "./pages.js";
import { Launchers, validateLaunchers, LIMITS as LAUNCHER_LIMITS } from "./launcher.js";
import { Stats } from "./stats.js";
import { isReturnItem } from "./returnbtn.js";
import { spotsOf } from "./stateicons.js";
import { Displays, validateDisplays } from "./displays.js";
import { AutoWidgets, validateAutoWidgets, MEDIA_FEATURES } from "./autowidgets.js";
import { SmartLayouts, validateLayouts } from "./layouts.js";
import { AndroidApps, AA_FEATURES } from "./androidapps.js";
import { IrDevices, draftFromFile, features as irFeatures, commandMap as irCommandMap } from "./irdevices.js";
import { readJson, writeText, readText, exists as fileExists, remove as removeFile } from "./safefile.js";
import { pctTo255, toPct, hsToRgb, rgbToHs, settingsTables } from "./settings.js";
import { PIN_PAGE, rulesPage, prettyRules } from "./setup-pages.js";

const BUILDER_PORT = Number(process.env.UC_SELF_BUILDER_PORT || 10123);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const POLL_MS = 20000;
const RETURN_POLL_MS = Number(process.env.UC_SELF_RETURN_POLL_MS || 2000);
// While the remote's events are connected they report every activity turning on / off, so the whole
// /activities list (several KB) is read only this often, as a safety net; every RETURN_POLL_MS while they're down.
const RETURN_SAFETY_MS = Number(process.env.UC_SELF_RETURN_SAFETY_MS || 60000);

const log = (...a) => console.log("[self-control]", ...a);
const warn = (...a) => console.warn("[self-control]", ...a);

// ---------------------------------------------------------------------------
// Persisted configuration
// ---------------------------------------------------------------------------

const api = new uc.IntegrationAPI();
let cfgFile; // set after init()

function loadConfig() {
  try {
    return readJson(cfgFile);
  } catch {
    return null;
  }
}

function saveConfig(c) {
  fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
  writeText(cfgFile, JSON.stringify(c, null, 2));
}

let config = null; // { address, apiKey }
let core = null; // CoreClient
let webviewEntities = [], webviewFw = ""; // Remote Self-Control's web views (firmware 2.14+), see checkWebview
let remotePages = null; // what those web views show (remotepages.js)
let cache = null; // last GET /cfg result
let pollTimer = null;
let returnTimer = null;
let returnTracker = null; // ReturnTracker
let stateIcons = null; // StateIcons
let extras = null; // Extras (virtual sliders and quick menus)
let connected = false;
let standby = false;
let lastBacklight = 50; // last non-zero backlight %, for "on"
let lastDisplay = 50; // last display brightness %, for "on"
// the dimmest the integration sets the screen to ("off" = dimmest; the screen can't switch off from here)
const MIN_SCREEN = 1;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Settings tables and conversions: see settings.js
const { SELECTS, SWITCHES, readSel, writeSel, selectOptions } = settingsTables({ patchSection: (...a) => patchSection(...a), patchNetworkWol: (...a) => patchNetworkWol(...a) });

// ---------------------------------------------------------------------------
// Writing settings
// ---------------------------------------------------------------------------

// Sections whose PATCH body is sent complete (the spec marks fields required).
const FULL_SECTIONS = ["display", "haptic", "power_saving", "sound"];

async function patchSection(section, changes) {
  if (!core) throw new CoreError("not configured", 0, "unauthorized");
  let body = changes;
  if (FULL_SECTIONS.includes(section) && cache?.[section]) {
    body = { ...cache[section], ...changes };
  }
  log(`PATCH /cfg/${section}`, JSON.stringify(body));
  await core.patch(`/cfg/${section}`, body);
  if (cache) {
    cache[section] = { ...(cache[section] || {}), ...changes };
    if (changes.static_color) cache[section].static_color = changes.static_color;
    publishStates();
  }
  scheduleRefresh();
}

async function patchNetworkWol(on) {
  if (!core) throw new CoreError("not configured", 0, "unauthorized");
  const body = { wifi: { wake_on_wlan: { enabled: on } } };
  log("PATCH /cfg/network", JSON.stringify(body));
  await core.patch("/cfg/network", body);
  if (cache?.network) {
    cache.network.wifi = { ...(cache.network.wifi || {}), wake_on_wlan: { enabled: on } };
    publishStates();
  }
  scheduleRefresh();
}

// ---------------------------------------------------------------------------
// Entities
// ---------------------------------------------------------------------------

const entities = {};

function statusOf(e) {
  if (e instanceof CoreError) {
    if (e.kind === "unauthorized") return uc.StatusCodes.Unauthorized;
    if (e.kind === "unreachable") return uc.StatusCodes.ServiceUnavailable;
    if (e.status === 400 || e.status === 422) return uc.StatusCodes.BadRequest;
  }
  return uc.StatusCodes.ServerError;
}

async function run(label, fn) {
  try {
    await fn();
    return uc.StatusCodes.Ok;
  } catch (e) {
    warn(`${label} failed:`, e.message);
    return statusOf(e);
  }
}

// --- debug: remember the last command exactly as the remote sent it -------
function recordCommand(entityId, cmd, params, code) {
  const text = `${entityId} ${cmd} ${JSON.stringify(params ?? {})} -> ${code}`;
  log("command:", text);
  const e = entities.debug;
  if (!e) return;
  const attrs = { state: uc.SensorStates.On, value: text.slice(0, 250) };
  if (!api.updateEntityAttributes(e.id, attrs)) Object.assign(e.attributes, attrs);
}

function traced(entityId, handler) {
  return async (entity, cmd, params) => {
    let code;
    try {
      code = await handler(entity, cmd, params);
    } catch (e) {
      warn(`${entityId} ${cmd} crashed:`, e.message);
      code = uc.StatusCodes.ServerError;
    }
    recordCommand(entityId, cmd, params, code);
    return code;
  };
}

// The remote sends "on" with brightness/saturation 0..255 (light entity spec), but its
// macro/activity editor offers "Set brightness" / "Set color" (ids light.dim / light.color)
// in percent. Accept every form: strip a "<type>." prefix and treat dim/color as "on".
const num = (v) => (v === undefined || v === null || v === "" ? undefined : Number(v));

function normalizeLight(cmd, params = {}) {
  const c = String(cmd).replace(/^[a-z_]+\./, "");
  const p = {};
  for (const k of ["brightness", "hue", "saturation"]) {
    const v = num(params[k]);
    if (v !== undefined && !Number.isNaN(v)) p[k] = v;
  }
  if (c === "dim" || c === "color") {
    if (p.brightness !== undefined) p.brightness = pctTo255(p.brightness);
    if (p.saturation !== undefined) p.saturation = pctTo255(p.saturation);
    return { cmd: "on", params: p };
  }
  return { cmd: c, params: p };
}

const plainCmd = (cmd) => String(cmd).replace(/^[a-z_]+\./, "");

async function backlightCmd(entity, rawCmd, rawParams = {}) {
  const { cmd, params } = normalizeLight(rawCmd, rawParams || {});
  return run(`backlight ${rawCmd}`, async () => {
    const cur = cache?.button?.brightness ?? 0;
    const changes = {};
    if (cmd === "off" || (cmd === "toggle" && cur > 0)) {
      changes.brightness = 0;
    } else if (cmd === "on" || cmd === "toggle") {
      changes.brightness = params.brightness !== undefined ? toPct(params.brightness) : cur > 0 ? cur : lastBacklight;
      if (params.hue !== undefined || params.saturation !== undefined) {
        const hs = rgbToHs(cache?.button?.static_color?.rgb);
        const hue = params.hue ?? hs.hue;
        const sat = params.saturation ?? hs.saturation;
        changes.static_color = { rgb: hsToRgb(hue, sat) };
      }
    } else {
      throw new CoreError(`unsupported command ${cmd}`, 400, "http");
    }
    await patchSection("button", changes);
  });
}

async function displayCmd(entity, rawCmd, rawParams = {}) {
  const { cmd, params } = normalizeLight(rawCmd, rawParams || {});
  return run(`display ${rawCmd}`, async () => {
    const cur = cache?.display?.brightness ?? 50;
    let level;
    if (cmd === "off" || (cmd === "toggle" && cur > MIN_SCREEN)) {
      level = MIN_SCREEN; // the screen can't switch off from here: "off" = dimmest
    } else if (cmd === "on" || cmd === "toggle") {
      level = params.brightness !== undefined ? Math.max(MIN_SCREEN, toPct(params.brightness)) : cur > MIN_SCREEN ? cur : lastDisplay;
    } else {
      throw new CoreError(`unsupported command ${cmd}`, 400, "http");
    }
    // A manual level only sticks with auto brightness off.
    await patchSection("display", { brightness: level, auto_brightness: false });
  });
}

function switchCmd(key) {
  return async (entity, rawCmd) =>
    run(`${key} ${rawCmd}`, async () => {
      const cmd = plainCmd(rawCmd);
      const def = SWITCHES[key];
      const cur = !!def.get(cache || {});
      const on = cmd === "on" ? true : cmd === "off" ? false : cmd === "toggle" ? !cur : null;
      if (on === null) throw new CoreError(`unsupported command ${cmd}`, 400, "http");
      await def.set(on);
    });
}

function selectCmd(key) {
  return async (entity, rawCmd, params) =>
    run(`${key} ${rawCmd}`, async () => {
      const cmd = plainCmd(rawCmd);
      params = params || {};
      const def = SELECTS[key];
      const current = readSel(def, cache);
      const opts = selectOptions(def, current);
      let idx = opts.findIndex((o) => o.v === current);
      switch (cmd) {
        case "select_option": {
          idx = opts.findIndex((o) => o.label === params.option);
          if (idx < 0) throw new CoreError(`unknown option ${params.option}`, 400, "http");
          break;
        }
        case "select_first":
          idx = 0;
          break;
        case "select_last":
          idx = opts.length - 1;
          break;
        case "select_next":
          idx = idx < 0 ? 0 : params.cycle === true || params.cycle === "true" ? (idx + 1) % opts.length : Math.min(idx + 1, opts.length - 1);
          break;
        case "select_previous":
          idx = idx < 0 ? 0 : params.cycle === true || params.cycle === "true" ? (idx - 1 + opts.length) % opts.length : Math.max(idx - 1, 0);
          break;
        default:
          throw new CoreError(`unsupported command ${cmd}`, 400, "http");
      }
      await writeSel(def, opts[idx].v);
    });
}

// Grouping and order in the web configurator: entity `area` = parent category.
// Entity ids are unchanged from earlier builds so existing pages/macros keep working.
const AREA_DISPLAY = "Remote Display";
const AREA_BUTTONS = "Remote Buttons";
const AREA_SETTINGS = "Remote Settings";

const LAYOUT = [
  [AREA_DISPLAY, "display_level", "Display Brightness Level"],
  [AREA_DISPLAY, "display_brightness", "Display Brightness"],
  [AREA_DISPLAY, "display_timeout", "Display Timeout"],
  [AREA_DISPLAY, "display_auto_brightness", "Display Auto Brightness"],
  [AREA_BUTTONS, "backlight_level", "Button Backlight Level"],
  [AREA_BUTTONS, "backlight_color", "Button Backlight Color"],
  [AREA_BUTTONS, "backlight", "Button Backlight"],
  [AREA_BUTTONS, "backlight_auto", "Button Backlight Auto"],
  [AREA_SETTINGS, "sound_volume", "Sound Effects Volume"],
  [AREA_SETTINGS, "wake_sensitivity", "Wake Sensitivity"],
  [AREA_SETTINGS, "sleep_timeout", "Sleep Timeout"],
  [AREA_SETTINGS, "wake_on_wlan", "Wake on LAN"],
  [AREA_SETTINGS, "sound_effects", "Sound Effects"],
  [AREA_SETTINGS, "haptic", "Haptic Feedback"]
];

function createEntities() {
  const L = uc.LightFeatures;
  for (const [area, id, name] of LAYOUT) {
    if (id === "backlight") {
      entities.backlight = new uc.Light("backlight", { en: name }, {
        area,
        features: [L.OnOff, L.Toggle, L.Dim, L.Color],
        attributes: { state: uc.LightStates.Unknown, brightness: 0, hue: 0, saturation: 0 },
        cmdHandler: traced("backlight", backlightCmd)
      });
    } else if (id === "display_brightness") {
      // Light entity so the Remote 3 touch slider can drive the display brightness.
      // "off" = dimmest (the screen can't be switched off from here).
      entities.display_brightness = new uc.Light("display_brightness", { en: name }, {
        area,
        features: [L.OnOff, L.Toggle, L.Dim],
        attributes: { state: uc.LightStates.Unknown, brightness: 0 },
        cmdHandler: traced("display_brightness", displayCmd)
      });
    } else if (SWITCHES[id]) {
      entities[id] = new uc.Switch(id, { en: name }, {
        area,
        features: [uc.SwitchFeatures.OnOff, uc.SwitchFeatures.Toggle],
        attributes: { state: uc.SwitchStates.Unknown },
        cmdHandler: traced(id, switchCmd(id))
      });
    } else if (SELECTS[id]) {
      const def = SELECTS[id];
      entities[id] = new uc.Select(id, { en: name }, {
        area,
        attributes: {
          state: uc.SelectStates.Unknown,
          options: def.values.map(def.label),
          current_option: ""
        },
        cmdHandler: traced(id, selectCmd(id))
      });
    }
  }
  registerEntities();
}

// ---------------------------------------------------------------------------
// Smart Buttons
// ---------------------------------------------------------------------------

const AREA_SMART = "Remote Smart Controls";
let smart = null; // SmartEngine
let rulesFile; // user rules in the config dir
const smartEntities = {};

// The engine's view of this integration's own controls.
const SNAPSHOT_FIELDS = {
  button: ["brightness", "static_color", "auto_brightness"],
  display: ["brightness", "auto_brightness"],
  sound: ["enabled", "volume"],
  haptic: ["enabled"]
};

/** A slider of this integration as a control ("slider:<id>"): up / down one step (or "up 5"), or a value. */
const sliderOf = (key) => (String(key).startsWith("slider:") ? extras?.slider(key.slice(7)) : null);
const sliderStep = (s) => (s.mode === "steps" ? Number(s.per_press) || 1 : Number(s.step) || 1);
const selfApi = {
  get keys() { return [...Object.keys(SELECTS), ...Object.keys(SWITCHES), ...(extras?.sliders || []).map((s) => "slider:" + s.id)]; },
  // "Go to page" step: activity null = the one on screen
  // "Show on a display" step: messages one after another on a display sensor
  // "Show on the remote" step (firmware 2.14+): pops one of this integration's web views up
  // "Change layout" step: picks a Smart Layout's layout by hand
  async layout(a) {
    if (!smartLayouts) throw new Error("Smart Layouts not ready");
    return smartLayouts.pick(a.layout, a.to ?? "", { thenAuto: a.then === "auto" });
  },
  async show(a) {
    if (!remotePages) throw new Error("remote pages not ready");
    if (!webviewEntities.length) throw new Error("the remote can't show web views (it needs firmware 2.14 or newer)");
    return remotePages.show(a);
  },
  display(id, messages, secs) {
    if (!displays) throw new Error("displays not ready");
    return displays.showMessages(id, messages, secs);
  },
  async page(activity, spec) {
    if (!pageJumper) throw new Error("pages not ready");
    syncCoreEvents();
    return pageJumper.goTo(activity || null, spec);
  },
  // Current value of one of this integration's controls, as shown in the remote ("Amber", "60 %", "on").
  control(key) {
    if (SELECTS[key]) {
      const def = SELECTS[key];
      const v = readSel(def, cache);
      return v === undefined ? "" : def.label(v);
    }
    if (SWITCHES[key]) return SWITCHES[key].get(cache || {}) ? "on" : "off";
    const sl = sliderOf(key);
    if (sl) { const v = extras.values[sl.id]; return typeof v === "number" ? String(v) : ""; }
    return "";
  },
  snapshot() {
    const snap = {};
    for (const [sec, fields] of Object.entries(SNAPSHOT_FIELDS)) {
      if (!cache?.[sec]) continue;
      snap[sec] = {};
      for (const f of fields) if (cache[sec][f] !== undefined) snap[sec][f] = cache[sec][f];
    }
    return snap;
  },
  async restore(snap) {
    for (const [sec, vals] of Object.entries(snap || {})) {
      if (SNAPSHOT_FIELDS[sec] && vals && Object.keys(vals).length) await patchSection(sec, vals);
    }
  },
  read(pathStr) {
    return pathStr.split(".").reduce((o, k) => (o == null ? undefined : o[k]), cache || {});
  },
  async run(key, step) {
    if (SELECTS[key]) {
      const def = SELECTS[key];
      const current = readSel(def, cache);
      // Step through the preset list only (a "Custom …" current value is not a step target).
      const opts = selectOptions(def, undefined);
      const want = String(step.option).toLowerCase();
      let hit;
      if (["next", "previous", "up", "down"].includes(want)) {
        let i = opts.findIndex((o) => o.v === current);
        const n = opts.length;
        if (i < 0) {
          // not on a preset: start from the nearest one for numbers, the first one otherwise
          i = typeof current === "number" ? opts.reduce((b, o, j) => (Math.abs(o.v - current) < Math.abs(opts[b].v - current) ? j : b), 0) : -1;
        }
        if (want === "next") hit = opts[(i + 1 + n) % n];
        else if (want === "previous") hit = opts[(i < 0 ? 0 : i - 1 + n) % n];
        else if (want === "up") hit = opts[Math.min(i + 1, n - 1)];
        else hit = opts[Math.max(i - 1, 0)];
      } else {
        hit = selectOptions(def, current).find((o) => o.label.toLowerCase() === want);
      }
      if (!hit) throw new Error(`"${step.option}" is not an option of ${key}`);
      if (hit.v === current && def.extra === undefined) return;
      await writeSel(def, hit.v);
    } else if (SWITCHES[key]) {
      const def = SWITCHES[key];
      const st = String(step.state).toLowerCase();
      const on = st === "on" ? true : st === "off" ? false : st === "toggle" ? !def.get(cache || {}) : null;
      if (on === null) throw new Error(`state must be on, off or toggle`);
      await def.set(on);
    } else if (sliderOf(key)) {
      // a slider: "up" / "down" one step (or "up 5"), or a value in its range
      const sl = sliderOf(key);
      const want = String(step.option ?? "").trim().toLowerCase();
      const m = /^(up|down)(?:\s+(\d+(?:\.\d+)?))?$/.exec(want);
      // not waited for: the smart control finishes at once, so the next press isn't ignored, and quick presses
      // add up from where the slider is heading (the device commands run in the slider's own queue)
      const done = (p) => p.catch((e) => warn(`slider ${sl.name}:`, e.message));
      if (m) done(extras.nudge(sl.id, (m[1] === "up" ? 1 : -1) * (m[2] ? Number(m[2]) : sliderStep(sl))));
      else if (want !== "" && Number.isFinite(Number(want))) done(extras.setValue(sl.id, Math.max(sl.min, Math.min(sl.max, Number(want)))));
      else throw new Error(`"${step.option}" isn't up, down or a value for ${sl.name}`);
    } else {
      throw new Error(`unknown control ${key}`);
    }
  }
};

function reportSmart(text) {
  const e = smartEntities.__last;
  if (!e) return;
  const attrs = { state: uc.SensorStates.On, value: text.slice(0, 250) };
  if (!api.updateEntityAttributes(e.id, attrs)) Object.assign(e.attributes, attrs);
}

function buildSmartEntities() {
  for (const k of Object.keys(smartEntities)) delete smartEntities[k];
  if (!smart) return;
  for (const b of smart.buttons) {
    smartEntities[b.id] = new uc.Button(b.id, { en: b.name }, {
      area: AREA_SMART,
      cmdHandler: async () => {
        if (!core) return uc.StatusCodes.ServiceUnavailable;
        smart.run(b.id).catch((e) => warn("smart button failed:", e.message)); // runs in the background
        return uc.StatusCodes.Ok;
      }
    });
  }
  smartEntities.__last = new uc.Sensor("smart_last_result", { en: "Smart Controls: Last Result" }, {
    area: AREA_SMART,
    attributes: { state: uc.SensorStates.On, value: "no button pressed yet" }
  });
}

const AREA_NAV = "Remote Navigation";
const previousSensor = new uc.Sensor("previous_activity", { en: "Previous Activity" }, {
  area: AREA_NAV,
  attributes: { state: uc.SensorStates.On, value: "-" }
});

function updatePreviousSensor() {
  if (!returnTracker) return;
  const attrs = { state: uc.SensorStates.On, value: (returnTracker.nameOf(returnTracker.previous) || "-").slice(0, 250) };
  if (previousSensor.attributes?.value === attrs.value) return;
  if (!api.updateEntityAttributes(previousSensor.id, attrs)) Object.assign(previousSensor.attributes, attrs);
}

// ---------------------------------------------------------------------------
// Display sensors: text that shows a default value and switches when something changes. See displays.js.
// ---------------------------------------------------------------------------
const AREA_DISPLAYS = "Remote Displays";
const displayEntities = {};
let displays = null;
const entityValues = new Map(); // device entity id -> attributes (read for displays, kept fresh by the remote's events)
let displayReadAt = 0;

function buildDisplayEntities() {
  for (const k of Object.keys(displayEntities)) delete displayEntities[k];
  for (const d of displays?.displays || []) {
    displayEntities[d.id] = new uc.Sensor(d.id, { en: d.name }, { area: AREA_DISPLAYS, attributes: { state: uc.SensorStates.On, value: displays.shown.get(d.id) ?? "" } });
  }
}
function publishDisplay(id, attrs) {
  const e = displayEntities[id];
  if (!e) return;
  if (!api.updateEntityAttributes(id, attrs)) Object.assign(e.attributes, attrs);
}
const localization = () => cache?.localization || {};
function clockText(attr) {
  const loc = localization(), tz = loc.time_zone || loc.timezone || undefined, h24 = loc.time_format_24h;
  const opts = (o) => { try { return new Date().toLocaleString(loc.language_code ? String(loc.language_code).replace("_", "-") : undefined, { ...o, ...(tz ? { timeZone: tz } : {}) }); } catch { return new Date().toLocaleString(undefined, o); } };
  if (attr === "date") return opts({ weekday: "short", month: "short", day: "numeric" });
  const time = opts({ hour: "numeric", minute: "2-digit", ...(h24 === undefined ? {} : { hour12: !h24 }) });
  return attr === "datetime" ? `${opts({ weekday: "short" })} ${time}` : time;
}
/** The current value of a display's source: { v, min, max }. */
function displayValue(src) {
  if (!src) return undefined;
  const { ent, attr } = src;
  if (ent.startsWith("slider:")) {
    const sl = extras?.slider(ent.slice(7));
    if (!sl) return undefined;
    return { v: extras.values[sl.id], min: Number(sl.min ?? 0), max: Number(sl.max ?? 100) };
  }
  if (ent === "self:remote") {
    const v = selfApi.read(attr);
    return { v: v !== undefined ? v : remoteState().attributes[attr], min: 0, max: 100 };
  }
  if (ent === "clock") return { v: clockText(attr) };
  if (ent === "control") {
    if (!controls?.active) return { v: undefined };
    return attr === "name" ? { v: controls.control(controls.active)?.name || "" } : { v: controls.value, min: 0, max: 100 };
  }
  if (ent === "activity") { const id = onScreen(); return { v: id ? returnTracker?.nameOf(id) || "" : "" }; }
  const a = entityValues.get(ent);
  return a ? { v: a[attr] } : undefined;
}
/** Reads the devices the displays use (every second while the remote is awake); events fill in between. */
async function readDisplayDevices() {
  if (!core || standby || !displays?.displays.length || Date.now() - displayReadAt < 1000) return;
  displayReadAt = Date.now();
  const ids = [...new Set(displays.sources().map((s) => s.ent).filter((e) => e.includes(".") && !e.startsWith("slider:")))];
  for (const id of ids) {
    try { const e = await core.get(`/entities/${encodeURI(id)}`); if (e) entityValues.set(id, e.attributes || {}); } catch {}
  }
}
/** An entity_change event from the remote: keep the device's values fresh for the displays. */
function displayEntityEvent(id, attrs) {
  if (!entityValues.has(id) || !attrs) return;
  entityValues.set(id, { ...entityValues.get(id), ...attrs });
}

// ---------------------------------------------------------------------------
// Auto Widgets: spots (real widgets on one-page activities) and Smart widgets (entities that show the
// device the rules pick). See autowidgets.js.
// ---------------------------------------------------------------------------
const AREA_AUTO = "Remote Auto Widgets";
const OWN_PREFIX = "self_control.main";
let autoWidgets = null;
let smartLayouts = null; // Smart Layouts: the default activity becomes another one (see layouts.js)
const awEntities = {};
function buildAutoWidgetEntities() {
  for (const k of Object.keys(awEntities)) delete awEntities[k];
  for (const w of autoWidgets?.smart() || []) {
    const handler = async (entity, cmdId, params) => {
      const r = await autoWidgets.command(w.id, cmdId, params);
      return r.ok ? uc.StatusCodes.Ok : r.status === 404 ? uc.StatusCodes.NotFound : r.status === 409 || r.status === 503 ? uc.StatusCodes.ServiceUnavailable : uc.StatusCodes.ServerError;
    };
    let e;
    if (w.kind === "media") {
      e = new uc.MediaPlayer(w.id, { en: w.name }, { features: MEDIA_FEATURES, area: AREA_AUTO, deviceClass: "streaming_box", attributes: { state: uc.MediaPlayerStates.Unknown }, cmdHandler: handler });
      e.browse = (o) => autoWidgets.browse(w.id, o, "browse");
      e.search = (o) => autoWidgets.browse(w.id, o, "search");
    } else if (w.kind === "select") {
      e = new uc.Select(w.id, { en: w.name }, { area: AREA_AUTO, attributes: { state: uc.SelectStates.Unknown, options: [], current_option: "" }, cmdHandler: handler });
    } else {
      e = new uc.Sensor(w.id, { en: w.name }, { area: AREA_AUTO, attributes: { state: uc.SensorStates.On, value: "" } });
    }
    awEntities[w.id] = e;
  }
}
function publishAutoWidget(id, attrs) {
  const e = awEntities[id];
  if (!e) return;
  if (!api.updateEntityAttributes(id, attrs)) Object.assign(e.attributes, attrs);
}

// ---------------------------------------------------------------------------
// Android apps: one media player per Android TV ("<name> apps"), its apps opened over network debugging.
// See androidapps.js.
// ---------------------------------------------------------------------------
const AREA_ANDROID = "Android apps";
let androidApps = null;
const aaEntities = {};
/** The address the remote uses to fetch app pictures from this integration (its builder web server). */
function publicBase() {
  if (process.env.UC_SELF_PUBLIC_URL) return process.env.UC_SELF_PUBLIC_URL.replace(/\/$/, "");
  const ip = lanAddresses()[0];
  return ip ? `http://${ip}:${BUILDER_PORT}` : "";
}
function buildAndroidEntities() {
  for (const k of Object.keys(aaEntities)) delete aaEntities[k];
  for (const d of androidApps?.devices || []) {
    if (!d.added) continue;
    const id = androidApps.entityId(d);
    const handler = async (entity, cmdId, params) => {
      const st = await androidApps.command(d.id, String(cmdId).replace(/^media_player\./, ""), params || {});
      return st === 200 ? uc.StatusCodes.Ok : st === 404 ? uc.StatusCodes.NotFound : st === 400 ? uc.StatusCodes.BadRequest : uc.StatusCodes.ServiceUnavailable;
    };
    const e = new uc.MediaPlayer(id, { en: `${d.name} apps` }, { features: AA_FEATURES, area: AREA_ANDROID, deviceClass: "streaming_box", attributes: androidApps.attrs(d), cmdHandler: handler });
    e.browse = async (o) => androidApps.browse(d.id, o);
    e.search = async (o) => androidApps.search(d.id, o);
    aaEntities[id] = e;
  }
}
function publishAndroid(id, attrs) {
  const e = aaEntities[id];
  if (!e) return;
  // Triggers and conditions hear it straight away (also while the remote sleeps and sends no events)
  const full = `${OWN_PREFIX}.${id}`;
  try { core?.entityEvent(full, attrs); triggers?.event(full, attrs); smartLayouts?.event(full); } catch (err) { warn("android apps:", err.message); }
  if (!api.updateEntityAttributes(id, attrs)) Object.assign(e.attributes, attrs);
}
const aaPics = new Map(); // remote picture id -> { type, body, at }
async function androidPicture(devId, pkg) {
  const d = androidApps?.dev(devId), a = d?.apps.find((x) => x.pkg === pkg);
  if (!a?.pic || !core) return null;
  const id = a.pic.replace(/^custom:/, "");
  const hit = aaPics.get(id);
  if (hit && Date.now() - hit.at < 3600000) return hit;
  const img = await core.download(`/resources/Icon/${encodeURIComponent(id)}`);
  const v = { type: img.type, body: img.body, at: Date.now() };
  aaPics.set(id, v);
  if (aaPics.size > 300) aaPics.delete(aaPics.keys().next().value);
  return v;
}
const androidApi = {
  view: () => ({ ...androidApps.view(), publicBase: publicBase(), entityPrefix: `${OWN_PREFIX}.` }),
  add: (b) => { const d = androidApps.add(b); return androidApps.view(d.id); },
  remove: async (b) => {
    const d = androidApps.dev(b.id);
    if (d?.added) { d.added = false; buildAndroidEntities(); registerEntities(); }
    androidApps.remove(b.id);
    return androidApps.view();
  },
  rename: (b) => { androidApps.rename(b.id, b.name); buildAndroidEntities(); registerEntities(); return androidApps.view(b.id); },
  connect: (b) => androidApps.connect(b.id),
  check: (b) => androidApps.check(b.id),
  scan: async (b) => {
    let pics = [];
    try {
      for (let page = 1; page <= 20; page++) {
        const part = await core.get(`/resources/Icon?limit=100&page=${page}`);
        const list = Array.isArray(part) ? part : [];
        pics.push(...list.map((r) => r.id || r.resource_id || r.name).filter(Boolean));
        if (list.length < 100) break;
      }
    } catch {}
    const r = await androidApps.scan(b.id, pics);
    return { ...r, device: androidApps.view(b.id) };
  },
  setApps: (b) => { androidApps.setApps(b.id, Array.isArray(b.apps) ? b.apps : []); return androidApps.view(b.id); },
  launch: (b) => androidApps.launch(b.id, b.pkg),
  /** Puts "<name> apps" on the remote (and keeps it there): entity, then the remote's own list. */
  publish: async (b) => {
    const d = androidApps.dev(b.id);
    if (!d) throw Object.assign(new Error("no such device"), { code: 404 });
    if (!core) throw Object.assign(new Error("The integration isn't connected to the remote."), { code: 503 });
    d.added = true; androidApps.save(true);
    buildAndroidEntities(); registerEntities();
    const ent = `${OWN_PREFIX}.${androidApps.entityId(d)}`;
    let added = false;
    try { await core.get(`/entities/${encodeURI(ent)}`); } catch (e) {
      if (e.status && e.status !== 404) throw e;
      try { await core.get(`/intg/instances/${encodeURIComponent(OWN_PREFIX)}/entities?filter=NEW&reload=true&limit=100`); } catch {}
      await core.post(`/intg/instances/${encodeURIComponent(OWN_PREFIX)}/entities`, [androidApps.entityId(d)]);
      added = true;
    }
    log(`android apps: ${d.name} apps ${added ? "added to" : "updated on"} the remote`);
    return { entity: ent, added, device: androidApps.view(d.id) };
  },
  picture: androidPicture
};

// ---------------------------------------------------------------------------
// IR devices: Global Caché code files imported as media players of this integration; codes go out through
// any IR emitter the remote knows, and the integration keeps a guess of the device's state. See irdevices.js.
// ---------------------------------------------------------------------------
const AREA_IR = "IR devices";
let irDevices = null;
const irEntities = {};
function buildIrEntities() {
  for (const k of Object.keys(irEntities)) delete irEntities[k];
  for (const d of irDevices?.devices || []) {
    if (!d.added) continue;
    const id = irDevices.entityId(d);
    const handler = async (entity, cmdId, params) => {
      const st = await irDevices.command(d.id, cmdId, params || {});
      return st === 200 ? uc.StatusCodes.Ok : st === 404 ? uc.StatusCodes.NotFound : st === 400 ? uc.StatusCodes.BadRequest : uc.StatusCodes.ServiceUnavailable;
    };
    const simple = d.cmds.filter((c) => c.on).map((c) => c.sc);
    const cls = d.kind === "tv" ? "tv" : d.kind === "receiver" ? "receiver" : "set_top_box";
    irEntities[id] = new uc.MediaPlayer(id, { en: d.name }, { features: irFeatures(d), area: AREA_IR, deviceClass: cls, attributes: irDevices.attrs(d), options: { simple_commands: simple }, cmdHandler: handler });
  }
}
function publishIr(id, attrs) {
  const full = `${OWN_PREFIX}.${id}`;
  try { core?.entityEvent(full, attrs); triggers?.event(full, attrs); smartLayouts?.event(full); } catch (err) { warn("ir devices:", err.message); }
  const e = irEntities[id];
  if (e && !api.updateEntityAttributes(id, attrs)) Object.assign(e.attributes, attrs);
}
/** Smart Controls' and triggers' steps that use an entity: [{ where, entity, cmd_id, params }]. */
function ownStepsFor(ent) {
  const out = [], alias = smart?.rules?.aliases || {}, short = ent.startsWith(`${OWN_PREFIX}.`) ? ent.slice(OWN_PREFIX.length + 1) : ent;
  const isMe = (e) => { if (typeof e !== "string") return false; const x = alias[e] || e; return x === ent || x === short; };
  const seen = new Set();
  const walk = (x, where) => {
    if (!x || typeof x !== "object" || seen.has(x)) return;
    seen.add(x);
    if (Array.isArray(x)) { for (const y of x) walk(y, where); return; }
    const e = x.entity ?? x.entity_id, c = x.cmd ?? x.cmd_id ?? (typeof x.command === "string" ? x.command : undefined);
    if (isMe(e) && typeof c === "string") out.push({ where, entity: ent, cmd_id: c, params: x.params || {} });
    for (const v of Object.values(x)) if (v && typeof v === "object") walk(v, where);
  };
  const nm = (o) => (typeof o?.name === "string" ? o.name : o?.name?.en) || o?.id || "";
  const each = (list, label) => { try { for (const o of list || []) walk(typeof o?.toJSON === "function" ? o.toJSON() : o, `${label} ${nm(o)}`.trim()); } catch {} };
  each(smart?.rules?.buttons, "Smart Control");
  each(triggers?.triggers, "Trigger");
  each(smartLayouts?.sets, "Smart Layout");
  each(extras?.sliders, "Slider");
  each(extras?.menus, "Quick menu");
  each(launchers?.launchers, "Smart Launcher");
  return out;
}
const irApi = {
  view: () => ({ ...irDevices.view(), entityPrefix: `${OWN_PREFIX}.` }),
  /** For backups: every device as saved (codes, names, meanings, ranges, emitter, options; not the guesses). */
  config: () => irDevices.devices.map((d) => { const { vals, ...x } = irDevices.view(d.id); delete x.entity; delete x.map; delete x.features; delete x.attrs; delete x.timing; return x; }),
  /** From a backup: the devices are put back as they were (the ones on the remote stay or come back there). */
  restore: async (b) => {
    const errs = [];
    for (const x of b.devices || []) { try { const d = irDevices.put(x); if (x.added) { d.added = true; irDevices.save(true); } } catch (e) { errs.push(`${x.name || x.id}: ${e.message}`); } }
    buildIrEntities(); registerEntities();
    for (const d of irDevices.devices) if (d.added) irDevices.publish(d);
    if (errs.length) throw new Error("IR devices: " + errs.join("; "));
  },
  emitters: async () => {
    if (!core) throw Object.assign(new Error("The integration isn't connected to the remote."), { code: 503 });
    const list = await core.get("/ir/emitters");
    return { emitters: (Array.isArray(list) ? list : []).map((e) => ({ id: e.device_id || e.id, name: typeof e.name === "string" ? e.name : e.name?.en || e.device_id, type: e.type || "", active: e.active !== false, ports: (e.ports || []).map((p) => ({ id: String(p.port_id ?? p.id), name: p.name || String(p.port_id) })) })) };
  },
  parse: (b) => draftFromFile(String(b.text || ""), String(b.file || "")),
  save: (b) => {
    const d = irDevices.put(b.device || b);
    if (d.added) { buildIrEntities(); registerEntities(); irDevices.publish(d); }
    return irDevices.view(d.id);
  },
  remove: async (b) => {
    const d = irDevices.dev(b.id);
    if (d?.added && core) { try { await core.request("DELETE", `/entities/${encodeURI(`${OWN_PREFIX}.${irDevices.entityId(d)}`)}`); } catch {} }
    irDevices.remove(b.id); buildIrEntities(); registerEntities();
    return irDevices.view();
  },
  /** Sends one code without changing anything: a saved command (id, key) or a code from an import not saved yet. */
  test: async (b) => {
    if (b.code) {
      if (!core) throw Object.assign(new Error("The integration isn't connected to the remote."), { code: 503 });
      if (!b.emitter) throw Object.assign(new Error("Pick where the codes go out first."), { code: 409 });
      if (!/^0000([\s,][0-9a-fA-F]{4}){3,}$/.test(String(b.code).trim())) throw Object.assign(new Error("not a raw Pronto code"), { code: 400 });
      const body = { code: String(b.code).trim(), format: "PRONTO" };
      if (b.port) body.port_id = String(b.port);
      await core.request("PUT", `/ir/emitters/${encodeURIComponent(b.emitter)}/send`, body);
      return { sent: true };
    }
    const c = await irDevices.send(b.id, b.key, { test: true }); return { sent: c.key };
  },
  send: async (b) => { await irDevices.send(b.id, b.key); return irDevices.view(b.id); },
  set: (b) => { irDevices.setValue(b.id, b.v, b.to); return irDevices.view(b.id); },
  usage: async (b) => {
    const d = irDevices.dev(b.id);
    if (!d) throw Object.assign(new Error("no such device"), { code: 404 });
    return { used: await irDevices.usage(b.id, ownStepsFor(`${OWN_PREFIX}.${irDevices.entityId(d)}`)) };
  },
  /** Puts the device on the remote (and keeps it there): entity, then the remote's own list. */
  publish: async (b) => {
    const d = irDevices.dev(b.id);
    if (!d) throw Object.assign(new Error("no such device"), { code: 404 });
    if (!core) throw Object.assign(new Error("The integration isn't connected to the remote."), { code: 503 });
    d.added = true; irDevices.save(true);
    buildIrEntities(); registerEntities();
    const ent = `${OWN_PREFIX}.${irDevices.entityId(d)}`;
    let added = false;
    try { await core.get(`/entities/${encodeURI(ent)}`); } catch (e) {
      if (e.status && e.status !== 404) throw e;
      try { await core.get(`/intg/instances/${encodeURIComponent(OWN_PREFIX)}/entities?filter=NEW&reload=true&limit=100`); } catch {}
      await core.post(`/intg/instances/${encodeURIComponent(OWN_PREFIX)}/entities`, [irDevices.entityId(d)]);
      added = true;
    }
    irDevices.publish(d);
    log(`ir devices: ${d.name} ${added ? "added to" : "updated on"} the remote`);
    return { entity: ent, added, device: irDevices.view(d.id) };
  }
};

// ---------------------------------------------------------------------------
// Smart Layouts' switches: a layout with "Switch on the remote" gets its own button, named after the layout
// ("Game Menu - PS4"); pressing it shows that layout (and, as set, turns the default activity on first and goes
// back to automatic once its start steps are done). Not Smart Controls: made and kept by Smart Layouts.
// ---------------------------------------------------------------------------
const AREA_LAYOUTS = "Smart Layouts";
const lySwitchEntities = {};
function buildLayoutSwitches() {
  for (const k of Object.keys(lySwitchEntities)) delete lySwitchEntities[k];
  for (const w of smartLayouts?.switches() || []) {
    lySwitchEntities[w.id] = new uc.Button(w.id, { en: w.name }, {
      area: AREA_LAYOUTS,
      cmdHandler: async () => {
        if (!core) return uc.StatusCodes.ServiceUnavailable;
        smartLayouts.pressSwitch(w.id).then((said) => log(`smart layouts: switch ${w.name}: ${said}`)).catch((e) => warn("smart layouts: switch:", e.message));
        return uc.StatusCodes.Ok;
      }
    });
  }
}
/** After saving Smart Layouts: switches made, renamed or removed, on the remote too. */
async function syncLayoutSwitches(before) {
  buildLayoutSwitches(); registerEntities();
  if (!core) return [];
  const now = Object.keys(lySwitchEntities), notes = [];
  const add = now.filter((id) => !before.includes(id));
  if (add.length) {
    try { await core.get(`/intg/instances/${encodeURIComponent(OWN_PREFIX)}/entities?filter=NEW&reload=true&limit=100`); } catch {}
    try { await core.post(`/intg/instances/${encodeURIComponent(OWN_PREFIX)}/entities`, add); notes.push(`${add.length} switch${add.length > 1 ? "es" : ""} added to the remote`); }
    catch (e) { notes.push(`couldn't add the switches to the remote: ${e.message}`); }
  }
  for (const id of before.filter((x) => !now.includes(x))) {
    try { await core.request("DELETE", `/entities/${encodeURI(`${OWN_PREFIX}.${id}`)}`); notes.push(`switch ${id} removed from the remote`); } catch {}
  }
  return notes;
}

function registerEntities() {
  api.clearAvailableEntities();
  for (const [, id] of LAYOUT) api.addAvailableEntity(entities[id]);
  api.addAvailableEntity(previousSensor);
  for (const e of Object.values(displayEntities)) api.addAvailableEntity(e);
  for (const e of Object.values(smartEntities)) api.addAvailableEntity(e);
  for (const e of Object.values(extraEntities)) api.addAvailableEntity(e);
  for (const e of Object.values(controlEntities)) api.addAvailableEntity(e);
  for (const e of Object.values(awEntities)) api.addAvailableEntity(e);
  for (const e of Object.values(aaEntities)) api.addAvailableEntity(e);
  for (const e of Object.values(irEntities)) api.addAvailableEntity(e);
  for (const e of Object.values(lySwitchEntities)) api.addAvailableEntity(e);
  for (const e of webviewEntities) api.addAvailableEntity(e);
  syncConfiguredEntities();
}

// ---------------------------------------------------------------------------------------------
// Remote Self-Control's web view (Remote firmware 2.14+): a page made for the remote's screen, served by
// this hub (/remote/, web/remote.html): Smart Controls to tap, triggers to switch on and off, the time and the
// battery. Offered only when the remote can show web views: an older remote rejects the whole entity list if
// it contains a web view. Its "Open" command is run by the remote's own screen, so a Smart Control, trigger or
// key can bring the page up on top of whatever is showing.
// ---------------------------------------------------------------------------------------------
function makeWebview(pg) {
  const base = publicBase();
  if (!base) return null;
  return new uc.Entity(pg.id, { en: pg.name }, "webview", {
    attributes: { state: "ON" },
    options: {
      url: `${base}${pg.path}`,
      auth: { type: "bearer", token: panelToken(api.getConfigDirPath()) },
      background_color: "#000000",
      device_api: true,
      reload_interval: 0,
      ...(pg.buttons ? { buttons: pg.buttons } : {})
    }
  });
}
/** Offers the web views once the remote says it can show them (firmware 2.14+); takes them away on older firmware. */
async function checkWebview() {
  if (!core) return;
  let os = "";
  try { os = String((await core.get("/pub/version"))?.os || ""); } catch { return; }
  const can = fwAtLeast(os, "2.14.0") && process.env.UC_SELF_NO_WEBVIEW !== "1";
  if (can === webviewEntities.length > 0 && os === webviewFw) return;
  webviewFw = os;
  webviewEntities = can ? REMOTE_PAGES.map(makeWebview).filter(Boolean) : [];
  log(can ? (webviewEntities.length ? `web views offered (firmware ${os}): ${webviewEntities.map((e) => e.options.url).join(", ")}` : "web views: no address for this hub (set UC_SELF_PUBLIC_URL)") : `firmware ${os}: no web views`);
  registerEntities();
}

/**
 * The remote subscribes to entities once (when they're added to it); the library then keeps its own
 * copy of each. After a save from the builder those copies are the old objects, so swap in the new
 * ones and push their attributes (name of a choice list, options, state), and mark entities that no
 * longer exist as unavailable instead of leaving the remote talking to a stale copy.
 */
function syncConfiguredEntities() {
  const conf = api.getConfiguredEntities?.();
  const avail = api.getAvailableEntities?.();
  if (!conf || !avail) return;
  for (const { entity_id: id } of conf.getStates()) {
    const fresh = avail.getEntity(id);
    if (fresh) {
      if (conf.getEntity(id) !== fresh) {
        conf.removeEntity(id);
        conf.addAvailableEntity(fresh);
        if (fresh.attributes && Object.keys(fresh.attributes).length) conf.updateEntityAttributes(id, { ...fresh.attributes });
      }
    } else {
      conf.updateEntityAttributes(id, { state: "UNAVAILABLE" });
    }
  }
}

// ---------------------------------------------------------------------------
// Controls: "Control" media player (volume rocker + touch slider), "Control: <name>" switches,
// "Control Active" sensor. See controls.js.
// ---------------------------------------------------------------------------

const AREA_CONTROL = "Remote Controls";
const controlEntities = {};
let controls = null;

function publishControl(id, attrs) {
  const e = controlEntities[id];
  if (!e) return;
  const changed = {};
  for (const [k, v] of Object.entries(attrs)) if (JSON.stringify(e.attributes?.[k]) !== JSON.stringify(v)) changed[k] = v;
  if (!Object.keys(changed).length) return;
  if (!api.updateEntityAttributes(id, changed)) Object.assign(e.attributes, changed);
}

function buildControlEntities() {
  for (const k of Object.keys(controlEntities)) delete controlEntities[k];
  const F = uc.MediaPlayerFeatures;
  const v = controls.value;
  controlEntities.control = new uc.MediaPlayer("control", { en: "Control" }, {
    area: AREA_CONTROL,
    features: [F.OnOff, F.Volume, F.VolumeUpDown, F.MuteToggle, F.MediaTitle, F.MediaArtist],
    attributes: { state: "ON", volume: v, muted: false, media_title: "", media_artist: controls.activeText() },
    cmdHandler: traced("control", async (entity, rawCmd, params) => {
      if (!core) return uc.StatusCodes.ServiceUnavailable;
      controls.controlCommand(plainCmd(rawCmd), params || {}).catch((e) => warn("control:", e.message));
      return uc.StatusCodes.Ok;
    })
  });
  // the same level as a light: for a touch slider set to a light, or a home tile with the slider pop-up
  const L = uc.LightFeatures;
  controlEntities.control_level = new uc.Light("control_level", { en: "Control Level" }, {
    area: AREA_CONTROL,
    features: [L.OnOff, L.Toggle, L.Dim],
    attributes: { state: v > 0 ? uc.LightStates.On : uc.LightStates.Off, brightness: Math.round((v / 100) * 255) },
    cmdHandler: traced("control_level", async (entity, rawCmd, rawParams) => {
      if (!core) return uc.StatusCodes.ServiceUnavailable;
      const { cmd, params } = normalizeLight(rawCmd, rawParams || {});
      const to = cmd === "off" ? 0 : params.brightness !== undefined ? (params.brightness / 255) * 100 : cmd === "toggle" && controls.value > 0 ? 0 : Math.max(controls.value, 50);
      controls.controlCommand("volume", { volume: to }).catch((e) => warn("control:", e.message));
      return uc.StatusCodes.Ok;
    })
  });
  controlEntities.control_active = new uc.Sensor("control_active", { en: "Control Active" }, {
    area: AREA_CONTROL,
    attributes: { state: uc.SensorStates.On, value: controls.activeText() }
  });
  for (const c of controls.controls) {
    controlEntities[c.id] = new uc.Switch(c.id, { en: "Control: " + c.name }, {
      area: AREA_CONTROL,
      features: [uc.SwitchFeatures.OnOff, uc.SwitchFeatures.Toggle],
      attributes: { state: controls.active === c.id ? uc.SwitchStates.On : uc.SwitchStates.Off },
      cmdHandler: traced(c.id, async (entity, rawCmd) => {
        if (!core) return uc.StatusCodes.ServiceUnavailable;
        controls.switchCommand(c.id, plainCmd(rawCmd)).catch((e) => warn("control:", e.message));
        return uc.StatusCodes.Ok;
      })
    });
  }
}

// ---------------------------------------------------------------------------
// Virtual sliders and quick menus
// ---------------------------------------------------------------------------

const AREA_SLIDERS = "Remote Sliders & Menus";
const extraEntities = {};


function publishExtra(id, attrs) {
  // a level picture that shows this slider's own value: update it right away
  if (stateIcons?.icons.some((b) => b.entity === "slider:" + id)) stateIcons.refresh(false);
  const e = extraEntities[id];
  if (!e) return;
  const changed = {};
  for (const [k, v] of Object.entries(attrs)) if (JSON.stringify(e.attributes?.[k]) !== JSON.stringify(v)) changed[k] = v;
  if (!Object.keys(changed).length) return;
  if (!api.updateEntityAttributes(id, changed)) Object.assign(e.attributes, changed);
}

function sliderHandler(id) {
  return async (entity, rawCmd, rawParams) => {
    const { cmd, params } = normalizeLight(rawCmd, rawParams || {});
    if (!core) return uc.StatusCodes.ServiceUnavailable;
    try {
      // runs in the background so dragging the slider stays smooth; the latest value wins
      extras.sliderCommand(id, cmd, params.brightness).catch((e) => warn(`slider ${id} failed:`, e.message));
      return uc.StatusCodes.Ok;
    } catch (e) {
      warn(`slider ${id} ${rawCmd} failed:`, e.message);
      return uc.StatusCodes.BadRequest;
    }
  };
}

function menuHandler(id) {
  return async (entity, rawCmd, params) => {
    if (!core) return uc.StatusCodes.ServiceUnavailable;
    try {
      extras.menuCommand(id, plainCmd(rawCmd), params || {}).catch((e) => warn(`menu ${id} failed:`, e.message));
      return uc.StatusCodes.Ok;
    } catch (e) {
      warn(`menu ${id} ${rawCmd} failed:`, e.message);
      return uc.StatusCodes.BadRequest;
    }
  };
}

function buildExtraEntities() {
  for (const k of Object.keys(extraEntities)) delete extraEntities[k];
  const L = uc.LightFeatures;
  for (const s of extras.sliders) {
    extraEntities[s.id] = new uc.Light(s.id, { en: s.name }, {
      area: AREA_SLIDERS,
      features: [L.OnOff, L.Toggle, L.Dim],
      attributes: extras.initialAttrs(s.id),
      cmdHandler: traced(s.id, sliderHandler(s.id))
    });
  }
  for (const m of extras.menus) {
    extraEntities[m.id] = new uc.Select(m.id, { en: m.name }, {
      area: AREA_SLIDERS,
      attributes: extras.initialAttrs(m.id),
      cmdHandler: traced(m.id, menuHandler(m.id))
    });
  }
}

// Tile icons: the remote keeps an entity's icon in its own entity list (PATCH /entities/{id}),
// which exists only once the user has added the entity to the integration.
const appliedIcons = new Map(); // entity id -> icon last set
async function applyTileIcons() {
  if (!core || !extras) return;
  for (const x of [...extras.sliders, ...extras.menus]) {
    if (!x.icon || appliedIcons.get(x.id) === x.icon) continue;
    try {
      await core.patch(`/entities/${encodeURIComponent("self_control.main." + x.id)}`, { icon: x.icon });
      appliedIcons.set(x.id, x.icon);
      log(`tile icon of ${x.name} set to ${x.icon}`);
    } catch (e) {
      if (e.status !== 404) warn(`tile icon of ${x.name}: ${e.message}`);
    }
  }
}

// Quick menus can step through their choices on a physical button: the button is mapped to the
// menu's "select next" command (PATCH /activities/{id}/buttons/{BUTTON}). The menu entity must be
// added to the integration first; it's added to the activity's devices here.
const appliedButtons = new Map(); // menu id -> "activity|button|press" mapped by us
async function applyMenuButtons() {
  if (!core || !extras) return;
  const wanted = new Map(extras.menus.filter((m) => m.button?.activity && m.button?.button).map((m) => [m.id, m.button]));
  // unmap buttons we set earlier that are no longer wanted (only if they still point at the menu)
  for (const [id, key] of appliedButtons) {
    const w = wanted.get(id);
    if (w && `${w.activity}|${w.button}|${w.press}` === key) continue;
    const [act, btn, press] = key.split("|");
    try {
      const list = await core.get(`/activities/${encodeURI(act)}/buttons`);
      const cur = (Array.isArray(list) ? list : []).find((b) => b.button === btn)?.[press];
      if (cur?.entity_id === "self_control.main." + id) await core.request("DELETE", `/activities/${encodeURI(act)}/buttons/${encodeURIComponent(btn)}/${press}`);
    } catch (e) {
      warn(`menu button: unmapping ${btn} failed:`, e.message);
    }
    appliedButtons.delete(id);
  }
  for (const [id, b] of wanted) {
    const key = `${b.activity}|${b.button}|${b.press}`;
    if (appliedButtons.get(id) === key) continue;
    const entity = "self_control.main." + id;
    try {
      const act = await core.get(`/activities/${encodeURI(b.activity)}`);
      const included = (act?.options?.included_entities || []).map((x) => x.entity_id).filter(Boolean);
      if (!included.includes(entity)) await core.patch(`/activities/${encodeURI(b.activity)}`, { options: { entity_ids: [...included, entity] } });
      await core.patch(`/activities/${encodeURI(b.activity)}/buttons/${encodeURIComponent(b.button)}`, { [b.press]: { entity_id: entity, cmd_id: "select.select_next" } });
      appliedButtons.set(id, key);
      extras.errors[id] = null;
      log(`menu ${id}: ${b.button} (${b.press === "long_press" ? "long" : "short"} press) steps through its choices`);
    } catch (e) {
      extras.errors[id] = /does not exist|not found|404/i.test(e.message) ? "add the menu to the integration first, then save it again" : `button: ${e.message}`;
      warn(`menu ${id}: mapping ${b.button} failed:`, e.message);
    }
  }
}

const reservedIds = () => [...LAYOUT.map(([, id]) => id), "previous_activity", "debug", "smart_last_result", ...(smart?.buttons || []).map((b) => b.id)];

function loadRulesText() {
  try {
    return readText(rulesFile);
  } catch {
    return fs.readFileSync(path.join(HERE, "default-rules.json"), "utf8");
  }
}

function initSmart() {
  smart?.varsLater?.flush(); // the old engine's remembered values are on disk before the new one reads them
  rulesFile = path.join(api.getConfigDirPath(), "smart_rules.json");
  smart = new SmartEngine({
    core: () => core,
    self: selfApi,
    varsFile: path.join(api.getConfigDirPath(), "smart_vars.json"),
    report: reportSmart,
    onVarSet: (name, value) => smartLayouts?.varSet(name, value),
    log
  });
  const res = smart.load(loadRulesText());
  if (res.errors.length) {
    warn("smart rules invalid, using defaults:", res.errors.join(" | "));
    smart.load(fs.readFileSync(path.join(HERE, "default-rules.json"), "utf8"));
  }
  log(`smart buttons loaded: ${smart.buttons.map((b) => b.id).join(", ")}`);
  buildSmartEntities();
  registerEntities();
}

// Attribute snapshot for every entity, from the cached /cfg.
function computeStates(c) {
  const out = {};
  const btn = c.button || {};
  const hs = rgbToHs(btn.static_color?.rgb);
  out.backlight = {
    state: (btn.brightness ?? 0) > 0 ? uc.LightStates.On : uc.LightStates.Off,
    brightness: pctTo255(btn.brightness ?? 0),
    hue: hs.hue,
    saturation: hs.saturation
  };
  const disp = c.display || {};
  out.display_brightness = {
    state: (disp.brightness ?? 0) > 1 ? uc.LightStates.On : uc.LightStates.Off,
    brightness: pctTo255(disp.brightness ?? 0)
  };
  for (const [key, def] of Object.entries(SWITCHES)) {
    const v = def.get(c);
    out[key] = { state: v === undefined ? uc.SwitchStates.Unknown : v ? uc.SwitchStates.On : uc.SwitchStates.Off };
  }
  for (const [key, def] of Object.entries(SELECTS)) {
    const v = readSel(def, c);
    const opts = selectOptions(def, v);
    out[key] = {
      state: v === undefined ? uc.SelectStates.Unknown : uc.SelectStates.On,
      options: opts.map((o) => o.label),
      current_option: v === undefined ? "" : def.label(v)
    };
  }
  return out;
}

function setAllUnavailable() {
  for (const e of Object.values(entities)) {
    const attrs = { state: "UNAVAILABLE" };
    if (!api.updateEntityAttributes(e.id, attrs)) Object.assign(e.attributes, attrs);
  }
}

// Push changed attributes. Configured (subscribed) entities emit entity_change;
// the others just get their stored attributes updated for later get_entity_states.
function publishStates() {
  if (!cache) return;
  const states = computeStates(cache);
  if ((cache.button?.brightness ?? 0) > 0) lastBacklight = cache.button.brightness;
  if ((cache.display?.brightness ?? 0) > MIN_SCREEN) lastDisplay = cache.display.brightness;
  for (const [id, attrs] of Object.entries(states)) {
    const e = Object.values(entities).find((x) => x.id === id);
    if (!e) continue;
    const changed = {};
    for (const [k, v] of Object.entries(attrs)) {
      if (JSON.stringify(e.attributes?.[k]) !== JSON.stringify(v)) changed[k] = v;
    }
    if (Object.keys(changed).length === 0) continue;
    if (!api.updateEntityAttributes(id, changed)) Object.assign(e.attributes, changed);
  }
}

// ---------------------------------------------------------------------------
// Polling the remote's settings
// ---------------------------------------------------------------------------

let refreshTimer = null;
let stats = null;
/** Statistics: which activities are on, the screen and the battery, once per settings poll (about every 20 s). */
async function statsTick() {
  if (!stats?.cfg.on || !core || standby) return;
  const acts = [];
  for (let page = 1; page <= 20; page++) {
    const part = await core.get(`/activities?limit=100&page=${page}`);
    if (!Array.isArray(part) || !part.length) break;
    acts.push(...part);
    if (part.length < 100) break;
  }
  let screen = "unknown";
  try { const p = await core.get("/system/power"); const m = String(p?.power_mode || p?.mode || "").toUpperCase(); if (m) screen = m === "NORMAL" ? "on" : "off"; } catch {}
  const apps = new Map();
  for (const a of acts) {
    if (!/^(ON|RUNNING|COMPLETED)$/i.test(String(a.attributes?.state ?? a.state ?? ""))) continue;
    try { const app = await appInUse(a.entity_id); if (app) apps.set(a.entity_id, app); } catch {}
  }
  stats.tick(Date.now(), acts, screen, battery, apps);
}
// Which app an activity shows: the "source" of one of its players (a SHIELD or Roku says "Netflix",
// "YouTube"…), skipping TV inputs (HDMI 2…) and receivers' inputs. Players per activity are cached.
const activityPlayers = new Map(); // activity id -> { at, ids: [media player entity ids] }
const INPUT_RE = /^(hdmi|tv$|tv\s|av\s?\d*$|component|composite|usb|input|displayport|dp\s?\d*$|optical|coax|aux|phono|tuner|cbl\/sat|antenna)/i;
async function appInUse(activityId) {
  let c = activityPlayers.get(activityId);
  if (!c || Date.now() - c.at > 10 * 60e3) {
    const a = await core.get(`/activities/${encodeURI(activityId)}`);
    const inc = a?.options?.included_entities || [];
    c = { at: Date.now(), ids: inc.filter((e) => (e.entity_type || e.type) === "media_player").map((e) => e.entity_id || e.id).filter(Boolean) };
    activityPlayers.set(activityId, c);
  }
  let fallback = null;
  for (const id of c.ids) {
    let e;
    try { e = await core.get(`/entities/${encodeURI(id)}`); } catch { continue; }
    const at = e?.attributes || {}, st = String(at.state || "").toUpperCase();
    if (!at.source || st === "OFF" || st === "UNAVAILABLE" || st === "STANDBY") continue;
    if (/receiver|speaker/i.test(String(e.device_class || "")) || INPUT_RE.test(String(at.source))) continue;
    if (st === "PLAYING" || st === "PAUSED" || st === "BUFFERING") return String(at.source);
    fallback = fallback || String(at.source);
  }
  return fallback;
}

async function refresh() {
  if (!core) return false;
  try {
    const next = await core.get("/cfg");
    try { battery = readBattery(await core.get("/system/power/battery")) || battery; } catch (e) { if (!battery) warn("battery: couldn't read it:", e.message); }
    if (battery) next.battery = battery;
    cache = next; // swapped in whole, so readers never see the settings without the battery
    publishStates();
    statsTick().catch((e) => warn("statistics:", e.message));
    controls?.refresh().catch(() => {});
    await api.setDeviceState(uc.DeviceStates.Connected);
    return true;
  } catch (e) {
    warn("reading settings failed:", e.message);
    setAllUnavailable();
    await api.setDeviceState(uc.DeviceStates.Error);
    return false;
  }
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 400);
}

const CONTROL_NAMES_ALL = {};
let deviceStates = null;
const SETTING_LABELS = {
  "display.brightness": "Display brightness (0–100)",
  "display.auto_brightness": "Display auto brightness",
  "button.brightness": "Button backlight level (0–100)",
  "button.auto_brightness": "Button backlight auto",
  "sound.enabled": "Sound effects on",
  "sound.volume": "Sound effects volume (0–100)",
  "haptic.enabled": "Haptic feedback on",
  "power_saving.display_off_sec": "Display timeout (seconds)",
  "power_saving.standby_sec": "Sleep timeout (seconds, 0 = never)",
  "power_saving.wakeup_sensitivity": "Wake sensitivity (0–3)",
  "battery.level": "Battery level (%)",
  "battery.charging": "Battery charging",
  "battery.on_charger": "On the charger",
  "battery.status": "Battery status (CHARGING, DISCHARGING, FULL…)"
};
/** The remote's battery, read with the settings (GET /system/power/battery). */
let battery = null;
function readBattery(b) {
  if (!b || typeof b !== "object") return null;
  const level = Number(b.capacity ?? b.percent ?? b.level);
  if (!Number.isFinite(level)) return null;
  const status = typeof b.status === "string" ? b.status.toUpperCase() : "";
  const onCharger = typeof b.power_supply === "boolean" ? b.power_supply : typeof b.on_charger === "boolean" ? b.on_charger : status === "CHARGING" || status === "FULL";
  return { level: Math.round(level), charging: status === "CHARGING", on_charger: onCharger, status: status || (onCharger ? "CHARGING" : "DISCHARGING") };
}
/** The remote's own state for the builder's device states panel: settings + this integration's controls. */
function remoteState() {
  const attributes = {}, labels = {};
  for (const [k, label] of Object.entries(SETTING_LABELS)) {
    const [sec, key] = k.split(".");
    const v = cache?.[sec]?.[key];
    if (v !== undefined) { attributes[k] = v; labels[k] = label; }
  }
  for (const id of [...Object.keys(SELECTS), ...Object.keys(SWITCHES)]) {
    try {
      const v = selfApi.control(id);
      if (v !== undefined && v !== null) { attributes["control:" + id] = v; labels["control:" + id] = CONTROL_NAMES_ALL[id] || id; }
    } catch {}
  }
  return { attributes, labels };
}
let statesPolledAt = 0;
let activitiesPolledAt = 0; // last full read of /activities by the ↩ tracker (0 = read on the next tick)
let pagesCheckedAt = 0;
let launchersCheckedAt = 0;
function startPolling() {
  stopPolling();
  if (!core || !connected || standby) return;
  activitiesPolledAt = 0; // read the activities once after waking up
  refresh();
  syncCoreEvents();
  pollTimer = setInterval(refresh, POLL_MS);
  returnTimer = setInterval(() => {
    if (returnTracker?.enabled && (!eventsLive() || Date.now() - activitiesPolledAt >= RETURN_SAFETY_MS)) {
      activitiesPolledAt = Date.now();
      returnTracker.poll().then(updatePreviousSensor).catch((e) => { activitiesPolledAt = 0; warn("return: reading activities failed:", e.message); });
    }
    if (stateIcons?.enabled) stateIcons.refresh(false);
    if (extras?.enabled) extras.refresh();
    if (deviceStates?.watched.length && Date.now() - statesPolledAt > 5000) { statesPolledAt = Date.now(); deviceStates.poll().catch(() => {}); }
    if (pageJumper?.starts.length && Date.now() - pagesCheckedAt > 5000) { pagesCheckedAt = Date.now(); pageJumper.refresh().catch((e) => warn("pages:", e.message)); }
    if (launchers?.launchers.length && Date.now() - launchersCheckedAt > 5000) { launchersCheckedAt = Date.now(); launchers.check().catch((e) => warn("launcher:", e.message)); }
  }, RETURN_POLL_MS);
}

/**
 * "Remove everything" (builder, before uninstalling): puts back what the integration changed on the remote.
 * Smart controls, sliders, quick menus and Controls stay defined (they don't change your pages); a backup
 * restores the rest. Optionally deletes the pictures it uploaded and its API key (last: after that it has no
 * access to the remote any more).
 */
async function cleanupAll({ pictures = false, revoke = false } = {}) {
  if (!core) throw new Error("The integration isn't connected to the remote.");
  const done = [], problems = [];
  const step = async (label, fn) => {
    try { const r = await fn(); if (Array.isArray(r)) for (const x of r) (/^problem/.test(x) ? problems : done).push(x); else if (r) done.push(r); }
    catch (e) { problems.push(`${label}: ${e.message}`); }
  };
  stopPolling(); // nothing may write in between
  coreEvents?.stop();
  await step("state icons", async () => { const n = stateIcons.icons.length; const r = await stateIcons.replace([]); if (r.errors?.length) throw new Error(r.errors.join("; ")); return n ? `${n} state icon(s) / level picture(s) removed, buttons back to their own look` : null; });
  await step("launchers", () => launchers.removeAll());
  await step("↩ buttons", () => returnTracker.removeAll());
  await step("page orders", () => pageJumper.restoreAll());
  await step("Controls", async () => {
    const had = Object.keys(controls.borrowed).length || (controls.active ? 1 : 0);
    await controls.deactivate("off (clean-up)"); await controls.recover();
    if (Object.keys(controls.borrowed).length) return "problem: a volume rocker could not be given back";
    return had ? "Control turned off, volume rockers back to normal" : null;
  });
  await step("quick menu buttons", async () => {
    const out = [];
    for (const m of extras.menus.filter((x) => x.button?.activity && x.button?.button)) {
      const b = m.button, enc = encodeURI(b.activity);
      const list = await core.get(`/activities/${enc}/buttons`);
      const cur = (Array.isArray(list) ? list : []).find((x) => x.button === b.button)?.[b.press || "short_press"];
      if (cur?.entity_id === "self_control.main." + m.id) { await core.request("DELETE", `/activities/${enc}/buttons/${encodeURIComponent(b.button)}/${b.press || "short_press"}`); out.push(`${b.button} unmapped from quick menu ${m.name}`); }
    }
    if (out.length) { extras.replace({ ...extras.config, menus: extras.menus.map(({ button, ...m }) => m) }); appliedButtons.clear(); }
    return out;
  });
  if (pictures) await step("pictures", async () => {
    let n = 0;
    for (let page = 1; page <= 50; page++) {
      const part = await core.get(`/resources/Icon?limit=100&page=${page}`);
      const list = Array.isArray(part) ? part : [];
      for (const r of list) {
        const id = r.id || r.resource_id || r.name;
        if (!/^(lv|si|ret)_/.test(String(id || ""))) continue;
        try { await core.request("DELETE", `/resources/Icon/${encodeURIComponent(id)}`); n++; } catch {}
      }
      if (list.length < 100) break;
    }
    return `${n} picture(s) deleted (level pictures, state icon and ↩ pictures; tile icons are kept, your tiles use them)`;
  });
  log(`clean-up: ${done.join("; ") || "nothing to do"}${problems.length ? " | problems: " + problems.join("; ") : ""}`);
  if (revoke) {
    try {
      const keys = await core.get("/auth/api_keys");
      const ours = (Array.isArray(keys) ? keys : []).filter((k) => /^Self-Control/.test(k.name || ""));
      for (const k of ours) await core.request("DELETE", `/auth/api_keys/${encodeURIComponent(k.key_id || k.id)}`);
      done.push(`${ours.length} API key(s) of the integration removed: it no longer has access to the remote (run its setup again to use it)`);
      config = null;
      saveConfig({});
      core = null;
    } catch (e) {
      problems.push(`API key: ${e.message}`);
    }
  } else startPolling();
  return { done, problems };
}

// The remote's own events: which activity was opened (also one already on), for ↩ and page jumps.
let coreEvents = null;
const eventsLive = () => coreEvents?.state === "connected";
let pageJumper = null;
let launchers = null;
let triggers = null;
let screenActivity; // activity on screen per the events (undefined = not known yet, null = none)
const onScreen = () => (screenActivity === undefined ? returnTracker?.current || null : screenActivity);
function syncCoreEvents() {
  // always on while connected: besides the features below, the events keep the device values the
  // integration reads current, so it seldom has to ask the remote (see CoreClient)
  // While the remote sleeps they stay on only if a trigger is switched on: a device changing while
  // nobody holds the remote (the TV turned off with its own remote) is exactly what triggers are for.
  const want = !!(core && connected && config?.apiKey && (!standby || triggers?.triggers.some((t) => t.on)));
  if (want) {
    if (!coreEvents) coreEvents = new CoreEvents({ address: config.address, apiKey: config.apiKey, log, warn,
      onChange: (id, attrs) => { core?.entityEvent(id, attrs); triggers?.event(id, attrs); },
      onOpen: () => { activitiesPolledAt = 0; core?.clearEntities(); triggers?.reconnected().catch((e) => warn("triggers:", e.message)); },
      onEntity: (id, attrs) => { displayEntityEvent(id, attrs); autoWidgets?.event(id, attrs); smartLayouts?.event(id); },
      onActivity: (id) => {
        screenActivity = id;
        smartLayouts?.activityOn(id);
        displays?.activityStarted(id);
        returnTracker.opened(id).catch((e) => warn("return:", e.message));
        pageJumper?.opened(id).catch((e) => warn("pages:", e.message));
        launchers?.opened().catch((e) => warn("launcher:", e.message));
      },
      onOwnActivity: () => { activitiesPolledAt = 0; }, // read the list on the next tick: was it opened too?
      onActivityOff: (id) => {
        if (onScreen() === id) screenActivity = null;
        returnTracker?.stopped(id);
        smartLayouts?.activityOff(id);
        pageJumper?.settle(id).catch((e) => warn("pages:", e.message));
      } });
    coreEvents.start();
  } else coreEvents?.stop();
}

function stopPolling() {
  syncCoreEvents(); // stops the events, unless triggers need them while the remote sleeps
  if (pollTimer) clearInterval(pollTimer);
  if (returnTimer) clearInterval(returnTimer);
  pollTimer = null;
  returnTimer = null;
}

// ---------------------------------------------------------------------------
// Setup flow
// ---------------------------------------------------------------------------

// Setup flow state (one setup session at a time).
let setupStage = "pin"; // "menu" | "pin" | "rules" | "tile" | "return" | "backup" | "restore" | "restored"

const menuPage = () => [
  // Integration Manager's backup step picks the first item of a dropdown called "choice"
  {
    id: "choice",
    label: { en: "Settings of" },
    field: { dropdown: { value: "self_control", items: [{ id: "self_control", label: { en: "This remote" } }] } }
  },
  {
    id: "builder",
    label: { en: "Smart Controls builder" },
    field: {
      label: {
        value: {
          en: "Build and test Smart Controls in a browser on your network:\n\n" + builderUrls(BUILDER_PORT).map((u) => "- " + u).join("\n") + "\n\nLog in with the web-configurator PIN."
        }
      }
    }
  },
  {
    id: "action",
    label: { en: "What do you want to change?" },
    field: {
      dropdown: {
        value: "rules",
        items: [
          { id: "rules", label: { en: "Edit Smart Controls (text)" } },
          { id: "return", label: { en: "Return to previous activity: set up the ↩ button" } },
          { id: "tile", label: { en: "Add the Last Result tile to an activity" } },
          { id: "reset_rules", label: { en: "Remove all Smart Controls" } },
          { id: "backup", label: { en: "Back up settings (as text to copy)" } },
          { id: "restore", label: { en: "Restore settings from a backup" } },
          { id: "pin", label: { en: "Reconnect with the web-configurator PIN" } },
          { id: "done", label: { en: "Nothing, close" } }
        ]
      }
    }
  }
];

async function returnPage(errors) {
  const page = [];
  if (errors && errors.length) page.push({ id: "errors", label: { en: "Not done" }, field: { label: { value: { en: errors.map((e) => "- " + e).join("\n") } } } });
  let acts = [];
  try {
    acts = await listActivities(core);
  } catch (e) {
    page.push({ id: "errors2", label: { en: "Couldn't read the activities" }, field: { label: { value: { en: e.message } } } });
  }
  page.push({
    id: "help",
    label: { en: "Return to previous activity" },
    field: {
      label: {
        value: {
          en:
            "The integration watches which activity you start (whether or not the old one turns off) and keeps a **↩** button in the activities you tick pointed at the activity you used before. Pressing it opens that activity.\n\n" +
            "- **On screen:** a text button \"↩ <previous activity>\" or a back-arrow icon is added to the first free spot of each activity's first page. Move it anywhere you like; any text button starting with ↩ is kept up to date. If a page has no free spot, it's left as it is (no rows are added).\n" +
            "- **Physical button:** replaces what that button does in the ticked activities (short or long press).\n" +
            "- The previous activity is added to each ticked activity's devices automatically.\n\nUntick every activity to turn this off."
        }
      }
    }
  });
  const hosts = new Set(returnTracker.cfg.hosts);
  acts.slice(0, 30).forEach((a, i) => page.push({ id: "host_" + i, label: { en: a.name }, field: { checkbox: { value: hosts.has(a.id) } } }));
  page.push({
    id: "screen",
    label: { en: "On-screen button" },
    field: { dropdown: { value: returnTracker.cfg.screen || "text", items: [
      { id: "text", label: { en: `Text button "↩ <previous activity>"` } },
      { id: "icon", label: { en: "Back-arrow icon button" } },
      { id: "none", label: { en: "None" } }
    ] } }
  });
  const btns = acts.length ? await returnTracker.buttonsOf(acts[0].id) : [];
  page.push({
    id: "button",
    label: { en: "Physical button" },
    field: { dropdown: { value: returnTracker.cfg.button || "NONE", items: [{ id: "NONE", label: { en: "None" } }, ...btns.map((b) => ({ id: b, label: { en: b.replace(/_/g, " ").toLowerCase().replace(/^./, (c) => c.toUpperCase()) } }))] } }
  });
  page.push({
    id: "scope",
    label: { en: "Use the physical button" },
    field: { dropdown: { value: returnTracker.cfg.buttonScope || "all", items: [
      { id: "all", label: { en: "In every ticked activity" } },
      { id: "nofit", label: { en: "Only where the on-screen button doesn't fit" } }
    ] } }
  });
  page.push({
    id: "press",
    label: { en: "Physical button press" },
    field: { dropdown: { value: returnTracker.cfg.press || "short_press", items: [
      { id: "short_press", label: { en: "Short press" } },
      { id: "long_press", label: { en: "Long press" } }
    ] } }
  });
  return new uc.RequestUserInput({ en: "Return to previous activity" }, page);
}

async function tilePage(errors) {
  const page = [];
  if (errors && errors.length) {
    page.push({ id: "errors", label: { en: "Not done" }, field: { label: { value: { en: errors.map((e) => "- " + e).join("\n") } } } });
  }
  let acts = [];
  try {
    acts = await listActivities(core);
  } catch (e) {
    page.push({ id: "errors2", label: { en: "Couldn't read the activities" }, field: { label: { value: { en: e.message } } } });
  }
  page.push({
    id: "help",
    label: { en: "Last Result tile" },
    field: {
      label: {
        value: {
          en: `Adds a page called **${PAGE_NAME}** to the activity you pick, with the **Smart Controls: Last Result** tile at the top. The web configurator can't add this tile itself. Running this again for the same activity replaces that page. Only entities already added to this integration can be placed.`
        }
      }
    }
  });
  if (acts.length) {
    page.push({ id: "activity", label: { en: "Activity" }, field: { dropdown: { value: acts[0].id, items: acts.map((a) => ({ id: a.id, label: { en: a.name } })) } } });
  } else {
    page.push({ id: "noact", label: { en: "No activities" }, field: { label: { value: { en: "Create an activity first, then run this again." } } } });
  }
  page.push({ id: "buttons", label: { en: "Also add the Smart Control buttons to the page" }, field: { checkbox: { value: true } } });
  return new uc.RequestUserInput({ en: "Add the Last Result tile" }, page);
}

// ---- backup / restore as text (also Integration Manager's "Backup Config") ----
async function backupPage() {
  const b = await webServer.selfBackup.make(false);
  const n = (b.picturesOnRemote || []).length;
  return new uc.RequestUserInput({ en: "Back up settings" }, [
    {
      id: "info",
      label: { en: "Your settings" },
      field: { label: { value: { en: "Smart Controls, quick menus and sliders, state icons, ↩ buttons, Controls, start pages, launchers and the Page Editor's app links. Copy the text and keep it, or let Integration Manager keep it. To put it back: Reconfigure → Restore settings from a backup." + (n ? `\n\nThe ${n} custom picture${n === 1 ? "" : "s"} these use stay on the remote and aren't in this text; the builder's Backup file includes them.` : "") } } }
    },
    { id: "backup_data", label: { en: "Backup" }, field: { textarea: { value: JSON.stringify(b) } } }
  ]);
}
function restorePage(errors) {
  const page = [];
  if (errors && errors.length) page.push({ id: "errors", label: { en: "Not restored" }, field: { label: { value: { en: errors.map((e) => "- " + e).join("\n") } } } });
  page.push({ id: "info", label: { en: "Restore settings" }, field: { label: { value: { en: "Paste a backup made with \"Back up settings\", Integration Manager or the builder's Backup. Everything in it replaces what's set up now." } } } });
  page.push({ id: "backup_data", label: { en: "Backup" }, field: { textarea: { value: "" } } });
  return new uc.RequestUserInput({ en: "Restore settings" }, page);
}
async function restoreFromText(text) {
  let b;
  try { b = JSON.parse(String(text || "").trim()); } catch { return { errors: ["That isn't backup text (not valid JSON)."] }; }
  const bad = checkBackup(b);
  if (bad) return { errors: [bad] };
  return await webServer.selfBackup.restore(b);
}

async function setupHandler(msg) {
  if (msg instanceof uc.DriverSetupRequest) {
    log("setup started", msg.reconfigure ? "(reconfigure)" : "");
    if (msg.reconfigure && config?.apiKey) {
      setupStage = "menu";
      return new uc.RequestUserInput({ en: "Remote Self-Control" }, menuPage());
    }
    setupStage = "pin";
    return new uc.RequestUserInput({ en: "Connect to this remote" }, PIN_PAGE);
  }
  if (msg instanceof uc.UserDataResponse) {
    const v = msg.inputValues || {};
    if (setupStage === "menu") {
      if (v.action === "pin") {
        setupStage = "pin";
        return new uc.RequestUserInput({ en: "Connect to this remote" }, PIN_PAGE);
      }
      if (v.action === "done") return new uc.SetupComplete();
      if (v.action === "backup") {
        try {
          setupStage = "backup";
          return await backupPage();
        } catch (e) {
          warn("backup failed:", e.message);
          return new uc.SetupError(uc.IntegrationSetupError.Other);
        }
      }
      if (v.action === "restore") {
        setupStage = "restore";
        return restorePage();
      }
      if (v.action === "return") {
        setupStage = "return";
        return await returnPage();
      }
      if (v.action === "tile") {
        setupStage = "tile";
        return await tilePage();
      }
      if (v.action === "reset_rules") {
        try {
          removeFile(rulesFile);
        } catch {}
        smart?.varsLater?.flush();
        writeText(path.join(api.getConfigDirPath(), "smart_vars.json"), "{}");
        initSmart();
        log("smart buttons reset to defaults");
        return new uc.SetupComplete();
      }
      setupStage = "rules";
      return new uc.RequestUserInput({ en: "Edit Smart Controls" }, rulesPage(prettyRules(loadRulesText()), [], builderUrls(BUILDER_PORT)[0]));
    }
    if (setupStage === "backup" || setupStage === "restored") return new uc.SetupComplete();
    if (setupStage === "restore") {
      const r = await restoreFromText(v.backup_data);
      if (!r.done?.length) return restorePage(r.errors?.length ? r.errors : ["Nothing to restore in that backup."]);
      setupStage = "restored";
      const lines = [`Restored: ${r.done.join(", ")}.`, ...(r.errors || []).map((e) => "Problem: " + e), ...(r.warnings || []).map((w) => "Note: " + w)];
      return new uc.RequestUserInput({ en: "Settings restored" }, [{ id: "result", label: { en: "Done" }, field: { label: { value: { en: lines.join("\n") } } } }]);
    }
    if (setupStage === "return") {
      const acts = await listActivities(core).catch(() => []);
      const hosts = acts.filter((a, i) => String(v["host_" + i]) === "true").map((a) => a.id);
      const screen = ["text", "icon", "none"].includes(v.screen) ? v.screen : "text";
      const button = /^[A-Z0-9_]{1,20}$/.test(String(v.button || "")) ? String(v.button) : "NONE";
      const press = v.press === "long_press" ? "long_press" : "short_press";
      const buttonScope = v.scope === "nofit" ? "nofit" : "all";
      if (!hosts.length) {
        returnTracker.cfg.hosts = [];
        returnTracker.save();
        log("return: turned off (no activities chosen)");
        return new uc.SetupComplete();
      }
      if (screen === "none" && button === "NONE") return await returnPage(["Choose an on-screen button, a physical button, or both."]);
      try {
        await returnTracker.configure({ hosts, screen, button, press, buttonScope });
        log(`return: on for ${hosts.map((h) => returnTracker.nameOf(h)).join(", ")}; screen ${screen}; button ${button} ${press}`);
        startPolling();
        return new uc.SetupComplete();
      } catch (e) {
        warn("return setup failed:", e.message);
        return await returnPage([e.message]);
      }
    }
    if (setupStage === "tile") {
      const activityId = String(v.activity || "");
      const withButtons = String(v.buttons ?? "true") === "true";
      if (!activityId) return await tilePage(["Pick an activity."]);
      try {
        const r = await addTile(core, { activityId, withButtons, driverId: "self_control", sensorKey: "smart_last_result", smartIds: (smart?.buttons || []).map((b) => b.id) });
        log(`tile: ${r.replaced ? "updated" : "added"} page "${PAGE_NAME}" in ${r.activity}` + (r.buttons.length ? ` with ${r.buttons.join(", ")}` : "") + (r.missing.length ? `; not added to the integration yet: ${r.missing.join(", ")}` : ""));
        return new uc.SetupComplete();
      } catch (e) {
        warn("tile failed:", e.message);
        return await tilePage([e.message]);
      }
    }
    if (setupStage === "rules") {
      const text = String(v.rules || "");
      const res = validateRules(text, selfApi.keys);
      if (res.errors.length) {
        warn("smart rules rejected:", res.errors.join(" | "));
        return new uc.RequestUserInput({ en: "Edit Smart Controls" }, rulesPage(text, res.errors, builderUrls(BUILDER_PORT)[0]));
      }
      writeText(rulesFile, JSON.stringify(JSON.parse(text), null, 2));
      initSmart();
      log("smart buttons saved");
      return new uc.SetupComplete();
    }
    return await pinSetup(v);
  }
  if (msg instanceof uc.AbortDriverSetup) {
    log("setup aborted:", msg.error);
  }
  return new uc.SetupError();
}

async function pinSetup(v) {
  {
    const pin = String(v.pin || "").trim();
    const address = String(v.address || "127.0.0.1").trim() || "127.0.0.1";
    if (!pin) {
      warn("setup: no PIN entered");
      return new uc.SetupError(uc.IntegrationSetupError.AuthorizationError);
    }
    const setupClient = new CoreClient(address, { pin });
    try {
      await setupClient.get("/pub/version");
    } catch (e) {
      warn("setup: remote API not reachable at", address, "-", e.message);
      return new uc.SetupError(uc.IntegrationSetupError.ConnectionRefused);
    }
    let apiKey;
    try {
      const stamp = new Date().toISOString().slice(0, 19).replace("T", " ");
      apiKey = await setupClient.createApiKey(`Self-Control ${stamp}`);
    } catch (e) {
      warn("setup: creating the API key failed:", e.message);
      return new uc.SetupError(
        e.kind === "unauthorized" ? uc.IntegrationSetupError.AuthorizationError : uc.IntegrationSetupError.Other
      );
    }
    const client = new CoreClient(address, { apiKey });
    try {
      cache = await client.get("/cfg");
      if (battery) cache.battery = battery;
    } catch (e) {
      warn("setup: the new API key does not work:", e.message);
      return new uc.SetupError(uc.IntegrationSetupError.AuthorizationError);
    }
    config = { address, apiKey };
    saveConfig(config);
    core = client;
    core.live = eventsLive;
    coreEvents?.stop(); coreEvents = null; // reconnect the events with the new key
    publishStates();
    controls.recover().catch((e) => warn("control:", e.message));
    log("setup complete, API key stored");
    return new uc.SetupComplete();
  }
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

api.on(uc.Events.Connect, async () => {
  connected = true;
  if (!core) {
    await api.setDeviceState(uc.DeviceStates.Disconnected);
    return;
  }
  checkWebview().catch((e) => warn("web view:", e.message));
  startPolling();
});

api.on(uc.Events.Disconnect, async () => {
  connected = false;
  stats?.pause();
  stopPolling();
});

api.on(uc.Events.EnterStandby, async () => {
  standby = true;
  stats?.pause();
  stopPolling();
});

api.on(uc.Events.ExitStandby, async () => {
  standby = false;
  // kept on while the remote slept (a trigger is on)? Its connection may have died with the remote's Wi-Fi
  // without either side noticing: connect again, and read the activities every 2 s until the events are back.
  if (coreEvents?.state === "connected") coreEvents.restart();
  startPolling();
});

api.on(uc.Events.SubscribeEntities, async (ids) => {
  log("subscribed:", ids.join(", "));
  // configured entities share objects with the available ones, so states are current;
  // refresh once more so the remote gets fresh values right away.
  if (core) scheduleRefresh();
  applyTileIcons();
  applyMenuButtons();
});

createEntities();
const driverJson = fs.existsSync(path.join(HERE, "driver.json")) ? path.join(HERE, "driver.json") : path.join(HERE, "..", "driver.json");
api.init(driverJson, setupHandler);
cfgFile = path.join(api.getConfigDirPath(), "self_control.json");
stateIcons = new StateIcons({ getCore: () => core, file: path.join(api.getConfigDirPath(), "state_icons.json"), log, warn });
// a slider's own value for level pictures of sliders that don't read the device ("slider:<id>")
stateIcons.local = (entity) => {
  if (!String(entity).startsWith("slider:")) return null;
  const v = extras?.values?.[entity.slice(7)];
  return { value: typeof v === "number" ? v : null, state: "ON" };
};
returnTracker = new ReturnTracker({ getCore: () => core, file: path.join(api.getConfigDirPath(), "return.json"), log, warn, onChange: updatePreviousSensor });
updatePreviousSensor();
stats = new Stats({ file: path.join(api.getConfigDirPath(), "statistics.json"), log, warn, originalOf: (id) => returnTracker.alias.originalOf(id) });
for (const sig of ["SIGTERM", "SIGINT"]) process.once(sig, () => { stats?.pause(); process.exit(0); });
extras = new Extras({ getCore: () => core, engine: () => smart, file: path.join(api.getConfigDirPath(), "sliders_menus.json"), publish: publishExtra, log, warn });
buildExtraEntities();
controls = new Controls({
  getCore: () => core,
  extras: () => extras,
  cache: () => cache,
  patchSection,
  publish: publishControl,
  file: path.join(api.getConfigDirPath(), "controls.json"),
  log,
  warn
});
buildControlEntities();
displays = new Displays({
  file: path.join(api.getConfigDirPath(), "displays.json"),
  value: displayValue,
  controlOn: (id) => !!controls?.active && (!id || controls.active === id),
  publish: publishDisplay,
  log,
  warn
});
buildDisplayEntities();
displays.start(250);
setInterval(() => { readDisplayDevices().catch((e) => warn("displays:", e.message)); }, 1000);
autoWidgets = new AutoWidgets({ getCore: () => core, test: (c, cache) => smart.test(c, cache), publish: publishAutoWidget, ownId: (id) => `${OWN_PREFIX}.${id}`, instance: OWN_PREFIX,
  file: path.join(api.getConfigDirPath(), "autowidgets.json"), log, warn });
buildAutoWidgetEntities();
setInterval(() => { if (!standby && core && smart) autoWidgets.refresh(); }, 1000);
smartLayouts = new SmartLayouts({ getCore: () => core, test: (c, cache) => smart.test(c, cache), runSteps: (label, steps) => smart.runSteps(label, steps), onScreen, file: path.join(api.getConfigDirPath(), "layouts.json"),
  canBg: () => fwAtLeast(webviewFw, "2.14.0"),
  busy: (act) => (autoWidgets.bases[act] ? "the default activity has Auto Widget spots, which rewrite its page too; remove them or pick another activity" : null), prefix: OWN_PREFIX + ".",
  // back to automatic after a "then back to automatic" pick: the Smart Layout's Memory value says so too
  onAuto: (set) => { if (set.cfg.var && smart && smart.vars[set.cfg.var] !== "auto") { smart.vars[set.cfg.var] = "auto"; smart.saveVars(); } },
  log, warn });
setInterval(() => { if (!standby && core && smart && smartLayouts.enabled) smartLayouts.refresh(); }, 1000);
buildLayoutSwitches(); // (registered with the rest)
remotePages = new RemotePages({ getCore: () => core, onScreen: () => onScreen(), android: null, smart: () => smart, dataDir: api.getConfigDirPath(), entityPrefix: OWN_PREFIX + ".", log });
androidApps = new AndroidApps({ dir: api.getConfigDirPath(), picUrl: (dev, pkg) => (publicBase() ? `${publicBase()}/aa/pic/${encodeURIComponent(dev)}/${encodeURIComponent(pkg)}` : ""), onChange: publishAndroid, log, warn });
remotePages.android = androidApps; // the Keyboard page types into these TVs
buildAndroidEntities();
irDevices = new IrDevices({ file: path.join(api.getConfigDirPath(), "ir_devices.json"), getCore: () => core, prefix: OWN_PREFIX + ".", onChange: publishIr,
  setVar: (name, value) => { if (smart && smart.vars[name] !== value) { smart.vars[name] = value; smart.saveVars(); } }, log, warn });
buildIrEntities();
// each TV's app in front, what's playing (play/pause, title), screen and volume while the remote is
// awake (one adb shell call per TV; only changes are sent to the remote, so Triggers see play/pause quickly)
let aaPolling = false, aaTick = 0;
// (while the remote sleeps, only if a trigger is switched on: one may wait for the TV to play or pause)
// every second: what's playing and the screen; every 5 s: also the app in front and the volume
setInterval(() => { if (connected && !aaPolling && (!standby || triggers?.triggers.some((t) => t.on))) { aaPolling = true; androidApps.poll({ quick: aaTick++ % 5 !== 0 }).catch(() => {}).finally(() => { aaPolling = false; }); } }, 1000);
deviceStates = new DeviceStates({ getCore: () => core, file: path.join(api.getConfigDirPath(), "states_seen.json"), remote: remoteState, log, warn });
initSmart();
// Triggers: "when a device changes, do these steps" (run by the smart engine)
triggers = new Triggers({ smart: () => smart, getCore: () => core, file: path.join(api.getConfigDirPath(), "triggers.json"), log, warn });
pageJumper = new PageJumper({ getCore: () => core, onScreen, test: (c) => smart.test(c, new Map()), file: path.join(api.getConfigDirPath(), "pages.json"), log, warn });
// Smart launchers: activity copies that also start an app; the rest of the integration treats a copy as
// its original activity.
launchers = new Launchers({
  getCore: () => core, onScreen, test: (c) => smart.test(c, new Map()), file: path.join(api.getConfigDirPath(), "launchers.json"), log, warn,
  hooks: {
    // parts of a page other features change all the time: not a reason to update the copies
    normItem: (activity, it) => {
      if (isReturnItem(it, returnTracker.customIcons())) return { ret: true, location: it.location, size: it.size };
      const loc = it.location || {};
      const iconSpot = stateIcons.icons.some((b) => b.activity === activity && spotsOf(b).some((sp) => sp.location?.x === loc.x && sp.location?.y === loc.y));
      if (iconSpot) { const { icon, text, ...rest } = it; return rest; }
      return it;
    },
    managedButtons: (activity) => {
      const out = new Set();
      if (returnTracker.cfg.hosts.includes(activity)) { const b = returnTracker.optsFor(activity).button; if (b && b !== "NONE") out.add(b); }
      if (controls.borrowed[activity]) { out.add("VOLUME_UP"); out.add("VOLUME_DOWN"); }
      for (const m of extras.menus) if (m.button?.activity === activity && m.button?.button) out.add(m.button.button);
      return out;
    },
    // a borrowed volume rocker is copied as the user's own mapping
    buttonOverride: (activity, button) => (controls.borrowed[activity] && button in controls.borrowed[activity] ? controls.borrowed[activity][button] : undefined),
    ownOrder: (activity) => pageJumper.saved[activity] || null,
    copyChanged: (copy, orig) => {
      delete stateIcons.known[copy];
      delete stateIcons.paused[copy];
      for (const b of stateIcons.icons) if (b.activity === orig && stateIcons.status[b.id]) stateIcons.status[b.id].key = null;
      if (returnTracker.cfg.hosts.includes(orig)) { returnTracker.hostState[copy] = { placed: true }; returnTracker.refresh(false); }
    }
  }
});
{
  const alias = { originalOf: (id) => launchers.originalOf(id), copiesOf: (id) => launchers.copiesOf(id) };
  returnTracker.alias = alias;
  pageJumper.alias = alias;
  stateIcons.alias = alias;
  controls.alias = alias;
}

// Activities with their pages for the Auto Widgets section (the pages as the user made them: spots and Smart
// widgets left out). Cached for 30 s.
let awActsCache = null;
async function awActivities(fresh = false) {
  if (!core) return [];
  if (!fresh && awActsCache && Date.now() - awActsCache.at < 30000) return awActsCache.list;
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const part = await core.get(`/activities?limit=100&page=${page}`);
    if (!Array.isArray(part) || !part.length) break;
    all.push(...part);
    if (part.length < 100) break;
  }
  const name = (n) => (n && typeof n === "object" ? n.en || Object.values(n)[0] || "" : n || "");
  const list = [];
  const want = all.filter((a) => a?.entity_id && a.options?.editable !== false && launchers?.originalOf?.(a.entity_id) === a.entity_id);
  // each activity's pages, 4 at a time (one after another was slow with many activities)
  const pagesOf = new Map();
  let next = 0;
  const one = async () => { for (let i = next++; i < want.length; i = next++) { try { pagesOf.set(want[i].entity_id, (await core.get(`/activities/${encodeURI(want[i].entity_id)}/ui/pages`)) || []); } catch { pagesOf.set(want[i].entity_id, []); } } };
  await Promise.all([one(), one(), one(), one()]);
  for (const a of want) {
    const pages = pagesOf.get(a.entity_id) || [];
    const base = autoWidgets.bases[a.entity_id];
    list.push({ id: a.entity_id, name: name(a.name) || a.entity_id, pages: pages.map((p) => ({
      page_id: p.page_id, name: p.name || "", grid: p.grid || { width: 4, height: 6 },
      items: (base && pages.length === 1 ? autoWidgets.baseFrom(base, p) : p.items || []) // the page as you made it, with edits made meanwhile.filter((it) => !ownIds.has(it.media_player_id || it.select?.select_id || it.sensor?.sensor_id))
    })) });
  }
  list.sort((x, y) => x.name.localeCompare(y.name));
  awActsCache = { at: Date.now(), list };
  return list;
}

const CONTROL_NAMES = Object.fromEntries(LAYOUT.map(([, id, name]) => [id, name]));
Object.assign(CONTROL_NAMES_ALL, CONTROL_NAMES);
const webServer = startWebServer({
  port: BUILDER_PORT,
  pagePath: path.join(HERE, "web", "builder.html"),
  editorPath: path.join(HERE, "web", "editor.html"),
  remotePagePath: path.join(HERE, "web", "remote.html"),
  remotePages: () => remotePages,
  dataDir: api.getConfigDirPath(),
  onScreen: () => onScreen(),
  androidApi,
  irApi,
  autoWidgetsApi: {
    get: async (fresh) => ({ ...autoWidgets.view(), activities: await awActivities(fresh), own: OWN_PREFIX }),
    status: () => ({ status: autoWidgets.status, paused: autoWidgets.paused }),
    save: async (body) => {
      const v = validateAutoWidgets(body);
      if (v.errors.length) return { ok: false, errors: v.errors };
      const r = await autoWidgets.replace(v.widgets, { beforePlace: async () => { buildAutoWidgetEntities(); registerEntities(); } });
      syncCoreEvents();
      if (r.errors.length) return { ok: false, errors: r.errors, notes: r.notes, ...autoWidgets.view() };
      log(`auto widgets: ${v.widgets.length} saved`);
      return { ok: true, errors: [], notes: r.notes, ...autoWidgets.view(), activities: await awActivities(true) };
    }
  },
  displaysApi: {
    get: () => ({ ...displays.config, status: displays.status() }),
    save: (body) => {
      const v = validateDisplays(body);
      if (v.errors.length) return { ok: false, errors: v.errors };
      displays.replace(v.displays);
      buildDisplayEntities();
      registerEntities();
      syncCoreEvents();
      log(`displays: ${v.displays.length} saved`);
      return { ok: true, errors: [], ...displays.config, status: displays.status() };
    },
    test: (id, messages) => displays.showMessages(id, messages, 1),
  },
  statsApi: { data: () => stats.data(), setConfig: (c) => stats.setConfig(c), clear: () => stats.clear(), csv: () => stats.csv() },
  getCore: () => core,
  makePinClient: (pin) => new CoreClient(config?.address || "127.0.0.1", { pin }),
  smart: () => smart,
  controls: () => {
    const out = {};
    for (const [id, def] of Object.entries(SELECTS)) out[id] = { name: CONTROL_NAMES[id] || def.name, options: selectOptions(def, undefined).map((o) => o.label), current: selfApi.control(id) };
    for (const [id, def] of Object.entries(SWITCHES)) out[id] = { name: CONTROL_NAMES[id] || def.name, switch: true, current: selfApi.control(id) };
    for (const sl of extras?.sliders || []) {
      const span = sl.max - sl.min, pts = [0, 0.25, 0.5, 0.75, 1].map((k) => String(Math.round((sl.min + span * k) * 100) / 100));
      out["slider:" + sl.id] = { name: "Slider: " + sl.name, slider: true, step: sliderStep(sl), options: [...new Set(pts)], current: selfApi.control("slider:" + sl.id) };
    }
    return out;
  },
  settings: SETTING_LABELS,

  stateIcons: () => stateIcons,
  // ↩ Return to previous activity, also editable in the builder
  returnSettings: async () => {
    const all = core ? await listActivities(core).catch(() => null) : null;
    // names come from the list read here: the tracker only learns them while a ↩ button is in use
    if (all) for (const a of all) returnTracker.names[a.id] = a.name;
    // activities deleted from the remote are left out of "now / previous"
    const known = all ? returnTracker.history.filter((id) => all.some((a) => a.id === id)) : returnTracker.history;
    const label = (id) => (id ? (all && !returnTracker.names[id] ? null : returnTracker.nameOf(id)) : null);
    return {
      cfg: returnTracker.cfg,
      activities: (all || []).filter((a) => !launchers.isCopy(a.id)),
      groups: core ? await activityGroups(core).catch(() => []) : [],
      targets: Object.fromEntries(returnTracker.cfg.hosts.map((h) => [h, returnTracker.nameOf(returnTracker.targetFor(h)) || null])),
      noRoom: returnTracker.cfg.hosts.filter((h) => { const hs = returnTracker.hostState[h]; return hs?.placed && !hs.onScreen && returnTracker.optsFor(h).screen !== "none"; }),
      current: label(known[0]),
      previous: label(known[1]),
      groupError: returnTracker.groupError || null,
      coreEvents: coreEvents ? coreEvents.status() : null,
      deviceReads: core?.reads || null // device values read from the remote vs answered from memory
    };
  },
  saveReturn: async (body) => {
    const acts = await listActivities(core).catch(() => []);
    const known = new Set(acts.map((a) => a.id));
    const hosts = (Array.isArray(body.hosts) ? body.hosts : []).filter((h) => known.has(h));
    const screen = ["text", "icon", "none"].includes(body.screen) ? body.screen : "text";
    const button = /^[A-Z0-9_]{1,20}$/.test(String(body.button || "")) ? String(body.button) : "NONE";
    const press = body.press === "long_press" ? "long_press" : "short_press";
    const buttonScope = body.buttonScope === "nofit" ? "nofit" : "all";
    // per-activity settings from the builder's Return tab
    let hostCfg;
    if (body.hostCfg && typeof body.hostCfg === "object") {
      hostCfg = {};
      for (const h of hosts) {
        const c = body.hostCfg[h] || {};
        const scr = ["text", "icon", "custom", "none"].includes(c.screen) ? c.screen : "text";
        const icon = /^custom:[A-Za-z0-9_.\-]{1,120}$/.test(String(c.icon || "")) ? String(c.icon) : null;
        if (scr === "custom" && !icon) return [`${returnTracker.nameOf(h) || h}: drop a picture for the custom ↩ button`];
        const btn = /^[A-Z0-9_]{1,20}$/.test(String(c.button || "")) ? String(c.button) : "NONE";
        if (scr === "none" && btn === "NONE") return [`${returnTracker.nameOf(h) || h}: choose an on-screen button, a physical button, or both`];
        hostCfg[h] = { screen: scr, icon, button: btn, press: c.press === "long_press" ? "long_press" : "short_press", buttonScope: c.buttonScope === "nofit" ? "nofit" : "all", close: c.close === true };
      }
    }
    const group = body.group === undefined ? undefined : body.group ? String(body.group) : null;
    if (!hosts.length) {
      returnTracker.cfg = { ...returnTracker.cfg, hosts: [], screen, button, press, buttonScope, hostCfg: {} };
      returnTracker.save();
      returnTracker.groupError = await returnTracker.syncGroup().catch((e) => e.message);
      log("return: turned off (no activities chosen)");
      return [];
    }
    if (!hostCfg && screen === "none" && button === "NONE") return ["Choose an on-screen button, a physical button, or both."];
    returnTracker.groupError = await returnTracker.configure({ hosts, screen, button, press, buttonScope, hostCfg, group });
    if (returnTracker.groupError) warn("return: activity group:", returnTracker.groupError);
    log(`return: on for ${hosts.map((h) => { const o = returnTracker.optsFor(h); return `${returnTracker.nameOf(h)} (${o.screen === "custom" ? "picture" : o.screen}${o.button !== "NONE" ? ", " + o.button + " " + (o.press === "long_press" ? "long" : "short") : ""}${o.close ? ", turns off when left" : ""})`; }).join(", ")} (from the builder)`);
    startPolling();
    return [];
  },
  cleanup: (opts) => cleanupAll(opts),
  pagesApi: {
    list: (activity) => pageJumper.pagesOf(activity),
    starts: () => pageJumper.starts,
    validate: (body) => validateStarts(body, (c, p, errs) => vCond(c, p, errs, { resolvable: (x) => typeof x === "string" && x.includes("."), selfKnown: (x) => selfApi.keys.includes(x) })),
    save: async (starts) => {
      const gone = pageJumper.starts.filter((s) => !starts.some((n) => n.activity === s.activity)).map((s) => s.activity);
      pageJumper.replaceStarts(starts);
      for (const a of gone) await pageJumper.settle(a);
      syncCoreEvents();
      await pageJumper.refresh();
      log(`start pages saved: ${starts.map((s) => s.name || s.activity).join(", ") || "none"}`);
    },
    go: (activity, page) => pageJumper.goTo(activity || null, page)
  },
  layoutsApi: {
    // each one-page activity with its start and power-off sequences: the builder starts a layout's own steps from them
    get: async (fresh) => {
      // (read 4 at a time: one after another was slow with many activities)
      const acts = await awActivities(fresh), list = acts.map((a) => ({ id: a.id, name: a.name, pages: a.pages.length }));
      let next = 0;
      const one = async () => {
        for (let i = next++; i < list.length; i = next++) {
          const x = list[i]; if (x.pages !== 1) continue;
          try { const full = await core.get(`/activities/${encodeURI(x.id)}`); x.on = full?.options?.sequences?.on || []; x.off = full?.options?.sequences?.off || []; } catch { x.on = []; x.off = []; }
        }
      };
      await Promise.all([one(), one(), one(), one()]);
      return { ...smartLayouts.view(), activities: list };
    },
    status: () => smartLayouts.view(),
    // your settings only (not the copy of the default activity it keeps): for backups
    config: () => smartLayouts.sets.map((x) => { const { snap, current, swapping, ...cfg } = x.toJSON(); return cfg; }),
    save: async (body) => {
      const ctx = { resolvable: (x) => typeof x === "string" && x.includes("."), selfKnown: (x) => selfApi.keys.includes(x) };
      const v = validateLayouts(body, { vCond: (c, p, e) => vCond(c, p, e, ctx), vActions: (a, p, e) => vActions(a, p, e, ctx) });
      if (v.errors.length) return { ok: false, errors: [...new Set(v.errors)] };
      const before = Object.keys(lySwitchEntities);
      const r = await smartLayouts.replace(v.cfg);
      syncCoreEvents();
      r.notes = [...(r.notes || []), ...(await syncLayoutSwitches(before))];
      if (r.errors.length) return { ok: false, errors: r.errors, notes: r.notes, ...smartLayouts.view() };
      log(`smart layouts saved: ${v.cfg.sets.length} Smart Layout(s), ${v.cfg.sets.reduce((n, x) => n + x.rules.length, 0)} layout(s)`);
      return { ok: true, errors: [], notes: r.notes, ...smartLayouts.view() };
    },
    restore: (id) => smartLayouts.restore(id)
  },
  triggersApi: {
    get: () => ({ triggers: triggers.triggers, view: triggers.view(), limits: TRIGGER_LIMITS, events: eventsLive(), standby }),
    config: () => triggers.triggers,
    validate: (body) => {
      const ctx = { resolvable: (x) => typeof x === "string" && x.includes("."), selfKnown: (x) => selfApi.keys.includes(x) };
      const v = validateTriggers(body, { vCond: (c, p, errs) => vCond(c, p, errs, ctx), vActions: (a, p, errs) => vActions(a, p, errs, ctx) });
      // a Smart Control a trigger runs must exist
      if (v.triggers) for (const t of v.triggers) for (const a of t.do) if (a.run && !smart.buttons.some((b) => b.id === a.run)) v.errors.push(`${t.name}: no Smart Control "${a.run}"`);
      if (v.errors.length) v.triggers = null;
      return v;
    },
    save: (list) => {
      triggers.replace(list);
      syncCoreEvents();
      log(`triggers saved: ${list.map((t) => t.name + (t.on ? "" : " (off)")).join(", ") || "none"}`);
    },
    test: (id, checkIf) => triggers.test(id, { checkIf })
  },
  launchersApi: {
    get: () => ({ launchers: launchers.view(), limits: LAUNCHER_LIMITS, scannedAt: launchers.scannedAt ? new Date(launchers.scannedAt).toISOString() : null }),
    config: () => launchers.launchers,
    copies: () => Object.fromEntries(Object.values(launchers.copies).flatMap((per) => Object.entries(per).map(([orig, c]) => [c.id, orig]))),
    validate: (body) => validateLaunchers(body, (c, p, errs) => vCond(c, p, errs, { resolvable: (x) => typeof x === "string" && x.includes("."), selfKnown: (x) => selfApi.keys.includes(x) })),
    save: async (list) => {
      const problems = await launchers.replace(list);
      syncCoreEvents();
      log(`launchers saved: ${list.map((l) => l.name).join(", ") || "none"}${problems.length ? " | problems: " + problems.join("; ") : ""}`);
      return problems;
    },
    place: (lid, where) => launchers.place(lid, where),
    scan: () => launchers.scan()
  },
  extras: () => extras,
  validateExtras: (body) => validateExtras(body, selfApi.keys, reservedIds()),
  deviceStates: () => deviceStates,
  controlsApi: {
    get: () => ({ ...controls.config, status: controls.status() }),
    validate: validateControls,
    save: async (config) => {
      await controls.replace(config);
      buildControlEntities();
      registerEntities();
      controls.publishAll();
      log(`controls saved: ${controls.controls.map((c) => c.name).join(", ") || "none"}`);
    },
    test: async (id) => (id ? controls.activate(id) : controls.deactivate("off (builder)")),
    reset: (id, value) => controls.reset(id, value)
  },
  onExtrasChanged: async () => {
    buildExtraEntities();
    registerEntities();
    extras.publishAll();
    applyTileIcons();
    await applyMenuButtons();
    log(`sliders saved: ${extras.sliders.map((s) => s.name).join(", ") || "none"}; quick menus: ${extras.menus.map((m) => m.name).join(", ") || "none"}`);
    startPolling();
  },
  validateIcons,
  onIconsChanged: () => {
    log(`state icons saved: ${stateIcons.icons.map((b) => b.name || b.id).join(", ") || "none"}`);
    startPolling();
  },
  loadRulesText: () => ({ text: loadRulesText(), defaults: !fileExists(rulesFile) }),
  defaultRulesText: () => fs.readFileSync(path.join(HERE, "default-rules.json"), "utf8"),
  validate: (rules) => validateRules(typeof rules === "string" ? rules : rules ?? null, selfApi.keys).errors,
  saveRules: (rules) => {
    const obj = typeof rules === "string" ? JSON.parse(rules) : rules;
    writeText(rulesFile, JSON.stringify(obj, null, 2));
    initSmart();
    log("smart controls saved from the builder");
  },
  version: readJson(driverJson).version || "",
  log,
  warn
});

config = loadConfig();
if (config?.apiKey) {
  core = new CoreClient(config.address, { apiKey: config.apiKey });
  core.live = eventsLive;
  log("loaded configuration for", config.address);
  refresh().then(() => controls.recover()).catch((e) => warn("control:", e.message));
  checkWebview().catch((e) => warn("web view:", e.message));
} else {
  log("not configured yet: run the integration setup");
}
