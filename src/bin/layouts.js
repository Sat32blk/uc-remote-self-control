// Smart Layouts: one activity stays on screen and becomes another. The remote only switches its screen to
// an activity when you press a button that starts it, so macros and triggers can't bring another activity
// up. Instead you pick a DEFAULT activity (one page) and layouts; while that activity is the one on screen
// and a layout's condition matches (or a Change layout step picks it), the layout's activity's page (grid,
// icons, widgets, background) and physical buttons are copied into the default activity, its name becomes
// "<activity> - <layout>" (e.g. "Watch TV - Roku": Watch TV with the Roku layout active), and the layout's
// start steps run. The default activity's own start and power-off sequences are never changed.
//
// Each layout has START steps (what it adds to the default activity: the builder starts them as its
// activity's start sequence without what the default activity's start sequence already does) and STOP steps
// (back to the default activity: power off what the layout added, put back what it changed). Between two
// layouts, A's stop steps leave out the devices B uses, and B's start steps leave out what A already did; a
// device that's already on isn't powered on again.
//
// Network drop-outs: while a device a condition reads is unavailable (or can't be read), nothing changes; and a
// change only happens once the conditions have pointed at the new layout for `settle` seconds (default 3), so a
// receiver that blinks off the network for a moment doesn't flip the layout and back. Change layout steps are
// at once.
//
// A Memory value picks a layout: each Smart Layout follows one (e.g. "watch_tv_layout"); a "Set memory value"
// step setting it to a layout's name ("Roku" or "Watch TV - Roku") makes that layout active, the default
// activity's name (or "default") its own layout, "auto" lets the conditions decide again. A pick holds until the
// conditions change or the value is set again. Turning the activity off runs its own power-off, then the
// active layout's power-off stop steps for devices that power-off doesn't cover, and always puts the default
// layout back.
//
// Tested on a Remote 3, firmware 2.14 (2026-12-02): a one-page activity's page rewritten while on screen
// is redrawn in place; buttons remapped while running work at once; devices added to a running activity
// are accepted without a message; a renamed activity's header changes at once. On activities with several
// pages any page change jumps back to page 1, so only one-page activities take part.
//
// Config (layouts.json): { sets: [ SET ] }
// SET: { id: "ls_…", name, stage: <activity id>, settle: 0.5 (seconds a change must hold),
//   var: "watch_tv_layout" (the Memory value that picks a layout; "" = none),
//   rules: [ { id: "ly_…", name, if: COND | "manual", from: <activity id>, mode: "steps"|"controls", ends: "back"|"stay", start: [steps], stop: [steps] } ],
//   snap: { name, page_id, grid, items, background, buttons, on, off, entities, at },   the default layout
//   current: "" | <rule id>,  swapping: null | "" | <rule id> (a swap that didn't finish) }
// if: "manual" = no condition: only active when a Change layout step ({ layout: <set id>, to: <rule id> | ""
// | "next" | "prev" | "auto" }) picks it. A pick holds until you pick again, the conditions pick another layout
// (triggers keep working), or the activity is turned off. Steps are Smart Control steps (run by the smart engine).
import { vCond } from "./smart.js";
import { takeTouched } from "./core.js";
import { readJson, writeText } from "./safefile.js";
import { freeSpot } from "./returnbtn.js";

export const LY_LIMITS = { sets: 8, rules: 12, steps: 30, name: 40 };
export const LY_MIN_SWAP_MS = Number(process.env.UC_SELF_LY_SWAP_MS ?? 500);
export const LY_SETTLE = 0.5;
/**
 * A pick "then back to automatic": once the layout's start steps are done, the conditions decide again, as soon
 * as they agree with the picked layout (its start steps usually make them: the receiver is now on PS4) or after
 * this long at the latest, so a device that reports its change a moment late doesn't bounce the layout back.
 */
export const LY_AUTO_GRACE_MS = 5000;
/** A layout switch's entity id: "lysw_" + the layout's id without "ly_" (≤ 45 characters). */
export const layoutSwitchId = (ruleId) => ("lysw_" + String(ruleId).replace(/^ly_/, "")).slice(0, 45);
/** The switch back to a Smart Layout's default screen: "lysw_" + its id without "ls_" + "_home". */
export const homeSwitchId = (setId) => ("lysw_" + String(setId).replace(/^ls_/, "")).slice(0, 40) + "_home"; // seconds the conditions must point at a new layout before it changes
/** The Memory value a Smart Layout follows, from its activity's name: "Watch TV" → "watch_tv_layout". */
export const layoutVar = (name) => `${String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "smart"}_layout`;
const SET_RE = /^ls_[a-z0-9_]{1,40}$/;
const ID_RE = /^ly_[a-z0-9_]{1,40}$/;
const PRESSES = ["short_press", "long_press", "double_press"];
const str = (v, max = 120) => (typeof v === "string" ? v.slice(0, max) : "");
const nameOf = (n) => (n && typeof n === "object" ? n.en || Object.values(n)[0] || "" : n || "");
const enc = (id) => encodeURI(id);

/** The remote's sequence steps as Smart Control steps (commands and waits). */
export const seqSteps = (seq) => (seq || []).map((x) => (x?.type === "delay" ? { delay: Number(x.delay) || 0 } : x?.type === "command" && x.command?.entity_id
  ? { cmd: x.command.cmd_id, entity: x.command.entity_id, ...(x.command.params && Object.keys(x.command.params).length ? { params: x.command.params } : {}) } : null)).filter(Boolean);

