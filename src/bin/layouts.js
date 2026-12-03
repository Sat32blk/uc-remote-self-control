// Smart Layouts: one activity stays on screen and becomes another. The remote only switches its screen to
// an activity when you press a button that starts it, so macros and triggers can't bring another activity
// up. Instead you pick a DEFAULT activity (one page) and layouts; while that activity is the one on screen
// and a layout's condition matches, the layout's activity's page (grid, icons, widgets, background) and
// physical buttons are copied into the default activity, and the steps you set run (and, optionally, the
// devices it needs are turned on and inputs switched). When no layout matches (or the default activity is
// turned off) the default layout is put back. You can have several Smart Layouts, each with its own default
// activity.
//
// Tested on a Remote 3, firmware 2.14 (2026-12-02): a one-page activity's page rewritten while on screen
// is redrawn in place; buttons remapped while running work at once; devices added to a running activity
// are accepted without a message; a renamed activity's header changes at once. On activities with several
// pages any page change jumps back to page 1, so only one-page activities take part.
//
// Config (layouts.json): { sets: [ SET ] }
// SET: { id: "ls_…", name, stage: <activity id>, rename: true, skipOn: true, back: [steps run when the default layout comes back],
//   power: "auto"|"custom", powerOff: [...]   (the default layout's power-off: the activity's own, or yours),
//   rules: [ { id: "ly_…", name, if: COND, from: <activity id>, mode: "controls"|"devices", turnOff: bool, ends: "back"|"stay",
//              enter: [steps], leave: [steps], power: "auto"|"custom", powerOff: [ {cmd, entity, params?} | {delay} ] } ],
//   snap: { name, page_id, grid, items, background, buttons, on, off, entities, at },   the default layout
//   current: "" | <rule id>,  swapping: null | "" | <rule id> (a swap that didn't finish) }
// if: "manual" = no condition: only shown when picked with a "Change layout" step.
// Steps are Smart Control steps (run by the smart engine). skipOn: power-on commands in switching steps are
// skipped for devices that are already on, or that the layout being replaced turned on (so nothing is
// power-cycled: an IR device can't say it's on, and a toggle would turn it off).
// Each Smart Layout is also an entity on the remote (a select, "Change Smart Layout: <name>"): picking a
// layout there jumps to it the way a Change layout step does. mode "steps": no automatic device handling, only
// the layout's own steps (the builder starts them from its activity's start sequence).
// A "Change layout" step ({ layout: <set id>, to: <rule id> | "" | "next" | "prev" | "auto" }) picks a layout
// by hand: it holds until you pick again, pick "auto", turn the activity off, or the conditions pick another layout.
import { vCond } from "./smart.js";
import { takeTouched } from "./core.js";
import { readJson, writeText } from "./safefile.js";
import { sleep } from "./util.js";

export const LY_LIMITS = { sets: 8, rules: 12, steps: 30, name: 40 };
export const LY_MIN_SWAP_MS = Number(process.env.UC_SELF_LY_SWAP_MS ?? 1500);
const SET_RE = /^ls_[a-z0-9_]{1,40}$/;
const ID_RE = /^ly_[a-z0-9_]{1,40}$/;
const PRESSES = ["short_press", "long_press", "double_press"];
const str = (v, max = 120) => (typeof v === "string" ? v.slice(0, max) : "");
const nameOf = (n) => (n && typeof n === "object" ? n.en || Object.values(n)[0] || "" : n || "");
const enc = (id) => encodeURI(id);

/** A layout's own power-off steps (device commands and waits) as the remote's sequence steps. */
export const toSequence = (steps) => (steps || []).map((s) => ("delay" in s ? { type: "delay", delay: Math.max(0, Math.min(Number(s.delay) || 0, 60000)) }
  : { type: "command", command: { entity_id: s.entity, cmd_id: s.cmd, ...(s.params && Object.keys(s.params).length ? { params: s.params } : {}) } }));

