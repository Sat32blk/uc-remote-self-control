// Remote pages: what Remote Self-Control shows in the Remote's web views (firmware 2.14+), served by this hub.
//
//   /remote/         the panel: Smart Controls to tap, triggers to switch                      (web.js)
//   /remote/now      Now playing: artwork, title, progress, play / pause / skip / seek and volume
//                    of what's playing in the activity on screen (or anywhere); volume goes to the
//                    activity's own volume keys, so an IR receiver works too
//   /remote/camera   a Home Assistant camera (snapshots, refreshed while shown)
//   /remote/keys     a keyboard that types into an Android TV over network debugging (adb.js)
//   /remote/alert    the alert a trigger or Smart Control showed ("Show on the remote" step)
//
// Every page is one web view entity of this integration, so it can be opened from a key, a page or the
// home screen, and a "Show on the remote" step pops it up (webview.open, run by the remote's own screen).
// Home Assistant's address and token are kept in homeassistant.json in the data folder (readable only by
// this integration) and never sent back to the browser.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import { readJson, writeText } from "./safefile.js";

/** The web views this integration offers: id suffix → name, path, buttons while it's shown full screen. */
export const REMOTE_PAGES = [
  { id: "webview_panel", name: "Remote Self-Control", path: "/remote/" },
  { id: "webview_now", name: "Now playing", path: "/remote/now", buttons: { VOLUME_UP: { action: "pass" }, VOLUME_DOWN: { action: "pass" }, MUTE: { action: "pass" } } },
  { id: "webview_camera", name: "Camera", path: "/remote/camera" },
  { id: "webview_keys", name: "Keyboard", path: "/remote/keys" },
  { id: "webview_alert", name: "Alerts", path: "/remote/alert" }
];
export const SHOW_TARGETS = { panel: "webview_panel", now: "webview_now", camera: "webview_camera", keys: "webview_keys", alert: "webview_alert" };
export const SHOW_LIMITS = { title: 80, text: 300, buttons: 4, label: 24 };

const nameOf = (n) => (typeof n === "string" ? n : n && typeof n === "object" ? n.en || Object.values(n)[0] || "" : "");
const ID_RE = /^[a-z][a-z0-9_]{1,40}$/;

/** Checks a "Show on the remote" step ({ show, title, text, camera, buttons }); pushes problems to errs. */
export function checkShowStep(a, p, errs) {
  if (!Object.hasOwn(SHOW_TARGETS, a.show)) { errs.push(`${p}.show: one of ${Object.keys(SHOW_TARGETS).join(", ")}`); return; }
  for (const [k, max] of [["title", SHOW_LIMITS.title], ["text", SHOW_LIMITS.text]]) if (a[k] !== undefined && (typeof a[k] !== "string" || a[k].length > max)) errs.push(`${p}.${k}: text up to ${max} characters`);
  if (a.show === "alert" && !String(a.title || a.text || "").trim()) errs.push(`${p}: an alert needs a title or a text`);
  if (a.camera !== undefined && a.camera !== "" && (typeof a.camera !== "string" || !/^camera\.[A-Za-z0-9_]{1,80}$/.test(a.camera))) errs.push(`${p}.camera: a Home Assistant camera like camera.front_door`);
  if (a.buttons !== undefined) {
    if (!Array.isArray(a.buttons) || a.buttons.length > SHOW_LIMITS.buttons) errs.push(`${p}.buttons: up to ${SHOW_LIMITS.buttons} buttons`);
    else a.buttons.forEach((b, i) => {
      if (!b || typeof b.label !== "string" || !b.label.trim() || b.label.length > SHOW_LIMITS.label) errs.push(`${p}.buttons[${i}]: a label up to ${SHOW_LIMITS.label} characters`);
      if (!b || typeof b.run !== "string" || !ID_RE.test(b.run)) errs.push(`${p}.buttons[${i}]: pick the Smart Control it runs`);
    });
  }
}

/** Text for typing on an Android TV with `input text`: spaces become %s, everything else is escaped for the shell. */
export function adbText(text) {
  const s = String(text || "").replace(/[\r\n\t]+/g, " ");
  if (!s) return "";
  if (/[^\x20-\x7e]/.test(s)) throw new Error("only plain letters, digits and signs can be typed (no accents or emoji)");
  return s.split("").map((c) => (c === " " ? "%s" : /[A-Za-z0-9]/.test(c) ? c : "\\" + c)).join("");
}