function vSteps(list, at, errors, vActions) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) { errors.push(`${at}: steps must be a list`); return []; }
  if (list.length > LY_LIMITS.steps) errors.push(`${at}: at most ${LY_LIMITS.steps} steps`);
  if (list.length) vActions?.(list, at, errors);
  return list.slice(0, LY_LIMITS.steps);
}

/**
 * Validates what the builder sends: { sets: [...] } (or one set the old way: { stage, rules }).
 * ctx: { vCond, vActions } with the integration's own checks (device names etc.).
 */
export function validateLayouts(body, ctx = {}) {
  const errors = [];
  const cond = ctx.vCond || ((c, p, e) => vCond(c, p, e));
  const raw = Array.isArray(body?.sets) ? body.sets : body?.stage || body?.rules?.length ? [{ id: "ls_1", name: "", ...body }] : [];
  if (raw.length > LY_LIMITS.sets) errors.push(`at most ${LY_LIMITS.sets} Smart Layouts`);
  const stages = new Set(raw.map((s) => str(s?.stage, 200)).filter(Boolean));
  const setIds = new Set(), ruleIds = new Set(), used = new Set(), varsUsed = new Set([""]);
  const sets = raw.slice(0, LY_LIMITS.sets).map((s, si) => {
    const stage = str(s?.stage, 200);
    const sname = str(s?.name, 40).trim() || `Smart Layout ${si + 1}`;
    const sat = `"${sname}"`;
    const id = String(s?.id || "");
    if (!SET_RE.test(id)) errors.push(`${sat}: id must look like ls_name`);
    if (setIds.has(id)) errors.push(`${sat}: two Smart Layouts have the id ${id}`);
    setIds.add(id);
    if (!stage) errors.push(`${sat}: pick the default activity`);
    else if (used.has(stage)) errors.push(`${sat}: another Smart Layout already uses this default activity`);
    used.add(stage);
    const list = Array.isArray(s?.rules) ? s.rules : [];
    if (list.length > LY_LIMITS.rules) errors.push(`${sat}: at most ${LY_LIMITS.rules} layouts`);
    const rules = list.slice(0, LY_LIMITS.rules).map((r, i) => {
      const name = str(r?.name, 40).trim();
      const at = `${sat} › ${name ? `"${name}"` : `layout ${i + 1}`}`;
      if (!name) errors.push(`${at}: give it a name`);
      const rid = String(r?.id || "");
      if (!ID_RE.test(rid)) errors.push(`${at}: id must look like ly_name`);
      if (ruleIds.has(rid)) errors.push(`${at}: two layouts have the id ${rid}`);
      ruleIds.add(rid);
      if (r?.if === undefined) errors.push(`${at}: needs a condition (or "manual": only when picked)`); else if (r.if !== "manual") cond(r.if, at, errors);
      const from = str(r?.from, 200);
      if (!from) errors.push(`${at}: pick the activity whose screen and buttons it uses`);
      else if (stages.has(from)) errors.push(`${at}: pick an activity that isn't a Smart Layout's default activity`);
      const mode = r?.mode === "controls" ? "controls" : "steps";
      const ends = r?.ends === "stay" ? "stay" : "back";
      const steps = mode === "steps";
      // a switch on the remote for this layout (its own button, named after the layout): auto = back to automatic
      // once its start steps are done; start = turn the default activity on first when it's off
      const sw = r?.switch && typeof r.switch === "object" ? { auto: r.switch.auto !== false, start: !!r.switch.start } : null;
      return { id: rid, name, if: r?.if, from, mode, ends, ...(sw ? { switch: sw } : {}),
        start: steps ? vSteps(r?.start ?? r?.enter, `${at}, start steps`, errors, ctx.vActions) : [],
        stop: steps ? vSteps(r?.stop, `${at}, stop steps`, errors, ctx.vActions) : [] };
    });
    const vname = typeof s?.var === "string" ? s.var.trim() : "";
    if (vname && !/^[A-Za-z0-9_.-]{1,40}$/.test(vname)) errors.push(`${sat}: the Memory value name can only have letters, digits, _ . -`);
    else if (vname && varsUsed.has(vname)) errors.push(`${sat}: another Smart Layout already follows the Memory value ${vname}`);
    varsUsed.add(vname);
    const settle = s?.settle === undefined ? LY_SETTLE : Number(s.settle);
    if (!Number.isFinite(settle) || settle < 0 || settle > 60) errors.push(`${sat}: wait before changing must be 0 to 60 seconds`);
    // a switch on the remote back to the default activity's own screen (it's a menu): start = turn it on if it's off
    const home = s?.switch && typeof s.switch === "object" ? { start: !!s.switch.start } : null;
    return { id, name: sname, stage, settle: Number.isFinite(settle) ? Math.max(0, Math.min(60, settle)) : LY_SETTLE, var: vname, ...(vname && s?.varAuto ? { varAuto: true } : {}), ...(home ? { switch: home } : {}), rules };
  });
  return { errors, cfg: { sets } };
}

