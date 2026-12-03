// Smart Layouts: one activity stays on screen and becomes another. The remote only switches its screen to
// an activity when you press a button that starts it, so macros and triggers can't bring another activity
// up. Instead you pick a DEFAULT activity (one page) and rules; when a rule matches, its activity's page
// (grid, icons, widgets, background) and physical buttons are copied into the default activity while it's
// on screen, and optionally the devices it needs are turned on and inputs switched. When no rule matches
// (or the default activity is turned off) the default layout is put back.
//
// Tested on a Remote 3, firmware 2.14 (2026-12-02): a one-page activity's page rewritten while on screen
// is redrawn in place; buttons remapped while running work at once; devices added to a running activity
// are accepted without a message; a renamed activity's header changes at once. On activities with several
// pages any page change jumps back to page 1, so only one-page activities take part.
//
// Config (layouts.json):
// { stage: <activity id>, rename: true,
//   rules: [ { id: "ly_…", name, if: COND, from: <activity id>, mode: "controls"|"devices", turnOff: bool, ends: "back"|"stay" } ],
//   snap: { name, page_id, grid, items, background, buttons, on, off, entities, at },   the default layout
//   current: "" | <rule id>,  swapping: null | "" | <rule id> (a swap that didn't finish) }
import { vCond } from "./smart.js";
import { takeTouched } from "./core.js";
import { readJson, writeText } from "./safefile.js";
import { sleep } from "./util.js";

export const LY_LIMITS = { rules: 12, name: 40 };
export const LY_MIN_SWAP_MS = Number(process.env.UC_SELF_LY_SWAP_MS ?? 1500);
const ID_RE = /^ly_[a-z0-9_]{1,40}$/;
const PRESSES = ["short_press", "long_press", "double_press"];
const str = (v, max = 120) => (typeof v === "string" ? v.slice(0, max) : "");
const nameOf = (n) => (n && typeof n === "object" ? n.en || Object.values(n)[0] || "" : n || "");
const enc = (id) => encodeURI(id);

/** Validates what the builder sends. Returns { errors, cfg: { stage, rename, rules } }. */
export function validateLayouts(body) {
  const errors = [];
  const stage = str(body?.stage, 200);
  const list = Array.isArray(body?.rules) ? body.rules : [];
  if (list.length && !stage) errors.push("pick the default activity");
  if (list.length > LY_LIMITS.rules) errors.push(`at most ${LY_LIMITS.rules} layouts`);
  const seen = new Set();
  const rules = list.slice(0, LY_LIMITS.rules).map((r, i) => {
    const name = str(r?.name, 40).trim();
    const at = name ? `"${name}"` : `layout ${i + 1}`;
    if (!name) errors.push(`${at}: give it a name`);
    const id = String(r?.id || "");
    if (!ID_RE.test(id)) errors.push(`${at}: id must look like ly_name`);
    if (seen.has(id)) errors.push(`${at}: two layouts have the id ${id}`);
    seen.add(id);
    if (r?.if === undefined) errors.push(`${at}: needs a condition`); else vCond(r.if, at, errors);
    const from = str(r?.from, 200);
    if (!from) errors.push(`${at}: pick the activity whose screen and buttons it uses`);
    else if (from === stage) errors.push(`${at}: pick another activity than the default one`);
    const mode = r?.mode === "devices" ? "devices" : "controls";
    const ends = r?.ends === "stay" ? "stay" : "back";
    return { id, name, if: r?.if, from, mode, turnOff: mode === "devices" && !!r?.turnOff, ends };
  });
  return { errors, cfg: { stage: rules.length || stage ? stage : "", rename: body?.rename !== false, rules } };
}

/** The devices a layout turns on: those its start sequence sends commands to. */
export const seqEntities = (seq) => [...new Set((seq || []).filter((s) => s?.type === "command" && s.command?.entity_id).map((s) => s.command.entity_id))];
const isPower = (cmd) => /(^|\.)(on|off|toggle|power_on|power_off|power_toggle|turn_on|turn_off)$/i.test(cmd || "") || /^(POWER|POWER_ON|POWER_OFF|POWER_TOGGLE|ON|OFF)$/i.test(cmd || "");
const OFF_STATES = new Set(["OFF", "STANDBY", "UNAVAILABLE", "UNKNOWN", ""]);