function vSteps(list, at, errors, vActions) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) { errors.push(`${at}: steps must be a list`); return []; }
  if (list.length > LY_LIMITS.steps) errors.push(`${at}: at most ${LY_LIMITS.steps} steps`);
  if (list.length) vActions?.(list, at, errors);
  return list.slice(0, LY_LIMITS.steps);
}

/** Power-off steps become the remote's own sequence: only device commands and waits. */
function checkPowerOff(list, at, errors) {
  list.forEach((p, pi) => {
    const ok = p && typeof p === "object" && (("delay" in p && Object.keys(p).length === 1) || (p.cmd && p.entity && Object.keys(p).every((k) => ["cmd", "entity", "params"].includes(k))));
    if (!ok) errors.push(`${at} step ${pi + 1}: only device commands and waits can go in the remote's power-off sequence`);
  });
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
  const setIds = new Set(), ruleIds = new Set(), used = new Set();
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
    const back = vSteps(s?.back, `${sat}, back to the default layout`, errors, ctx.vActions);
    const spower = s?.power === "custom" ? "custom" : "auto";
    const spowerOff = spower === "custom" ? vSteps(s?.powerOff, `${sat}, power off with the default layout`, errors, ctx.vActions) : [];
    checkPowerOff(spowerOff, `${sat}, power off with the default layout`, errors);
    const rules = list.slice(0, LY_LIMITS.rules).map((r, i) => {
      const name = str(r?.name, 40).trim();
      const at = `${sat} › ${name ? `"${name}"` : `layout ${i + 1}`}`;
      if (!name) errors.push(`${at}: give it a name`);
      const rid = String(r?.id || "");
      if (!ID_RE.test(rid)) errors.push(`${at}: id must look like ly_name`);
      if (ruleIds.has(rid)) errors.push(`${at}: two layouts have the id ${rid}`);
      ruleIds.add(rid);
      if (r?.if === undefined) errors.push(`${at}: needs a condition (or "manual": only with a Change layout step)`); else if (r.if !== "manual") cond(r.if, at, errors);
      const from = str(r?.from, 200);
      if (!from) errors.push(`${at}: pick the activity whose screen and buttons it uses`);
      else if (stages.has(from)) errors.push(`${at}: pick an activity that isn't a Smart Layout's default activity`);
      const mode = ["devices", "steps"].includes(r?.mode) ? r.mode : "controls";
      const ends = r?.ends === "stay" ? "stay" : "back";
      const power = r?.power === "custom" ? "custom" : "auto";
      const powerOff = power === "custom" ? vSteps(r?.powerOff, `${at}, power off`, errors, ctx.vActions) : [];
      checkPowerOff(powerOff, `${at}, power off`, errors);
      return { id: rid, name, if: r?.if, from, mode, turnOff: mode !== "controls" && !!r?.turnOff, ends,
        enter: vSteps(r?.enter, `${at}, switching to it`, errors, ctx.vActions), leave: vSteps(r?.leave, `${at}, switching away`, errors, ctx.vActions), power, powerOff };
    });
    return { id, name: sname, stage, rename: s?.rename !== false, skipOn: s?.skipOn !== false, back, power: spower, powerOff: spowerOff, rules };
  });
  return { errors, cfg: { sets } };
}