/** The devices a layout turns on: those its start sequence sends commands to. */
export const seqEntities = (seq) => [...new Set((seq || []).filter((s) => s?.type === "command" && s.command?.entity_id).map((s) => s.command.entity_id))];
const isPowerOn = (cmd) => /(^|\.)(on|toggle|power_on|power_toggle|turn_on)$/i.test(cmd || "") || /^(POWER|POWER_ON|POWER_TOGGLE|ON)$/i.test(cmd || "");
/** The devices a list of Smart Control steps powers on. */
const stepsOn = (steps) => (steps || []).filter((x) => x?.cmd && x.entity && isPowerOn(x.cmd)).map((x) => x.entity);
const isPowerOff = (cmd) => /(^|\.)(off|power_off|turn_off|standby)$/i.test(cmd || "") || /^(POWER_OFF|OFF|STANDBY)$/i.test(cmd || "");
const isWait = (x) => x && "delay" in x && Object.keys(x).length === 1;
/** The same step (device, command and its parameters). */
export const stepKey = (x) => JSON.stringify([x?.entity ?? null, x?.cmd ?? null, x?.params && Object.keys(x.params).length ? x.params : null]);
/** Leaves out the device steps `drop` says, and a wait right after a step left out (and waits at the start). */
export function dropSteps(steps, drop) {
  const out = [];
  let skipped = true;
  for (const x of steps || []) {
    if (isWait(x)) { if (!skipped) out.push(x); continue; }
    if (x?.cmd && x.entity && drop(x)) { skipped = true; continue; }
    skipped = false;
    out.push(x);
  }
  return out;
}
/**
 * A layout's suggested start and stop steps, from its activity's sequences and the default activity's:
 * start = its start sequence without the steps the default one already does;
 * stop = its power-off for the devices the default one doesn't use, then the default one's own steps for
 *        the devices the layout set differently (e.g. the receiver's input back to TV).
 */
export function suggestSteps(defOn, layoutOn, layoutOff) {
  const def = seqSteps(defOn), mine = seqSteps(layoutOn), off = seqSteps(layoutOff);
  const defKeys = new Set(def.filter((x) => x.cmd).map(stepKey));
  const defDevices = new Set(def.filter((x) => x.entity).map((x) => x.entity));
  const start = dropSteps(mine, (x) => defKeys.has(stepKey(x)));
  const changed = new Set(start.filter((x) => x.entity && defDevices.has(x.entity) && !isPowerOn(x.cmd)).map((x) => x.entity));
  const stop = [...dropSteps(off, (x) => defDevices.has(x.entity)), ...dropSteps(def, (x) => !changed.has(x.entity) || isPowerOn(x.cmd))];
  return { start, stop };
}
const OFF_STATES = new Set(["OFF", "STANDBY", "UNAVAILABLE", "UNKNOWN", ""]);

/** Does a layout's condition match? ("manual" never does: it's only picked with a button.) */
const matches = async (r, test, cache) => { if (r.if === "manual") return false; try { return !!(await test(r.if, cache)); } catch { return false; } };

/** One Smart Layout: a default activity and its layouts. */
export class LayoutSet {
  constructor(cfg, saved, o) {
    this.o = o; // { getCore, test, runSteps, onScreen, canBg, now, log, warn, save }
    this.cfg = cfg;
    this.snap = saved?.snap || null;
    this.current = typeof saved?.current === "string" ? saved.current : "";
    this.swapping = saved?.swapping ?? null;
    this.paused = false; // "Put the default back" pressed: no swaps until the default activity is turned off
    this.manual = null; // { target, win }: picked with a Change layout step; holds while the conditions pick `win`
    this.waitOn = 0; // picked while the activity was off: the pick waits (30 s) for it to be turned on
    this.status = { stageOn: false, onScreen: false, conds: {}, error: null, at: null, ms: null, history: [] };
    this.lastSwap = 0;
    this.failed = null;
    this.retry = null;
    this.pending = null; // { target, since }: the conditions point at another layout; it changes once that has held for settle s
  }
  get id() { return this.cfg.id; }
  get stage() { return this.cfg.stage; }
  get active() { return !!this.stage && (this.cfg.rules.length > 0 || this.current !== "" || this.swapping !== null); }
  rule(id) { return this.cfg.rules.find((r) => r.id === id) || null; }
  toJSON() { return { ...this.cfg, snap: this.snap, current: this.current, swapping: this.swapping }; }
  save() { this.o.save(); }

  /** The devices the conditions read that are unavailable or can't be read now (names for the builder). */
  async unavailable(core) {
    const ids = new Set();
    const walk = (c) => { if (!c || typeof c !== "object") return; if (c.entity) ids.add(c.entity); for (const k of ["all", "any"]) (c[k] || []).forEach(walk); if (c.not) walk(c.not); };
    for (const r of this.cfg.rules) walk(r.if);
    const out = [];
    for (const id of ids) {
      try {
        const e = await core.get(`/entities/${enc(id)}`);
        if (String(e?.attributes?.state || "").toUpperCase() === "UNAVAILABLE") out.push(nameOf(e?.name) || id);
      } catch { out.push(id); }
    }
    return out;
  }

  watched(out) {
    const walk = (c) => { if (!c || typeof c !== "object") return; if (c.entity) out.add(c.entity); if (c.activity_on) out.add(c.activity_on); for (const k of ["all", "any"]) (c[k] || []).forEach(walk); if (c.not) walk(c.not); };
    for (const r of this.cfg.rules) walk(r.if);
    if (this.stage) out.add(this.stage);
  }