export class SmartLayouts {
  /**
   * @param o.getCore    () => CoreClient
   * @param o.test       async (cond, cache) => boolean (the smart engine's test)
   * @param o.canBg      () => boolean   the remote knows page backgrounds (firmware 2.14+)
   * @param o.busy       (activity) => string|null   why an activity can't be the default one (another feature rewrites its page)
   */
  constructor({ getCore, test, file, canBg = () => false, busy = () => null, now = () => Date.now(), log = () => {}, warn = () => {} }) {
    Object.assign(this, { getCore, test, file, canBg, busy, now, log, warn });
    this.cfg = { stage: "", rename: true, rules: [] };
    this.snap = null;
    this.current = "";
    this.swapping = null;
    this.paused = false; // "Put the default back" pressed: no swaps until the default activity is turned off
    this.status = { stageOn: false, conds: {}, error: null, at: null, ms: null, history: [] };
    this.lastSwap = 0;
    this.failed = null; // { target, at }
    this.busyP = Promise.resolve();
    this.soon = null;
    this.load();
  }

  load() {
    try {
      const d = readJson(this.file);
      this.cfg = { stage: str(d.stage, 200), rename: d.rename !== false, rules: Array.isArray(d.rules) ? d.rules : [] };
      this.snap = d.snap && typeof d.snap === "object" ? d.snap : null;
      this.current = typeof d.current === "string" ? d.current : "";
      this.swapping = d.swapping ?? null;
    } catch { /* first start */ }
  }
  save() {
    try { writeText(this.file, JSON.stringify({ ...this.cfg, snap: this.snap, current: this.current, swapping: this.swapping }, null, 2)); }
    catch (e) { this.warn("smart layouts: couldn't save:", e.message); }
  }
  get enabled() { return !!this.cfg.stage && this.cfg.rules.length > 0; }
  rule(id) { return this.cfg.rules.find((r) => r.id === id) || null; }

  /** Entities whose events should trigger a check. */
  watched() {
    const out = new Set();
    const walk = (c) => { if (!c || typeof c !== "object") return; if (c.entity) out.add(c.entity); if (c.activity_on) out.add(c.activity_on); for (const k of ["all", "any"]) (c[k] || []).forEach(walk); if (c.not) walk(c.not); };
    for (const r of this.cfg.rules) walk(r.if);
    if (this.cfg.stage) out.add(this.cfg.stage);
    return out;
  }
  event(id) {
    if (!this.enabled && this.swapping === null && !this.current) return;
    if (!this.watched().has(id)) return;
    if (!this.soon) this.soon = setTimeout(() => { this.soon = null; this.refresh(); }, 150);
  }
  /** The default activity was turned off (from the remote's events): put the default back at once. */
  activityOff(id) { if (id === this.cfg.stage) { this.paused = false; this.refresh(); } }

  refresh() {
    this.busyP = this.busyP.then(() => this._refresh()).catch((e) => this.warn("smart layouts:", e.message));
    return this.busyP;
  }

  async decide(cache) {
    const conds = {};
    let win = null;
    for (const r of this.cfg.rules) {
      let ok = false;
      try { ok = !!(await this.test(r.if, cache)); } catch { ok = false; }
      conds[r.id] = ok;
      if (ok && !win) win = r;
    }
    return { conds, win };
  }

  async _refresh() {
    const core = this.getCore();
    const stage = this.cfg.stage;
    if (!core || !stage) return;
    let on = false;
    try { on = (await core.get(`/entities/${enc(stage)}`))?.attributes?.state === "ON"; } catch (e) { this.status.error = `can't read the default activity: ${e.message}`; return; }
    this.status.stageOn = on;
    const cache = new Map();
    const { conds, win } = await this.decide(cache);
    this.status.conds = conds;
    if (!on) {
      this.paused = false;
      if (this.current !== "" || this.swapping !== null) await this.swap("", { devices: false, why: "the default activity is off" });
      return;
    }
    if (this.paused || !this.enabled) return;
    const cur = this.rule(this.current);
    const target = win ? win.id : cur?.ends === "stay" ? cur.id : "";
    if (target === this.current && this.swapping === null) return;
    const now = this.now();
    if (this.failed?.target === target && now - this.failed.at < 10000) return; // don't hammer the remote after an error
    if (now - this.lastSwap < LY_MIN_SWAP_MS) {
      if (!this.retry) this.retry = setTimeout(() => { this.retry = null; this.refresh(); }, LY_MIN_SWAP_MS - (now - this.lastSwap) + 20);
      return;
    }
    await this.swap(target, { devices: true, why: win ? `"${win.name}" matches` : cur ? `"${cur.name}" stopped matching` : "nothing matches" });
  }