/** The devices a layout turns on: those its start sequence sends commands to. */
export const seqEntities = (seq) => [...new Set((seq || []).filter((s) => s?.type === "command" && s.command?.entity_id).map((s) => s.command.entity_id))];
const isPowerOn = (cmd) => /(^|\.)(on|toggle|power_on|power_toggle|turn_on)$/i.test(cmd || "") || /^(POWER|POWER_ON|POWER_TOGGLE|ON)$/i.test(cmd || "");
/** The devices a list of Smart Control steps powers on. */
const stepsOn = (steps) => (steps || []).filter((x) => x?.cmd && x.entity && isPowerOn(x.cmd)).map((x) => x.entity);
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
    this.manual = null; // { target, win }: picked with a "Change layout" step; holds while the conditions pick `win`
    this.status = { stageOn: false, onScreen: false, conds: {}, error: null, at: null, ms: null, history: [] };
    this.lastSwap = 0;
    this.failed = null;
    this.retry = null;
  }
  get id() { return this.cfg.id; }
  get stage() { return this.cfg.stage; }
  get active() { return !!this.stage && (this.cfg.rules.length > 0 || this.current !== "" || this.swapping !== null); }
  rule(id) { return this.cfg.rules.find((r) => r.id === id) || null; }
  toJSON() { return { ...this.cfg, snap: this.snap, current: this.current, swapping: this.swapping }; }
  save() { this.o.save(); }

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
    const seen = on && onScreen() === this.stage;
    this.status.stageOn = on;
    this.status.onScreen = seen;
    const cache = new Map();
    const conds = {};
    let win = null;
    for (const r of this.cfg.rules) {
      const ok = await matches(r, test, cache);
      conds[r.id] = ok;
      if (ok && !win) win = r;
    }
    this.status.conds = conds;
    if (!on) {
      this.paused = false;
      this.manual = null;
      if (this.current !== "" || this.swapping !== null) await this.swap("", { devices: false, why: "the default activity is off" });
      return;
    }
    // only while the default activity is the one you're using: another activity on screen leaves it as it is
    if (!seen && this.swapping === null) return;
    if (this.paused || !this.cfg.rules.length && this.swapping === null && this.current === "") return;
    const cur = this.rule(this.current);
    let target = win ? win.id : cur?.ends === "stay" ? cur.id : "";
    if (this.manual) {
      if (this.manual.win === (win?.id ?? "")) target = this.manual.target; // picked by hand: holds until the conditions change
      else this.manual = null;
    }
    if (target === this.current && this.swapping === null) return;
    const t = now();
    if (this.failed?.target === target && t - this.failed.at < 10000) return; // don't hammer the remote after an error
    if (t - this.lastSwap < LY_MIN_SWAP_MS) {
      if (!this.retry) this.retry = setTimeout(() => { this.retry = null; this.o.again(); }, LY_MIN_SWAP_MS - (t - this.lastSwap) + 20);
      return;
    }
    const why = this.manual ? "picked with a button" : win ? `"${win.name}" matches` : cur ? `"${cur.name}" stopped matching` : "nothing matches";
    await this.swap(target, { devices: seen, why });
  }

  /** Reads the default activity as it is now: its page, buttons, sequences, devices, name. */
  async takeSnap(core) {
    const a = await core.get(`/activities/${enc(this.stage)}`);
    const pages = (await core.get(`/activities/${enc(this.stage)}/ui/pages`)) || [];
    if (pages.length !== 1) throw new Error(`the default activity has ${pages.length} pages; Smart Layouts need a one-page activity`);
    const p = pages[0], o = a?.options || {};
    this.snap = {
      name: nameOf(a?.name), page_id: p.page_id, grid: p.grid || { width: 4, height: 6 }, items: p.items || [], background: p.background || null,
      buttons: o.button_mapping || [], on: o.sequences?.on || [],
      // with your own default power-off on the activity, its own one is what was saved before
      off: this.cfg.power === "custom" && this.snap?.off ? this.snap.off : o.sequences?.off || [],
      entities: (o.included_entities || []).map((x) => x.entity_id).filter(Boolean), at: new Date(this.o.now()).toISOString()
    };
    return this.snap;
  }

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
      buttons: o.button_mapping || [], on: o.sequences?.on || [], off: r.power === "custom" ? toSequence(r.powerOff) : o.sequences?.off || [],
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
   * Turns the default activity into a layout: page, buttons, off sequence, name (the screen first); then the
   * steps of the layout it leaves, the device transition, and the steps of the layout it switches to.
   * Writes only what differs, so a swap back and forth costs a few requests.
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
      await this.include(core, [...src.entities, ...seqEntities(src.off)]);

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

      // 3. the off sequence. Automatic: the layout's own, then the default one's for devices it doesn't cover,
      //    so turning the activity off turns off what this layout uses. Custom: exactly the steps you set.
      //    (The start sequence stays the default one's.)
      const s = this.snap || { on: [], off: [] };
      const custom = this.rule(target)?.power === "custom";
      const covered = new Set(seqEntities(src.off));
      const off = !target ? this.defaultOff() : custom ? src.off : [...src.off, ...s.off.filter((x) => x?.type !== "command" || !covered.has(x.command?.entity_id))];
      if (JSON.stringify(a?.options?.sequences?.off || []) !== JSON.stringify(off)) {
        try { await core.patch(`/activities/${enc(stage)}`, { options: { sequences: { on: a?.options?.sequences?.on || s.on, off } } }); }
        catch (e) { notes.push(`power-off sequence: ${e.message}`); }
      }

      // 4. the name at the top of the screen
      const base = s.name || nameOf(a?.name);
      const name = (target && this.cfg.rename ? `${base} · ${this.rule(target)?.name || src.name}` : base).slice(0, LY_LIMITS.name);
      if (name && nameOf(a?.name) !== name) {
        try { await core.patch(`/activities/${enc(stage)}`, { name: { en: name } }); } catch (e) { notes.push(`name: ${e.message}`); }
      }

      this.current = target;
      this.swapping = null;
      this.lastSwap = now();
      this.failed = null;
      this.save();
      const ms = now() - t0;

      // 5. steps and devices (after the screen, so the screen changes as quickly as possible)
      if (devices) {
        const from = this.rule(leaving), to = this.rule(target);
        const run = async (label, steps) => {
          if (!steps?.length || !runSteps) return;
          const sum = await runSteps(label, steps);
          if (/: ERROR /.test(sum || "")) notes.push(sum);
        };
        // the devices the layout being left turned on
        const before = new Set(from ? [...(from.mode === "devices" ? seqEntities(prev?.on) : []), ...stepsOn(from.enter)] : [...seqEntities(this.snap?.on), ...stepsOn(this.cfg.back)]);
        await run(`${this.cfg.name}: leaving ${from?.name || "the default layout"}`, from?.leave);
        const how = to || from;
        if (how?.mode === "devices" && prev) await this.transition(core, prev, src, !!how.turnOff, notes);
        const steps = to ? to.enter : this.cfg.back;
        await run(`${this.cfg.name}: switching to ${to?.name || "the default layout"}`, this.cfg.skipOn === false ? steps : await this.skipOn(core, steps, before));
        // "turn off what only the replaced layout used" (own steps): its power-off steps for those devices
        if (how?.turnOff && how.mode !== "devices" && prev) {
          const after = new Set(to ? [...stepsOn(to.enter)] : [...seqEntities(this.snap?.on), ...stepsOn(this.cfg.back)]);
          const gone = new Set([...before].filter((id) => !after.has(id)));
          const offSeq = leaving ? prev.off : this.defaultOff();
          const offSteps = offSeq.filter((x) => x?.type === "command" && gone.has(x.command?.entity_id)).map((x) => ({ cmd: x.command.cmd_id, entity: x.command.entity_id, ...(x.command.params ? { params: x.command.params } : {}) }));
          if (offSteps.length) await run(`${this.cfg.name}: turning off what ${from?.name || "the default layout"} used`, offSteps);
        }
      }

      this.status = { ...this.status, error: notes.length ? notes.join("; ") : null, at: new Date(now()).toISOString(), ms };
      this.status.history = [{ at: this.status.at, to: target ? this.rule(target)?.name || target : "default", why, ms }, ...(this.status.history || [])].slice(0, 6);
      log(`smart layouts: ${this.cfg.name} → ${target || "default"} (${why}) in ${ms} ms${notes.length ? "; " + notes.join("; ") : ""}`);
      return { ok: true, ms, notes };
    } catch (e) {
      this.failed = { target, at: now() };
      this.status.error = e.message;
      warn(`smart layouts: ${this.cfg.name} → ${target || "default"}:`, e.message);
      return { ok: false, error: e.message };
    }
  }

  /** The default layout's power-off sequence: the activity's own, or yours. */
  defaultOff() { return this.cfg.power === "custom" ? toSequence(this.cfg.powerOff) : this.snap?.off || []; }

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

  /** Writes the default layout's power-off on the activity (when it's showing its own layout). */
  async applyDefaultOff(core) {
    const a = await core.get(`/activities/${enc(this.stage)}`);
    const off = this.defaultOff();
    if (JSON.stringify(a?.options?.sequences?.off || []) !== JSON.stringify(off)) await core.patch(`/activities/${enc(this.stage)}`, { options: { sequences: { on: a?.options?.sequences?.on || this.snap?.on || [], off } } });
  }

  /**
   * From one layout's devices to another's: the new layout's start steps, except powering on a device that is
   * already on (or that the layout we left was using: an IR device can't say, and a toggle would turn it off);
   * a delay right after a skipped step is skipped too. With turnOff, the devices only the old layout used get
   * the old layout's off steps.
   */
  async transition(core, prev, next, turnOff, notes) {
    const before = new Set(seqEntities(prev.on));
    const isOn = async (id) => { try { return !OFF_STATES.has(String((await core.get(`/entities/${enc(id)}`))?.attributes?.state || "").toUpperCase()); } catch { return false; } };
    const run = async (steps, keep) => {
      let skipped = false;
      for (const st of steps || []) {
        if (st?.type === "delay") { if (!skipped) await sleep(Math.min(Number(st.delay) || 0, 10000)); continue; }
        if (st?.type !== "command" || !st.command?.entity_id) continue;
        const c = st.command;
        if (!keep(c)) { skipped = true; continue; }
        try { await core.request("PUT", `/entities/${enc(c.entity_id)}/command`, { cmd_id: c.cmd_id, ...(c.params ? { params: c.params } : {}) }); skipped = false; }
        catch (e) { notes.push(`${c.entity_id} ${c.cmd_id}: ${e.message}`); skipped = false; }
      }
    };
    // which devices are on already, read before the steps start (the remote is asked once per device)
    const onNow = new Map();
    for (const id of seqEntities(next.on)) if (!before.has(id)) onNow.set(id, await isOn(id));
    await run(next.on, (c) => !isPowerOn(c.cmd_id) || (!before.has(c.entity_id) && !onNow.get(c.entity_id)));
    if (turnOff) {
      const after = new Set(seqEntities(next.on));
      const gone = new Set([...before].filter((id) => !after.has(id)));
      if (gone.size) await run(prev.off, (c) => gone.has(c.entity_id));
    }
  }

  /** A "Change layout" step: to = a layout id, "" (the default one), "next", "prev" or "auto" (follow the conditions again). */
  async pick(to, test) {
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
    this.manual = { target, win };
    this.paused = false;
    return `${this.cfg.name}: ${target ? this.rule(target)?.name : "the default layout"}`;
  }

  /** "Put the default back": the default layout now, and no swaps until the default activity is turned off. */
  async restore() {
    const r = await this.swap("", { devices: false, why: "put back from the builder" });
    if (r.ok) this.paused = true;
    return r;
  }

  view() {
    return { ...this.cfg, current: this.current, swapping: this.swapping, paused: this.paused, manual: this.manual?.target ?? null,
      snap: this.snap ? { name: this.snap.name, at: this.snap.at, on: this.snap.on, off: this.snap.off } : null, status: this.status };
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
  constructor({ getCore, test, runSteps = null, onScreen = () => null, file, canBg = () => false, busy = () => null, publish = null, now = () => Date.now(), log = () => {}, warn = () => {} }) {
    this.file = file;
    this.publishFn = publish; // (entity id, attributes): the remote entities' current choice
    this.published = new Map();
    this.busy = busy;
    this.o = { getCore, test, runSteps, onScreen, canBg, now, log, warn, save: () => this.save(), again: () => this.refresh() };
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
    this.sets = list.map((s) => new LayoutSet({ id: s.id, name: s.name, stage: s.stage, rename: s.rename !== false, skipOn: s.skipOn !== false, back: s.back || [], power: s.power || "auto", powerOff: s.powerOff || [],
      rules: (s.rules || []).map((r) => ({ enter: [], leave: [], power: "auto", powerOff: [], ...r })) }, s, this.o));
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
    if (!this.soon) this.soon = setTimeout(() => { this.soon = null; this.refresh(); }, 150);
  }
  /** An activity was opened: if it's a default one, its layout is checked at once. */
  activityOn(id) { if (this.sets.some((s) => s.stage === id)) this.refresh(); }
  /** A default activity was turned off (from the remote's events): put its default layout back at once. */
  activityOff(id) { const s = this.sets.find((x) => x.stage === id); if (s) { s.paused = false; this.refresh(); } }

  refresh() {
    this.busyP = this.busyP.then(async () => { for (const s of this.sets) await s.refresh(); this.publish(); }).catch((e) => this.o.warn("smart layouts:", e.message));
    return this.busyP;
  }
  /** Sends each remote entity's choice when it changed. */
  publish() {
    if (!this.publishFn) return;
    for (const s of this.sets) {
      const id = SmartLayouts.entityId(s.id), a = this.entityAttrs(s), j = JSON.stringify(a);
      if (this.published.get(id) === j) continue;
      this.published.set(id, j);
      try { this.publishFn(id, a); } catch (e) { this.o.warn("smart layouts: entity", e.message); }
    }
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
          if (r.power === "custom") list.push(...r.powerOff.filter((p) => p.entity).map((p) => p.entity));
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
      // your own default power-off off the activity again: its own one back (written again below if still wanted)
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
        const added = await s.include(core, [...(devs.get(s.id) || []), ...s.cfg.powerOff.filter((p) => p.entity).map((p) => p.entity)]);
        if (s.current === "") await s.applyDefaultOff(core);
        if (added.length) notes.push(`"${s.cfg.name}": ${added.length} device${added.length > 1 ? "s" : ""} added to the default activity, so its buttons, page and power-off can use ${added.length > 1 ? "them" : "it"}`);
      } catch (e) { errors.push(`"${s.cfg.name}": ${e.message}`); }
    }
    this.save();
    this.refresh();
    return { errors, notes };
  }

  /** The remote entity of a Smart Layout: a select to jump to any layout. */
  static entityId(setId) { return "layout_" + setId.replace(/^ls_/, ""); }
  entityOptions(s) { return ["Automatic", `${s.snap?.name || s.cfg.name} (default)`, ...s.cfg.rules.map((r) => r.name)]; }
  entityAttrs(s) {
    const opts = this.entityOptions(s);
    const t = s.manual?.target;
    return { state: "ON", options: opts, current_option: t == null ? "Automatic" : t === "" ? opts[1] : s.rule(t)?.name || "Automatic" };
  }
  /** A command from the remote entity (select_option / next / previous / first / last). */
  async entityCommand(setId, cmd, params = {}) {
    const s = this.set(setId);
    if (!s) throw new Error(`no Smart Layout ${setId}`);
    const opts = this.entityOptions(s);
    let to;
    if (cmd === "select_option") {
      const i = opts.findIndex((o) => o.toLowerCase() === String(params.option ?? "").toLowerCase());
      if (i < 0) throw new Error(`${s.cfg.name} has no layout "${params.option}"`);
      to = i === 0 ? "auto" : i === 1 ? "" : s.cfg.rules[i - 2].id;
    } else if (cmd === "select_next") to = "next";
    else if (cmd === "select_previous") to = "prev";
    else if (cmd === "select_first") to = "auto";
    else if (cmd === "select_last") to = s.cfg.rules.at(-1)?.id ?? "";
    else throw new Error(`unknown command ${cmd}`);
    return this.pick(setId, to);
  }

  /** A "Change layout" step. Returns what it did (for the step's log). */
  async pick(id, to) {
    const s = this.set(id);
    if (!s) throw new Error(`no Smart Layout ${id}`);
    if (to !== "auto") {
      const core = this.o.getCore();
      const on = core ? (await core.get(`/entities/${enc(s.stage)}`).catch(() => null))?.attributes?.state === "ON" : false;
      if (!on) throw new Error(`${s.cfg.name}: its default activity isn't on`);
    }
    const said = await s.pick(to, this.o.test);
    this.publish();
    s.lastSwap = 0; // a button press shouldn't wait
    this.refresh();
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