  async refresh() {
    const { getCore, test, onScreen, now } = this.o;
    const core = getCore();
    if (!core || !this.stage) return;
    let on = false;
    try { on = (await core.get(`/entities/${enc(this.stage)}`))?.attributes?.state === "ON"; } catch (e) { this.status.error = `can't read the default activity: ${e.message}`; return; }
    // the activity you're using: the last one opened. If that one has been turned off since (or isn't known,
    // e.g. right after a restart), the default activity counts as in use while it's on.
    const shown = onScreen();
    let seen = on && shown === this.stage;
    if (on && !seen) {
      let shownOn = false;
      if (shown) try { shownOn = (await core.get(`/entities/${enc(shown)}`))?.attributes?.state === "ON"; } catch { shownOn = true; }
      seen = !shownOn;
    }
    this.status.stageOn = on;
    this.status.onScreen = seen;
    this.status.screen = on && !seen ? shown : null;
    const cache = new Map();
    const conds = {};
    let win = null;
    for (const r of this.cfg.rules) {
      const ok = await matches(r, test, cache);
      conds[r.id] = ok;
      if (ok && !win) win = r;
    }
    this.status.conds = conds;
    if (on) this.waitOn = 0;
    if (!on) {
      if (this.waitOn && now() - this.waitOn < 30000) return; // a step picked a layout and is starting the activity
      this.waitOn = 0;
      this.paused = false;
      this.manual = null;
      if (this.current !== "" || this.swapping !== null) {
        // the activity's own power-off has run: the active layout's power-off stop steps for the devices it doesn't cover
        const from = this.rule(this.current);
        const covered = new Set(seqEntities(this.snap?.off));
        const offs = dropSteps((from?.mode === "steps" && this.swapping === null ? from.stop : []).filter((x) => isWait(x) || (x.cmd && isPowerOff(x.cmd))), (x) => covered.has(x.entity));
        await this.swap("", { devices: false, why: "the activity is off" });
        if (offs.length && this.o.runSteps) await this.o.runSteps(`${this.label(from?.id)}: turned off`, offs);
      }
      return;
    }
    // only while the default activity is the one you're using: another activity on screen leaves it as it is
    if (!seen && this.swapping === null) return;
    if (this.paused || !this.cfg.rules.length && this.swapping === null && this.current === "") return;
    const cur = this.rule(this.current);
    // a device a condition reads is unavailable (a network drop-out): keep what's shown until it's back
    const lost = await this.unavailable(core);
    this.status.hold = lost.length ? lost : null;
    if (lost.length && this.swapping === null) { this.pending = null; this.status.wait = null; return; }
    let target = win ? win.id : cur?.ends === "stay" ? cur.id : "";
    if (this.manual) {
      const w = win?.id ?? "";
      if (this.manual.release) {
        // "then back to automatic": the start steps are done; the conditions take over once they agree (or time's up)
        if (w === this.manual.target || now() >= this.manual.release) { this.manual = null; this.backToAuto(); }
        else target = this.manual.target;
      } else if (this.manual.win === w) target = this.manual.target; // picked by hand: holds until the conditions change
      else { this.manual = null; this.backToAuto(); } // the conditions changed: automatic again (the Memory value says auto)
    }
    if (target === this.current && this.swapping === null) {
      // picked "then back to automatic" while that layout is already showing: nothing to start, so from now
      if (this.manual?.auto && !this.manual.release) this.manual.release = now() + LY_AUTO_GRACE_MS;
      this.pending = null; this.status.wait = null; return;
    }
    const t = now();
    // the conditions must point at the new layout for a moment first (not for a pick, or to finish a cut-off swap)
    const settle = (this.cfg.settle ?? LY_SETTLE) * 1000;
    if (!this.manual && this.swapping === null && settle > 0) {
      if (this.pending?.target !== target) this.pending = { target, since: t };
      const left = settle - (t - this.pending.since);
      if (left > 0) {
        this.status.wait = { to: this.label(target), left: Math.ceil(left / 1000) };
        if (!this.retry) this.retry = setTimeout(() => { this.retry = null; this.o.again(); }, left + 20);
        return;
      }
    }
    this.pending = null;
    this.status.wait = null;
    if (this.failed?.target === target && t - this.failed.at < 10000) return; // don't hammer the remote after an error
    if (t - this.lastSwap < LY_MIN_SWAP_MS) {
      if (!this.retry) this.retry = setTimeout(() => { this.retry = null; this.o.again(); }, LY_MIN_SWAP_MS - (t - this.lastSwap) + 20);
      return;
    }
    const why = this.manual ? "picked" : win ? `"${win.name}" matches` : cur ? `"${cur.name}" stopped matching` : "nothing matches";
    await this.swap(target, { devices: seen, why });
  }

  /** Reads the default activity as it is now: its page, buttons, sequences, devices, name. */
  async takeSnap(core) {
    const a = await core.get(`/activities/${enc(this.stage)}`);
    const pages = (await core.get(`/activities/${enc(this.stage)}/ui/pages`)) || [];
    if (pages.length !== 1) throw new Error(`the default activity has ${pages.length} pages; Smart Layouts need a one-page activity`);
    const p = pages[0], o = a?.options || {};
    // (a name still showing a layout, "Watch TV - Roku", is read as "Watch TV")
    let name = nameOf(a?.name);
    for (const r of this.cfg.rules) if (r.name && name.endsWith(` - ${r.name}`)) { name = name.slice(0, -(r.name.length + 3)); break; }
    // without dev21's layout buttons (lyb_…), so they come off
    const mine = (c) => this.ours(c?.entity_id);
    const buttons = (o.button_mapping || []).map((b) => Object.fromEntries(Object.entries(b).filter(([k, v]) => k === "button" || !mine(v))));
    this.snap = {
      name, page_id: p.page_id, grid: p.grid || { width: 4, height: 6 }, items: (p.items || []).filter((it) => !mine(it.command)), background: p.background || null,
      buttons, on: o.sequences?.on || [],
      // (dev15 could put your own power-off on the activity: its own one is what was saved before)
      off: this.cfg.power === "custom" && this.snap?.off ? this.snap.off : o.sequences?.off || [],
      entities: (o.included_entities || []).map((x) => x.entity_id).filter((id) => id && !this.ours(id)), at: new Date(this.o.now()).toISOString()
    };
    return this.snap;
  }