  /** Reads the default activity as it is now: its page, buttons, sequences, devices, name. */
  async takeSnap(core) {
    const stage = this.cfg.stage;
    const a = await core.get(`/activities/${enc(stage)}`);
    const pages = (await core.get(`/activities/${enc(stage)}/ui/pages`)) || [];
    if (pages.length !== 1) throw new Error(`the default activity has ${pages.length} pages; Smart Layouts need a one-page activity`);
    const p = pages[0], o = a?.options || {};
    this.snap = {
      name: nameOf(a?.name), page_id: p.page_id, grid: p.grid || { width: 4, height: 6 }, items: p.items || [], background: p.background || null,
      buttons: o.button_mapping || [], on: o.sequences?.on || [], off: o.sequences?.off || [],
      entities: (o.included_entities || []).map((x) => x.entity_id).filter(Boolean), at: new Date(this.now()).toISOString()
    };
    return this.snap;
  }

  /** What a layout looks like: "" = the default one (the snapshot), else the rule's activity as it is now. */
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

  /** Adds devices to the default activity (a page or button may only use the activity's devices). */
  async include(core, ids) {
    const a = await core.get(`/activities/${enc(this.cfg.stage)}`);
    const inc = (a?.options?.included_entities || []).map((x) => x.entity_id).filter(Boolean);
    const add = [...new Set(ids)].filter((id) => id && !inc.includes(id));
    if (add.length) await core.patch(`/activities/${enc(this.cfg.stage)}`, { options: { entity_ids: [...inc, ...add] } });
    return add;
  }

