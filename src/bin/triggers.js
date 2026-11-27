// Triggers: "when a device changes, do these steps".
//
// A trigger watches one value of one entity (a device, or an activity): its state, input, source, volume…
// When that value changes (optionally from a given value, optionally to a given value) and stays that
// way for "wait" seconds, the trigger checks its optional extra condition and runs its steps. Steps and
// conditions are the same as Smart Controls' (any device command, start / stop an activity, delays,
// this remote's controls, run a Smart Control…), run by the smart engine.
//
// triggers.json: { "triggers": [ TRIGGER, ... ] }
// TRIGGER:
// { "id": "trg_tv_off", "name": "TV off ends Movie night", "on": true,
//   "when": { "entity": "<entity id>", "attr": "state", "from": "ON", "to": "OFF" },   from / to optional ("" = any)
//   "wait": 5,                                     seconds the new value must last (0 = at once)
//   "if": COND,                                    optional, Smart Controls condition (e.g. { "activity_on": "<id>" })
//   "do": [ STEP, ... ] }                          Smart Controls steps
//
// Never fires on: the first value seen after a restart (no change seen yet), a repeat of the same value,
// or changes to / from UNAVAILABLE / UNKNOWN (devices dropping off the network) unless from / to names them.
// While a trigger's steps run (and for 2 s after), its own changes don't fire it again.

import { readJson, writeText } from "./safefile.js";

export const TRIGGER_LIMITS = { triggers: 40, waitSecs: 3600, text: 80 };
const ID_RE = /^trg_[a-z0-9_]{1,40}$/;
const QUIET_MS = 2000;
const GLITCH = new Set(["UNAVAILABLE", "UNKNOWN", ""]);
const norm = (v) => (v === undefined || v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v)).trim().toUpperCase();
const asList = (x) => (Array.isArray(x) ? x : x === undefined || x === null || x === "" ? [] : [x]).map(norm).filter((v) => v !== "");

/**
 * Checks a list of triggers. vCond(cond, path, errs) and vActions(steps, path, errs) check conditions and
 * steps like Smart Controls do. Returns { errors, triggers } with the triggers cleaned up.
 */
export function validateTriggers(input, { vCond = () => {}, vActions = () => {} } = {}) {
  const errs = [];
  const list = Array.isArray(input) ? input : input?.triggers;
  if (!Array.isArray(list)) return { errors: ["triggers: must be a list"], triggers: null };
  if (list.length > TRIGGER_LIMITS.triggers) errs.push(`at most ${TRIGGER_LIMITS.triggers} triggers`);
  const seen = new Set();
  const out = list.map((t, i) => {
    const p = `trigger ${i + 1}${t && typeof t.name === "string" && t.name.trim() ? ` (${t.name.trim()})` : ""}`;
    if (!t || typeof t !== "object") { errs.push(`${p}: must be an object`); return null; }
    if (!ID_RE.test(t.id || "")) errs.push(`${p}: id must look like trg_name (lower-case letters, digits, _)`);
    else if (seen.has(t.id)) errs.push(`${p}: duplicate id "${t.id}"`);
    seen.add(t.id);
    if (typeof t.name !== "string" || !t.name.trim() || t.name.length > TRIGGER_LIMITS.text) errs.push(`${p}: name required (up to ${TRIGGER_LIMITS.text} characters)`);
    const w = t.when;
    if (!w || typeof w !== "object") errs.push(`${p}: "when" is required`);
    else {
      if (typeof w.entity !== "string" || !w.entity.includes(".")) errs.push(`${p}: pick the device to watch`);
      if (w.attr !== undefined && (typeof w.attr !== "string" || !/^[A-Za-z0-9_]{1,40}$/.test(w.attr))) errs.push(`${p}: what to watch must be a value name like state or source`);
      for (const k of ["from", "to"]) {
        const v = w[k];
        if (v === undefined || v === null || v === "") continue;
        const vs = Array.isArray(v) ? v : [v];
        if (!vs.length || vs.some((x) => (typeof x !== "string" && typeof x !== "number") || String(x).length > TRIGGER_LIMITS.text)) errs.push(`${p}: "${k}" must be a value (or a list of values)`);
      }
      if (asList(w.from).length && asList(w.to).length && asList(w.from).every((f) => asList(w.to).includes(f)) && asList(w.to).every((x) => asList(w.from).includes(x)))
        errs.push(`${p}: "from" and "to" are the same, so it can never change between them`);
    }
    const wait = t.wait === undefined || t.wait === "" ? 0 : Number(t.wait);
    if (!(wait >= 0 && wait <= TRIGGER_LIMITS.waitSecs)) errs.push(`${p}: wait must be 0–${TRIGGER_LIMITS.waitSecs} seconds`);
    if (t.if !== undefined && t.if !== null) vCond(t.if, `${p}: condition`, errs);
    if (!Array.isArray(t.do) || !t.do.length) errs.push(`${p}: add at least one step`);
    else vActions(t.do, `${p}: steps`, errs);
    return {
      id: t.id, name: String(t.name || "").trim(), on: t.on !== false,
      when: w && typeof w === "object" ? { entity: w.entity, attr: w.attr || "state", ...(asList(w.from).length ? { from: w.from } : {}), ...(asList(w.to).length ? { to: w.to } : {}) } : null,
      wait, ...(t.if !== undefined && t.if !== null ? { if: t.if } : {}), do: t.do
    };
  });
  return { errors: errs, triggers: errs.length ? null : out };
}