  /** One of dev21's layout buttons (lyb_…): left out of the default layout, so they come off. */
  ours(id) { return typeof id === "string" && id.startsWith(`${this.o.prefix}lyb_`); }
  /** What a layout looks like: "" = the default one (the snapshot), else the layout's activity as it is now. */
  async source(core, target) {
    if (!target) {
      const s = this.snap;
      if (!s) throw new Error("the default layout was never saved; save Smart Layouts again");
      return { name: s.name, grid: s.grid, items: s.items, background: s.background, buttons: s.buttons, on: s.on, off: s.off, entities: s.entities };
    }
    const r = this.rule(target);
    if (!r) throw new Error(`layout ${target} isn't there any more`);
    const a = await core.get(`/activities/${enc(r.from)}`);
    const pages = (await core.get(`/activities/${enc(r.from)}/ui/pages`)) || [];
    if (pages.length !== 1) throw new Error(`"${nameOf(a?.name) || r.from}" has ${pages.length} pages; layouts can only use one-page activities`);
    const p = pages[0], o = a?.options || {};
    return { name: nameOf(a?.name) || r.name, grid: p.grid || { width: 4, height: 6 }, items: p.items || [], background: p.background || null,
      buttons: o.button_mapping || [], on: o.sequences?.on || [], off: o.sequences?.off || [],
      entities: (o.included_entities || []).map((x) => x.entity_id).filter(Boolean) };
  }

  /** Adds devices to the default activity (a page, button or sequence may only use the activity's devices). */
  async include(core, ids) {
    const a = await core.get(`/activities/${enc(this.stage)}`);
    const inc = (a?.options?.included_entities || []).map((x) => x.entity_id).filter(Boolean);
    const add = [...new Set(ids)].filter((id) => id && !inc.includes(id));
    if (add.length) await core.patch(`/activities/${enc(this.stage)}`, { options: { entity_ids: [...inc, ...add] } });
    return add;
  }

  /**
   * Turns the default activity into a layout: page, buttons, name (the screen first); then the layout's
   * switching steps (or, back to the default layout, the default activity's own start sequence). The
   * activity's own power-off stays as it is. Writes only what differs, so a swap back and forth costs a few requests.
   */
  async swap(target, { devices = true, why = "" } = {}) {
    const { getCore, now, log, warn, runSteps } = this.o;
    const core = getCore();
    const stage = this.stage;
    const t0 = now();
    const notes = [];
    const leaving = this.current;
    try {
      // the default layout as the user left it: taken again each time we leave it (edits made meanwhile are kept)
      if (leaving === "" && this.swapping === null && target !== "") await this.takeSnap(core);
      const prev = await this.source(core, leaving).catch(() => null);
      const src = await this.source(core, target);
      this.swapping = target;
      this.save();
      await this.include(core, src.entities);

      // 1. the page
      const pages = (await core.get(`/activities/${enc(stage)}/ui/pages`)) || [];
      if (pages.length !== 1) throw new Error(`the default activity now has ${pages.length} pages; Smart Layouts need a one-page activity`);
      const page = pages[0];
      const body = { grid: src.grid, items: src.items };
      if (this.o.canBg() && (src.background || page.background)) body.background = src.background || null;
      const same = JSON.stringify([page.grid, page.items || [], page.background || null]) === JSON.stringify([src.grid, src.items, body.background === undefined ? page.background || null : body.background]);
      if (!same) {
        await core.patch(`/activities/${enc(stage)}/ui/pages/${encodeURIComponent(page.page_id)}`, body);
        takeTouched(stage, page.page_id);
      }

      // 2. the physical buttons
      const a = await core.get(`/activities/${enc(stage)}`);
      const have = Object.fromEntries((a?.options?.button_mapping || []).map((b) => [b.button, b]));
      const want = Object.fromEntries((src.buttons || []).map((b) => [b.button, b]));
      for (const btn of new Set([...Object.keys(have), ...Object.keys(want)])) {
        for (const press of PRESSES) {
          const w = want[btn]?.[press] || null, h = have[btn]?.[press] || null;
          if (JSON.stringify(w) === JSON.stringify(h)) continue;
          try {
            if (w) await core.patch(`/activities/${enc(stage)}/buttons/${encodeURIComponent(btn)}`, { [press]: w });
            else await core.request("DELETE", `/activities/${enc(stage)}/buttons/${encodeURIComponent(btn)}/${press}`);
          } catch (e) { notes.push(`${btn} ${press.replace("_", " ")}: ${e.message}`); }
        }
      }

      // 3. the power-off stays the default activity's own (put back if an older build changed it)
      const s = this.snap || { on: [], off: [] };
      if (JSON.stringify(a?.options?.sequences?.off || []) !== JSON.stringify(s.off)) {
        try { await core.patch(`/activities/${enc(stage)}`, { options: { sequences: { on: a?.options?.sequences?.on || s.on, off: s.off } } }); }
        catch (e) { notes.push(`power-off sequence: ${e.message}`); }
      }

      // 4. the name at the top of the screen: "Watch TV - Roku" while the Roku layout is active
      const name = this.label(target);
      if (name && nameOf(a?.name) !== name) {
        try { await core.patch(`/activities/${enc(stage)}`, { name: { en: name } }); } catch (e) { notes.push(`name: ${e.message}`); }
      }

      this.current = target;
      this.swapping = null;
      this.lastSwap = now();
      this.failed = null;
      this.save();
      const ms = now() - t0;

      // 5. the steps (after the screen, so the screen changes as quickly as possible):
      //    the layout left's stop steps, then the new layout's start steps; between two layouts, without what the
      //    new one uses (A's stop) and without what A already did (B's start)
      if (devices) {
        const from = this.rule(leaving), to = this.rule(target);
        const startOf = (r, srcOn) => (!r || r.mode === "controls" ? [] : r.mode === "devices" ? [...seqSteps(srcOn), ...(r.start || [])] : r.start || []);
        const stopOf = (r) => (!r || r.mode === "controls" ? [] : r.stop || []);
        const aStart = startOf(from, prev?.on);
        let stop = stopOf(from), start = startOf(to, src.on);
        if (from && to) {
          const used = new Set(start.filter((x) => x.entity).map((x) => x.entity));
          const done = new Set(aStart.filter((x) => x.cmd).map(stepKey));
          stop = dropSteps(stop, (x) => used.has(x.entity));
          start = dropSteps(start, (x) => done.has(stepKey(x)));
        }
        const run = async (label, steps) => {
          if (!steps.length || !runSteps) return;
          const sum = await runSteps(label, steps);
          if (/: ERROR /.test(sum || "")) notes.push(sum);
        };
        await run(`${this.label(leaving)}: stopping`, stop);
        await run(`${this.label(target)}: starting`, await this.skipOn(core, start, new Set(stepsOn(aStart))));
      }

      // a pick "then back to automatic": its start steps are done, the conditions decide again (see LY_AUTO_GRACE_MS)
      if (this.manual?.auto && this.manual.target === target && !this.manual.release) this.manual.release = now() + LY_AUTO_GRACE_MS;
      this.status = { ...this.status, error: notes.length ? notes.join("; ") : null, at: new Date(now()).toISOString(), ms };
      this.status.history = [{ at: this.status.at, to: this.label(target), why, ms }, ...(this.status.history || [])].slice(0, 6);
      log(`smart layouts: ${this.cfg.name} → ${target || "default"} (${why}) in ${ms} ms${notes.length ? "; " + notes.join("; ") : ""}`);
      return { ok: true, ms, notes };
    } catch (e) {
      this.failed = { target, at: now() };
      this.status.error = e.message;
      warn(`smart layouts: ${this.cfg.name} → ${target || "default"}:`, e.message);
      return { ok: false, error: e.message };
    }
  }