export class RemotePages {
  /**
   * @param {object} o
   *   getCore()      the remote's Core-API client (or null)
   *   onScreen()     the activity on screen (id) or null
   *   android        AndroidApps (adb) or null
   *   smart()        the smart engine ({ buttons, run(id) })
   *   dataDir        where homeassistant.json is kept
   *   entityPrefix   "self_control.main." (the remote's ids of this integration's entities)
   *   now()          clock (tests)
   *   fetcher(url, opts) → { status, type, body }  (tests; default: http(s) GET)
   */
  constructor({ getCore, onScreen = () => null, android = null, smart = () => null, dataDir = null, entityPrefix = "self_control.main.", now = () => Date.now(), fetcher = null, log = () => {} }) {
    Object.assign(this, { getCore, onScreen, android, smart, dataDir, entityPrefix, now, log });
    this.fetcher = fetcher || getUrl;
    this.alert = null; // { id, title, text, camera, buttons, at }
    this.actCache = new Map(); // activity id → { at, included, keys }
    this.entCache = { at: 0, list: [] };
    this.lastPlayer = null;
  }

  // ---- Home Assistant (cameras) ----
  haFile() { return this.dataDir ? path.join(this.dataDir, "homeassistant.json") : null; }
  haConfig() { try { const c = readJson(this.haFile()); return { url: String(c.url || ""), token: String(c.token || "") }; } catch { return { url: "", token: "" }; } }
  /** What the builder may see: the address, and only whether a token is set. */
  haView() { const c = this.haConfig(); return { url: c.url, token: !!c.token }; }
  haSave({ url, token, clearToken } = {}) {
    const cur = this.haConfig();
    const u = url === undefined ? cur.url : String(url || "").trim().replace(/\/+$/, "");
    if (u && !/^https?:\/\/[^\s/]+(\/[^\s]*)?$/.test(u)) throw new Error("the address must look like http://homeassistant.local:8123");
    let t = cur.token;
    if (clearToken) t = "";
    else if (typeof token === "string" && token.trim()) { if (!/^[A-Za-z0-9._-]{20,1000}$/.test(token.trim())) throw new Error("that doesn't look like a Home Assistant long-lived access token"); t = token.trim(); }
    const f = this.haFile();
    if (!f) throw new Error("no data folder");
    writeText(f, JSON.stringify({ url: u, token: t }));
    try { fs.chmodSync(f, 0o600); } catch {}
    return this.haView();
  }
  async ha(pathname, { raw = false } = {}) {
    const c = this.haConfig();
    if (!c.url || !c.token) throw new Error("set Home Assistant's address and a token in the builder (Remote pages) first");
    const r = await this.fetcher(c.url + pathname, { headers: { Authorization: `Bearer ${c.token}` }, timeout: 8000 });
    if (r.status === 401 || r.status === 403) throw new Error("Home Assistant refused the token");
    if (r.status !== 200) throw new Error(`Home Assistant answered HTTP ${r.status}`);
    return raw ? r : JSON.parse(r.body.toString("utf8"));
  }
  async cameras() {
    const states = await this.ha("/api/states");
    return (Array.isArray(states) ? states : []).filter((s) => /^camera\./.test(s.entity_id || "")).map((s) => ({ id: s.entity_id, name: s.attributes?.friendly_name || s.entity_id, state: s.state }));
  }
  async snapshot(id) {
    if (!/^camera\.[A-Za-z0-9_]{1,80}$/.test(String(id || ""))) throw new Error("pick a camera");
    const r = await this.ha(`/api/camera_proxy/${id}`, { raw: true });
    return { type: /^image\//.test(r.type || "") ? r.type : "image/jpeg", body: r.body };
  }

  // ---- Now playing ----
  async entities() {
    const core = this.getCore();
    if (!core) throw new Error("not connected to the remote");
    if (this.now() - this.entCache.at < 1500) return this.entCache.list;
    const out = [];
    for (let page = 1; page <= 10; page++) {
      const part = await core.get(`/entities?entity_types=media_player&limit=100&page=${page}`);
      if (!Array.isArray(part) || !part.length) break;
      out.push(...part);
      if (part.length < 100) break;
    }
    this.entCache = { at: this.now(), list: out.filter((e) => e.entity_type === "media_player" || !e.entity_type) };
    return this.entCache.list;
  }
  async activityInfo(id) {
    if (!id) return null;
    const hit = this.actCache.get(id);
    if (hit && this.now() - hit.at < 30000) return hit;
    const core = this.getCore();
    let a = null;
    try { a = await core.get(`/activities/${encodeURIComponent(id)}`); } catch { return null; }
    const o = a?.options || {};
    const keys = {};
    for (const b of o.button_mapping || []) if (["VOLUME_UP", "VOLUME_DOWN", "MUTE"].includes(b.button) && b.short_press?.entity_id) keys[b.button] = b.short_press;
    const v = { at: this.now(), name: nameOf(a?.name) || id, included: (o.included_entities || []).map((e) => e.entity_id), keys };
    this.actCache.set(id, v);
    return v;
  }
  /** The player to show: playing in the activity on screen, else playing anywhere, else the last one shown. */
  async player(pick = null) {
    const list = await this.entities();
    const act = await this.activityInfo(this.onScreen());
    const inAct = (e) => act?.included.includes(e.entity_id);
    const st = (e) => String(e.attributes?.state || "").toUpperCase();
    const hasMedia = (e) => !!(e.attributes?.media_title || e.attributes?.media_image_url);
    const rank = (e) => (st(e) === "PLAYING" ? 0 : st(e) === "PAUSED" || st(e) === "BUFFERING" ? 1 : hasMedia(e) && st(e) === "ON" ? 2 : 9) + (inAct(e) ? 0 : 10);
    let p = pick ? list.find((e) => e.entity_id === pick) : null;
    if (!p) p = list.filter((e) => rank(e) < 20).sort((a, b) => rank(a) - rank(b))[0] || null;
    // nothing on now: keep showing the player shown last (paused, between episodes…) instead of jumping around
    if (!pick && (!p || rank(p) >= 9) && this.lastPlayer && list.some((e) => e.entity_id === this.lastPlayer)) p = list.find((e) => e.entity_id === this.lastPlayer);
    if (p) this.lastPlayer = p.entity_id;
    const others = list.filter((e) => e !== p && rank(e) < 20 && rank(e) % 10 < 3).map((e) => ({ id: e.entity_id, name: nameOf(e.name) || e.entity_id }));
    return { p, act, others };
  }
  async nowView(pick) {
    const { p, act, others } = await this.player(pick);
    const base = { activity: act?.name || null, others, volumeKeys: !!(act?.keys.VOLUME_UP || act?.keys.VOLUME_DOWN) };
    if (!p) return { ...base, player: null };
    const a = p.attributes || {}, f = p.features || [];
    return { ...base, player: {
      id: p.entity_id, name: nameOf(p.name) || p.entity_id, state: String(a.state || "").toUpperCase(),
      title: a.media_title || "", artist: a.media_artist || "", album: a.media_album || "", image: /^(https?:|data:image\/)/.test(a.media_image_url || "") ? a.media_image_url : "",
      position: Number(a.media_position) || 0, duration: Number(a.media_duration) || 0, positionAt: a.media_position_updated_at || null,
      volume: a.volume === undefined ? null : Number(a.volume), muted: !!a.muted,
      can: { play_pause: f.includes("play_pause"), next: f.includes("next"), previous: f.includes("previous"), seek: f.includes("seek"), volume: f.includes("volume"), volume_keys: f.includes("volume_up_down"), mute: f.includes("mute_toggle") || f.includes("mute") }
    } };
  }
  /** play_pause / next / previous / seek { position } / volume { value } / volume_up / volume_down / mute */
  async nowCommand({ player: pick, cmd, value } = {}) {
    const core = this.getCore();
    if (!core) throw new Error("not connected to the remote");
    const { p, act } = await this.player(pick);
    const send = (entity, cmd_id, params) => core.request("PUT", `/entities/${encodeURI(entity)}/command`, params ? { cmd_id, params } : { cmd_id });
    // volume: the activity's own keys first (an IR receiver has no level)
    const key = { volume_up: "VOLUME_UP", volume_down: "VOLUME_DOWN", mute: "MUTE" }[cmd];
    if (key && act?.keys[key]) { const k = act.keys[key]; await send(k.entity_id, k.cmd_id || k.command, k.params); this.entCache.at = 0; return { ok: true, via: "activity" }; }
    if (!p) throw new Error("nothing is playing");
    const f = p.features || [];
    const map = {
      play_pause: ["media_player.play_pause"], next: ["media_player.next"], previous: ["media_player.previous"],
      seek: ["media_player.seek", { media_position: Math.max(0, Math.round(Number(value) || 0)) }],
      volume: ["media_player.volume", { volume: Math.max(0, Math.min(100, Math.round(Number(value) || 0))) }],
      volume_up: ["media_player.volume_up"], volume_down: ["media_player.volume_down"], mute: [f.includes("mute_toggle") ? "media_player.mute_toggle" : "media_player.mute_toggle"]
    }[cmd];
    if (!map) throw new Error("unknown command");
    await send(p.entity_id, map[0], map[1]);
    this.entCache.at = 0;
    return { ok: true };
  }

  // ---- Keyboard (Android TV over network debugging) ----
  keyDevices() {
    const v = this.android?.view?.() || { devices: [] };
    return (v.devices || []).map((d) => ({ id: d.id, name: d.name, state: d.status?.state || "off" }));
  }
  async type({ device, text, key } = {}) {
    if (!this.android) throw new Error("Android TV apps aren't set up (builder → Android TV apps)");
    const d = this.android.dev(device) || this.android.devices?.[0];
    if (!d) throw new Error("add an Android TV in the builder first (Android TV apps)");
    if (key) {
      const code = { backspace: 67, enter: 66, search: 84, clear: null, left: 21, right: 22, done: 111 }[key];
      if (key === "clear") { await this.android.shell(d, "input keyevent 123 " + Array(60).fill(67).join(" ")); return { ok: true }; }
      if (!code) throw new Error("unknown key");
      await this.android.shell(d, `input keyevent ${code}`);
      return { ok: true };
    }
    const t = String(text || "").slice(0, 200);
    if (!t) return { ok: true };
    await this.android.shell(d, `input text ${adbText(t)}`);
    return { ok: true };
  }

  // ---- Alerts and "Show on the remote" ----
  /** Runs a "Show on the remote" step: keeps the alert (for /remote/alert) and opens the web view on the remote. */
  async show(a) {
    const core = this.getCore();
    if (!core) throw new Error("not connected to the remote");
    if (a.show === "camera" && a.camera) this.camPick = a.camera;
    if (a.show === "alert") this.alert = { id: String(this.now()), title: String(a.title || ""), text: String(a.text || ""), camera: a.camera || "", buttons: (a.buttons || []).map((b) => ({ label: b.label, run: b.run })), at: this.now() };
    const id = this.entityPrefix + SHOW_TARGETS[a.show];
    try { await core.request("PUT", `/entities/${encodeURI(id)}/command`, { cmd_id: "webview.open" }); }
    catch (e) {
      if (/404/.test(e.message)) throw new Error(`add the web view "${REMOTE_PAGES.find((p) => p.id === SHOW_TARGETS[a.show]).name}" to the remote first (Integrations → Remote Self-Control)`);
      if (/503/.test(e.message)) throw new Error("the remote can't show web pages right now (firmware 2.14 or newer, screen not in setup)");
      throw e;
    }
    return a.show === "alert" ? `showed "${a.title || a.text}" on the remote` : `opened ${REMOTE_PAGES.find((p) => p.id === SHOW_TARGETS[a.show]).name} on the remote`;
  }
  alertView() { return this.alert ? { ...this.alert, ago: Math.round((this.now() - this.alert.at) / 1000) } : null; }

  /** The routes under /remote/ that aren't the panel's own (web.js has already checked the key). */
  async route(req, res, url, { send, readJson, servePage, pagePath }) {
    const q = new URL(req.url, "http://x").searchParams;
    if (req.method === "GET" && ["/remote/now", "/remote/camera", "/remote/keys", "/remote/alert"].includes(url)) return servePage(req, res, pagePath, { "Cache-Control": "no-cache" }), true;
    if (req.method === "GET" && url === "/remote/api/now") return send(res, 200, await this.nowView(q.get("player") || null)), true;
    if (req.method === "POST" && url === "/remote/api/now") return send(res, 200, await this.nowCommand(await readJson(req))), true;
    if (req.method === "GET" && url === "/remote/api/cameras") { const pick = this.camPick || null; this.camPick = null; return send(res, 200, { cameras: await this.cameras(), pick }), true; }
    if (req.method === "GET" && url === "/remote/api/camera.jpg") {
      const s = await this.snapshot(q.get("e"));
      res.writeHead(200, { "Content-Type": s.type, "Cache-Control": "no-store", "Content-Length": s.body.length });
      res.end(s.body);
      return true;
    }
    if (req.method === "GET" && url === "/remote/api/keys") return send(res, 200, { devices: this.keyDevices() }), true;
    if (req.method === "POST" && url === "/remote/api/keys") return send(res, 200, await this.type(await readJson(req))), true;
    if (req.method === "GET" && url === "/remote/api/alert") return send(res, 200, { alert: this.alertView() }), true;
    return false;
  }
}

/** A plain GET (Home Assistant on the LAN): { status, type, body }. */
function getUrl(url, { headers = {}, timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith("https:") ? https : http;
    const req = lib.get(url, { headers, timeout }, (res) => {
      const chunks = []; let n = 0;
      res.on("data", (c) => { n += c.length; if (n > 8 * 1024 * 1024) { req.destroy(new Error("answer too big")); return; } chunks.push(c); });
      res.on("end", () => resolve({ status: res.statusCode, type: String(res.headers["content-type"] || ""), body: Buffer.concat(chunks) }));
    });
    req.on("timeout", () => req.destroy(new Error("Home Assistant didn't answer")));
    req.on("error", reject);
  });
}