  /**
   * Turns the default activity into a layout: page, buttons, off sequence, name; then (devices) runs the
   * transition. Writes only what differs, so a swap back and forth costs a few requests.
   */
  async swap(target, { devices = true, why = "" } = {}) {
    const core = this.getCore();
    const stage = this.cfg.stage;
    const t0 = this.now();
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
      if (this.canBg() && (src.background || page.background)) body.background = src.background || null;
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

      // 3. the off sequence: the layout's own, then the default one's for devices it doesn't cover,
      //    so turning the activity off turns off what this layout uses (the start sequence stays the default one's)
      const s = this.snap || { on: [], off: [] };
      const covered = new Set(seqEntities(src.off));
      const off = target ? [...src.off, ...s.off.filter((x) => x?.type !== "command" || !covered.has(x.command?.entity_id))] : s.off;
      if (JSON.stringify(a?.options?.sequences?.off || []) !== JSON.stringify(off)) {
        try { await core.patch(`/activities/${enc(stage)}`, { options: { sequences: { on: a?.options?.sequences?.on || s.on, off } } }); }
        catch (e) { notes.push(`off sequence: ${e.message}`); }
      }

      // 4. the name at the top of the screen
      const base = s.name || nameOf(a?.name);
      const name = (target && this.cfg.rename ? `${base} · ${this.rule(target)?.name || src.name}` : base).slice(0, LY_LIMITS.name);
      if (name && nameOf(a?.name) !== name) {
        try { await core.patch(`/activities/${enc(stage)}`, { name: { en: name } }); } catch (e) { notes.push(`name: ${e.message}`); }
      }

      this.current = target;
      this.swapping = null;
      this.lastSwap = this.now();
      this.failed = null;
      this.save();
      const ms = this.now() - t0;

      // 5. the devices (after the screen, so the screen changes as quickly as possible)
      const how = this.rule(target) || this.rule(leaving);
      if (devices && how?.mode === "devices" && prev) await this.transition(core, prev, src, !!how.turnOff, notes);

      this.status = { ...this.status, error: notes.length ? notes.join("; ") : null, at: new Date(this.now()).toISOString(), ms };
      this.status.history = [{ at: this.status.at, to: target ? this.rule(target)?.name || target : "default", why, ms }, ...(this.status.history || [])].slice(0, 6);
      this.log(`smart layouts: ${stage} → ${target || "default"} (${why}) in ${ms} ms${notes.length ? "; " + notes.join("; ") : ""}`);
      return { ok: true, ms, notes };
    } catch (e) {
      this.failed = { target, at: this.now() };
      this.status.error = e.message;
      this.warn(`smart layouts: → ${target || "default"}:`, e.message);
      return { ok: false, error: e.message };
    }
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
    await run(next.on, (c) => !isPower(c.cmd_id) || (!before.has(c.entity_id) && !onNow.get(c.entity_id)));
    if (turnOff) {
      const after = new Set(seqEntities(next.on));
      const gone = new Set([...before].filter((id) => !after.has(id)));
      if (gone.size) await run(prev.off, (c) => gone.has(c.entity_id));
    }
  }

  /**
   * Replaces the setup (already validated). Puts the old default activity back if it changes, takes the
   * default layout, checks the layouts' activities have one page, and adds their devices to the default
   * activity up front (so a swap doesn't have to). Returns { errors, notes }.
   */
  async replace(cfg) {
    const core = this.getCore();
    if (!core) return { errors: ["not connected to the remote"], notes: [] };
    const errors = [], notes = [];
    if (cfg.stage) {
      const why = this.busy(cfg.stage);
      if (why) errors.push(why);
      try {
        const pages = (await core.get(`/activities/${enc(cfg.stage)}/ui/pages`)) || [];
        if (pages.length !== 1) errors.push(`the default activity has ${pages.length} pages; pick a one-page activity`);
      } catch (e) { errors.push(`can't read the default activity: ${e.message}`); }
    }
    const devs = [];
    for (const r of cfg.rules) {
      try {
        const pages = (await core.get(`/activities/${enc(r.from)}/ui/pages`)) || [];
        if (pages.length !== 1) errors.push(`"${r.name}": its activity has ${pages.length} pages; pick a one-page activity`);
        const a = await core.get(`/activities/${enc(r.from)}`);
        devs.push(...(a?.options?.included_entities || []).map((x) => x.entity_id));
      } catch (e) { errors.push(`"${r.name}": can't read its activity: ${e.message}`); }
    }
    if (errors.length) return { errors, notes };

    // the old default activity back to itself before anything changes
    if ((this.current !== "" || this.swapping !== null) && (cfg.stage !== this.cfg.stage || !cfg.rules.some((r) => r.id === this.current))) {
      const r = await this.swap("", { devices: false, why: "Smart Layouts saved" });
      if (!r.ok) return { errors: [`couldn't put the default layout back first: ${r.error}`], notes };
      notes.push("the default layout was put back");
    }
    const stageChanged = cfg.stage !== this.cfg.stage;
    this.cfg = cfg;
    this.paused = false;
    this.failed = null;
    if (!cfg.stage) { this.snap = null; this.current = ""; this.swapping = null; this.save(); return { errors, notes }; }
    try {
      if (stageChanged || this.current === "" || !this.snap) await this.takeSnap(core);
      const added = await this.include(core, devs);
      if (added.length) notes.push(`${added.length} device${added.length > 1 ? "s" : ""} added to the default activity, so its buttons and page can use ${added.length > 1 ? "them" : "it"}`);
    } catch (e) { errors.push(e.message); }
    this.save();
    this.refresh();
    return { errors, notes };
  }

  /** "Put the default back": the default layout now, and no swaps until the default activity is turned off. */
  async restore() {
    const r = await this.swap("", { devices: false, why: "put back from the builder" });
    if (r.ok) this.paused = true;
    return r;
  }

  view() {
    return { stage: this.cfg.stage, rename: this.cfg.rename, rules: this.cfg.rules, current: this.current, swapping: this.swapping, paused: this.paused,
      snap: this.snap ? { name: this.snap.name, at: this.snap.at } : null, status: this.status };
  }
}