export class Triggers {
  /**
   * @param {object} o
   * @param {() => object} o.smart   the smart engine (test(cond, cache), runSteps(label, steps))
   * @param {() => object} o.getCore the core client (get(path)) or null
   * @param {string} o.file          triggers.json
   */
  constructor({ smart, getCore, file, log = () => {}, warn = () => {}, now = () => Date.now() }) {
    Object.assign(this, { smart, getCore, file, log, warn, now });
    this.triggers = [];
    this.last = new Map(); // "entity|attr" -> last value seen (normalised)
    this.pending = new Map(); // trigger id -> { timer, value, at }
    this.busyUntil = new Map(); // trigger id -> ms (running, or just finished)
    this.status = new Map(); // trigger id -> { at, text, fired }
    this.heard = new Map(); // trigger id -> [{ at, from, to, what }] newest first: what the watched value did, and why it ran or not
    try { this.triggers = readJson(file).triggers || []; } catch { this.triggers = []; }
  }

  keyOf(t) { return `${t.when.entity}|${t.when.attr || "state"}`; }
  watched() { return [...new Set(this.triggers.filter((t) => t.on && t.when).map((t) => t.when.entity))]; }

  /** Replaces all triggers (already checked with validateTriggers) and saves them. */
  replace(list) {
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
    this.triggers = list;
    writeText(this.file, JSON.stringify({ triggers: list }, null, 1));
    for (const id of [...this.status.keys()]) if (!list.some((t) => t.id === id)) this.status.delete(id);
    this.prime().catch((e) => this.warn("triggers:", e.message));
  }

  /** Reads the current values of every watched device, so the next change can be compared with them. */
  async prime() {
    const core = this.getCore();
    if (!core) return;
    for (const ent of this.watched()) {
      try {
        const e = await core.get(`/entities/${encodeURI(ent)}`);
        const attrs = e?.attributes || {};
        for (const t of this.triggers) if (t.when?.entity === ent) {
          const k = this.keyOf(t);
          if (!this.last.has(k) && t.when.attr in attrs) this.last.set(k, norm(attrs[t.when.attr]));
        }
      } catch (e) { this.warn(`triggers: couldn't read ${ent}: ${e.message}`); }
    }
  }

  /** The events connection was (re)opened: values may have changed meanwhile, so start over from the current ones. */
  reconnected() {
    this.last.clear();
    return this.prime();
  }

  /** A device (or activity) reported new values. attrs may hold only the values that changed. */
  event(entity, attrs) {
    if (!attrs || typeof attrs !== "object") return;
    const mine = this.triggers.filter((t) => t.on && t.when && t.when.entity === entity && (t.when.attr || "state") in attrs);
    const prevs = new Map();
    for (const t of mine) {
      const k = this.keyOf(t);
      if (prevs.has(k)) continue;
      prevs.set(k, this.last.has(k) ? this.last.get(k) : undefined);
      this.last.set(k, norm(attrs[t.when.attr || "state"]));
    }
    for (const t of mine) this.changed(t, prevs.get(this.keyOf(t)), this.last.get(this.keyOf(t)));
  }

  /** Whether a change from prev to val is the one this trigger waits for. */
  matches(t, prev, val) {
    if (prev === undefined || prev === val) return false;
    const from = asList(t.when.from), to = asList(t.when.to);
    if (from.length ? !from.includes(prev) : GLITCH.has(prev)) return false;
    if (to.length ? !to.includes(val) : GLITCH.has(val)) return false;
    return true;
  }