  /** What the default activity is called with a layout active: "Watch TV" / "Watch TV - Roku". */
  base() { return this.snap?.name || this.cfg.name; }
  label(target) { const r = target ? this.rule(target) : null; return (r ? `${this.base()} - ${r.name}` : this.base()).slice(0, LY_LIMITS.name); }

  /** Switching steps without power-on commands for devices already on (or turned on by the layout being replaced); a wait right after a skipped one is skipped too. */
  async skipOn(core, steps, before) {
    const out = [];
    let skipped = false;
    for (const x of steps || []) {
      if (x && "delay" in x && Object.keys(x).length === 1) { if (!skipped) out.push(x); continue; }
      if (x?.cmd && x.entity && isPowerOn(x.cmd)) {
        let on = before.has(x.entity);
        if (!on) { try { on = !OFF_STATES.has(String((await core.get(`/entities/${enc(x.entity)}`))?.attributes?.state || "").toUpperCase()); } catch { on = false; } }
        if (on) { skipped = true; continue; }
      }
      skipped = false;
      out.push(x);
    }
    return out;
  }

  /** A "Change layout" step: to = a layout id, "" (the default one), "next", "prev" or "auto" (follow the conditions again). */
  /** Back to the conditions after a "then back to automatic" pick: the Memory value says auto again too. */
  backToAuto() {
    try { this.o.onAuto?.(this); } catch {}
    this.o.log?.(`smart layouts: ${this.cfg.name}: back to automatic`);
  }

  async pick(to, test, { thenAuto = false } = {}) {
    const ids = ["", ...this.cfg.rules.map((r) => r.id)];
    if (to === "auto") { this.manual = null; this.paused = false; return `${this.cfg.name}: layouts follow the conditions again`; }
    let target = to;
    if (to === "next" || to === "prev") {
      const i = Math.max(0, ids.indexOf(this.manual?.target ?? this.current));
      target = ids[(i + (to === "next" ? 1 : ids.length - 1)) % ids.length];
    } else if (!ids.includes(to)) throw new Error(`${this.cfg.name} has no layout ${to}`);
    // which layout the conditions pick now: the pick holds until that changes
    const cache = new Map();
    let win = "";
    for (const r of this.cfg.rules) if (await matches(r, test, cache)) { win = r.id; break; }
    this.manual = { target, win, ...(thenAuto ? { auto: true } : {}) };
    this.paused = false;
    return this.label(target) + (thenAuto ? ", then back to automatic" : "");
  }

  /** "Put the default back": the default layout now, and no swaps until the default activity is turned off. */
  async restore() {
    const r = await this.swap("", { devices: false, why: "put back from the builder" });
    if (r.ok) this.paused = true;
    return r;
  }

  view() {
    return { ...this.cfg, current: this.current, swapping: this.swapping, paused: this.paused, manual: this.manual?.target ?? null, manualAuto: !!this.manual?.auto,
      label: this.label(this.current), labels: Object.fromEntries(["", ...this.cfg.rules.map((r) => r.id)].map((id) => [id, this.label(id)])),
      snap: this.snap ? { name: this.snap.name, at: this.snap.at, on: this.snap.on } : null, status: this.status };
  }
}

export class SmartLayouts {
  /**
   * @param o.getCore    () => CoreClient
   * @param o.test       async (cond, cache) => boolean (the smart engine's test)
   * @param o.runSteps   async (label, steps) => summary (the smart engine's runSteps)
   * @param o.onScreen   () => activity id   the activity you're using (last opened and still on)
   * @param o.canBg      () => boolean   the remote knows page backgrounds (firmware 2.14+)
   * @param o.busy       (activity) => string|null   why an activity can't be a default one (another feature rewrites its page)
   */
  constructor({ getCore, test, runSteps = null, onScreen = () => null, file, canBg = () => false, busy = () => null, prefix = "self_control.main.", now = () => Date.now(), onAuto = null, log = () => {}, warn = () => {} }) {
    this.file = file;
    this.busy = busy;
    this.o = { getCore, test, runSteps, onScreen, canBg, prefix, now, onAuto, log, warn, save: () => this.save(), again: () => this.refresh() };
    this.sets = [];
    this.busyP = Promise.resolve();
    this.soon = null;
    this.load();
  }

  load() {
    let d = null;
    try { d = readJson(this.file); } catch { return; } // first start
    // 1.7.0-dev12 kept one Smart Layout at the top level
    const list = Array.isArray(d?.sets) ? d.sets : d?.stage ? [{ id: "ls_1", name: d.snap?.name || "Smart Layout", ...d }] : [];
    this.sets = list.map((s) => new LayoutSet({ id: s.id, name: s.name, stage: s.stage, settle: Number.isFinite(s.settle) ? s.settle : LY_SETTLE, var: typeof s.var === "string" ? s.var : "", ...(s.varAuto ? { varAuto: true } : {}), ...(s.switch ? { switch: s.switch } : {}), ...(s.power === "custom" ? { power: "custom" } : {}),
      rules: (s.rules || []).map((r) => ({ id: r.id, name: r.name, if: r.if, from: r.from, mode: r.mode || "steps", ends: r.ends || "back", ...(r.switch ? { switch: r.switch } : {}), start: r.start || r.enter || [], stop: r.stop || [] })) }, s, this.o));
  }
  save() {
    try { writeText(this.file, JSON.stringify({ sets: this.sets.map((s) => s.toJSON()) }, null, 2)); }
    catch (e) { this.o.warn("smart layouts: couldn't save:", e.message); }
  }
  set(id) { return this.sets.find((s) => s.id === id) || null; }
  get enabled() { return this.sets.some((s) => s.active); }

  /** Entities whose events should trigger a check. */
  watched() { const out = new Set(); for (const s of this.sets) s.watched(out); return out; }
  event(id) {
    if (!this.enabled || !this.watched().has(id)) return;
    if (!this.soon) this.soon = setTimeout(() => { this.soon = null; this.refresh(); }, 30); // (a few changes at once: one look)
  }
  /** An activity was opened: if it's a default one, its layout is checked at once. */
  activityOn(id) { if (this.sets.some((s) => s.stage === id)) this.refresh(); }
  /** A default activity was turned off (from the remote's events): put its default layout back at once. */
  activityOff(id) { const s = this.sets.find((x) => x.stage === id); if (s) { s.paused = false; this.refresh(); } }

  refresh() {
    this.busyP = this.busyP.then(async () => { for (const s of this.sets) await s.refresh(); }).catch((e) => this.o.warn("smart layouts:", e.message));
    return this.busyP;
  }


  /**
   * Replaces the setup (already validated). Puts a default activity back to itself if it's no longer a default
   * one (or its shown layout is gone), takes each default layout, checks the layouts' activities have one page,
   * and adds their devices to the default activity up front (so a swap doesn't have to). Returns { errors, notes }.
   */
  async replace(cfg) {
    await this.busyP;
    const core = this.o.getCore();
    if (!core) return { errors: ["not connected to the remote"], notes: [] };
    const errors = [], notes = [];
    const devs = new Map();
    for (const c of cfg.sets) {
      const why = this.busy(c.stage);
      if (why) errors.push(`"${c.name}": ${why}`);
      try {
        const pages = (await core.get(`/activities/${enc(c.stage)}/ui/pages`)) || [];
        if (pages.length !== 1) errors.push(`"${c.name}": the default activity has ${pages.length} pages; pick a one-page activity`);
      } catch (e) { errors.push(`"${c.name}": can't read the default activity: ${e.message}`); }
      const list = [];
      for (const r of c.rules) {
        try {
          const pages = (await core.get(`/activities/${enc(r.from)}/ui/pages`)) || [];
          if (pages.length !== 1) errors.push(`"${c.name}" › "${r.name}": its activity has ${pages.length} pages; pick a one-page activity`);
          const a = await core.get(`/activities/${enc(r.from)}`);
          list.push(...(a?.options?.included_entities || []).map((x) => x.entity_id));
        } catch (e) { errors.push(`"${c.name}" › "${r.name}": can't read its activity: ${e.message}`); }
      }
      devs.set(c.id, list);
    }
    if (errors.length) return { errors, notes };

    // default activities back to themselves before anything changes
    for (const s of this.sets) {
      const c = cfg.sets.find((x) => x.id === s.id);
      const keep = c && c.stage === s.stage && (s.current === "" || c.rules.some((r) => r.id === s.current));
      if ((s.current !== "" || s.swapping !== null) && !keep) {
        const r = await s.swap("", { devices: false, why: "Smart Layouts saved" });
        if (!r.ok) return { errors: [`"${s.cfg.name}": couldn't put the default layout back first: ${r.error}`], notes };
        notes.push(`"${s.cfg.name}": the default layout was put back`);
      }
      // dev15 could put your own power-off on the activity: its own one back
      if (s.cfg.power === "custom" && s.snap?.off && s.current === "" && s.swapping === null) {
        try {
          const a = await core.get(`/activities/${enc(s.stage)}`);
          await core.patch(`/activities/${enc(s.stage)}`, { options: { sequences: { on: a?.options?.sequences?.on || s.snap.on || [], off: s.snap.off } } });
        } catch (e) { notes.push(`"${s.cfg.name}": couldn't put the activity's own power-off back: ${e.message}`); }
      }
    }
    this.sets = cfg.sets.map((c) => {
      const old = this.set(c.id);
      const s = new LayoutSet(c, old && old.stage === c.stage ? old.toJSON() : null, this.o);
      if (old && old.stage === c.stage) { s.status = old.status; s.lastSwap = old.lastSwap; }
      return s;
    });
    for (const s of this.sets) {
      try {
        if (s.current === "" || !s.snap) await s.takeSnap(core);
        const added = await s.include(core, devs.get(s.id) || []);
        // the default layout written as it is (takes off dev21's layout buttons if they're still there)
        if (s.current === "" && s.swapping === null) {
          const last = s.lastSwap, hist = s.status.history;
          const r = await s.swap("", { devices: false, why: "saved" });
          s.lastSwap = last; s.status.history = hist; // not a change of layout
          if (r.ok && r.notes?.length) notes.push(...r.notes.map((n) => `"${s.cfg.name}": ${n}`));
        }
        if (added.length) notes.push(`"${s.cfg.name}": ${added.length} device${added.length > 1 ? "s" : ""} added to the default activity, so the layouts' buttons and pages can use ${added.length > 1 ? "them" : "it"}`);
      } catch (e) { errors.push(`"${s.cfg.name}": ${e.message}`); }
    }
    this.save();
    this.refresh();
    return { errors, notes };
  }