  /** Keeps the last few values the trigger heard, with what it made of each (shown in the builder). */
  hear(t, prev, val, what) {
    const l = this.heard.get(t.id) || [];
    l.unshift({ at: new Date(this.now()).toISOString(), from: prev === undefined ? null : prev, to: val, what });
    this.heard.set(t.id, l.slice(0, 8));
  }

  /** Why a change does or doesn't start this trigger, in plain words. */
  explain(t, prev, val) {
    if (prev === undefined) return "first value heard, nothing to compare with yet";
    if (prev === val) return null; // a repeat: not worth listing
    const from = asList(t.when.from), to = asList(t.when.to);
    if (from.length && !from.includes(prev)) return `not from ${from.join(" / ")}`;
    if (to.length && !to.includes(val)) return `not to ${to.join(" / ")}`;
    if (!from.length && GLITCH.has(prev)) return `ignored: came back from ${prev || "nothing"}`;
    if (!to.length && GLITCH.has(val)) return `ignored: device went ${val || "silent"} (type ${val || "it"} in "to" to use it)`;
    return "matches";
  }

  changed(t, prev, val) {
    const why = this.explain(t, prev, val);
    if (why && why !== "matches") this.hear(t, prev, val, why);
    const p = this.pending.get(t.id);
    if (p && p.value !== val) { clearTimeout(p.timer); this.pending.delete(t.id); this.note(t, `${val || "nothing"} came before the wait ended: not run`); }
    if (!this.matches(t, prev, val)) return;
    if ((this.busyUntil.get(t.id) || 0) > this.now()) { this.hear(t, prev, val, "ignored: its own steps are still running (or just ran)"); return; }
    const wait = Number(t.wait) || 0;
    this.hear(t, prev, val, wait ? `matches: waiting ${wait} s` : "matches: running");
    if (!wait) { this.fire(t, `${prev} → ${val}`); return; }
    const timer = setTimeout(() => {
      this.pending.delete(t.id);
      // still the same value after the wait (a quick blink while switching inputs doesn't count)
      if (this.last.get(this.keyOf(t)) !== val) return;
      this.fire(t, `${prev} → ${val} for ${wait} s`);
    }, wait * 1000);
    timer.unref?.();
    this.pending.set(t.id, { timer, value: val, at: this.now() });
  }

  note(t, text, fired = false) { this.status.set(t.id, { at: new Date(this.now()).toISOString(), text, fired }); }

  /** Checks the extra condition and runs the steps. why: what happened (for the log). force: run even if switched off (Test). */
  async fire(t, why, { force = false, skipIf = false } = {}) {
    if (!force && !t.on) return null;
    const smart = this.smart();
    if (!smart) { this.note(t, "not ready yet"); return null; }
    const busy = this.busyUntil.get(t.id) || 0;
    if (busy === Infinity) { if (force) this.note(t, "still running"); return null; }
    if (!force && busy > this.now()) return null;
    this.busyUntil.set(t.id, Infinity);
    try {
      if (!skipIf && t.if !== undefined) {
        let ok = false;
        try { ok = await smart.test(t.if, new Map()); } catch (e) { this.note(t, `${why}: condition couldn't be checked (${e.message})`); return null; }
        if (!ok) { this.note(t, `${why}: condition not met, not run`); this.log(`trigger ${t.name}: ${why}, condition not met`); return null; }
      }
      this.log(`trigger ${t.name}: ${why}`);
      const summary = await smart.runSteps(`Trigger ${t.name}`, t.do);
      this.note(t, `${why}: ${summary.replace(/^Trigger [^:]*: /, "")}`, true);
      return summary;
    } finally {
      this.busyUntil.set(t.id, this.now() + QUIET_MS);
    }
  }

  /** Runs a trigger's steps now (the builder's Test button). */
  async test(id, { checkIf = true } = {}) {
    const t = this.triggers.find((x) => x.id === id);
    if (!t) throw new Error(`no trigger "${id}"`);
    return (await this.fire(t, "tested", { force: true, skipIf: !checkIf })) || this.status.get(id)?.text || "not run";
  }

  /** For the builder: each trigger's last result and whether it's waiting. */
  view() {
    return this.triggers.map((t) => {
      const p = this.pending.get(t.id);
      return { id: t.id, last: this.status.get(t.id) || null, waiting: p ? Math.max(0, Math.round(((Number(t.wait) || 0) * 1000 - (this.now() - p.at)) / 1000)) : null,
        current: this.last.has(this.keyOf(t)) ? this.last.get(this.keyOf(t)) : null, heard: this.heard.get(t.id) || [] };
    });
  }

  stop() {
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
  }
}