  /**
   * A "Set memory value" step ran: the Smart Layout that follows it makes the layout it names active (its name,
   * "Watch TV - Roku", the default activity's name or "default"), or "auto" lets the conditions decide again.
   */
  async varSet(name, value) {
    const s = this.sets.find((x) => x.cfg.var && x.cfg.var === name);
    if (!s) return "";
    const v = String(value ?? "").trim().toLowerCase();
    const base = s.base().toLowerCase();
    let to;
    if (v === "auto" || v === "automatic") to = "auto";
    else if (v === "" || v === "default" || v === base) to = "";
    else to = s.cfg.rules.find((r) => r.name.toLowerCase() === v || s.label(r.id).toLowerCase() === v)?.id;
    if (to === undefined) throw new Error(`${s.base()} has no layout "${value}" (use ${[s.base(), ...s.cfg.rules.map((r) => r.name)].join(", ")} or auto)`);
    // (the Smart Layout's option: a jump goes back to automatic once its start steps are done)
    return this.pick(s.id, to, { thenAuto: to !== "auto" && !!s.cfg.varAuto });
  }

  /** A "Change layout" step. Returns what it did. */
  /** The layouts with a switch on the remote: [{ id (entity), set, rule, name, auto, start }]. */
  switches() {
    const out = [];
    // the default activity's own screen: held whatever the conditions say, until you leave it (then automatic)
    for (const s of this.sets) if (s.cfg.switch) out.push({ id: homeSwitchId(s.id), set: s.id, rule: "", name: s.base(), auto: false, start: !!s.cfg.switch.start, stage: s.cfg.stage });
    for (const s of this.sets) for (const r of s.cfg.rules) if (r.switch) out.push({ id: layoutSwitchId(r.id), set: s.id, rule: r.id, name: s.label(r.id), auto: r.switch.auto !== false, start: !!r.switch.start, stage: s.cfg.stage });
    return out;
  }
  /** A layout's switch pressed: (the default activity on first, if asked) the layout, then automatic if asked. */
  async pressSwitch(entityId) {
    const w = this.switches().find((x) => x.id === entityId);
    if (!w) throw new Error(`no layout switch ${entityId}`);
    if (w.start) {
      const core = this.o.getCore();
      let on = false;
      try { on = (await core.get(`/entities/${encodeURI(w.stage)}`))?.attributes?.state === "ON"; } catch {}
      if (!on) await core.request("PUT", `/entities/${encodeURI(w.stage)}/command`, { cmd_id: "activity.on" });
    }
    return this.pick(w.set, w.rule, { thenAuto: w.auto });
  }

  async pick(id, to, opts = {}) {
    const s = this.set(id);
    if (!s) throw new Error(`no Smart Layout ${id}`);
    let off = false;
    if (to !== "auto") {
      const core = this.o.getCore();
      off = core ? (await core.get(`/entities/${enc(s.stage)}`).catch(() => null))?.attributes?.state !== "ON" : true;
      if (off) s.waitOn = this.o.now(); // e.g. a Smart Control that starts the activity, then picks a layout
    }
    const said = await s.pick(to, this.o.test, opts);
    s.lastSwap = 0; // a button press shouldn't wait
    this.refresh();
    if (off) return `${said} (when ${s.base()} is on)`;
    return to !== "auto" && this.o.onScreen() !== s.stage ? said + " (shown when you open it again)" : said;
  }

  /** "Put the default back" for one Smart Layout. */
  async restore(id) {
    const s = this.set(id);
    if (!s) return { ok: false, error: "no such Smart Layout" };
    await this.busyP;
    return s.restore();
  }

  view() { return { sets: this.sets.map((s) => s.view()), limits: LY_LIMITS }; }
}
