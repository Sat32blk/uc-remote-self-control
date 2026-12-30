// Listens to the remote's own WebSocket Core-API events. An "ON" event right after this integration changed
// that activity (pages, ↩ button, start page) is its own change being reported, not the user opening it.
// Tested on a Remote 3 (2026-10-19): opening an
// activity, even one that is already on (e.g. with ↩), makes the core send an entity_change for it with
// state "ON" (after "RUNNING" steps if it re-runs its start sequence). REST polling can't see that, so
// these events tell the return tracker which activity was opened. Recent activity events are kept for
// the builder's test panel.
import WebSocket from "ws";
import { wroteActivity } from "./core.js";

const MAX = 40;
const HEARTBEAT_MS = Number(process.env.UC_SELF_EVENTS_HEARTBEAT_MS || 20000);

export class CoreEvents {
  constructor({ address, apiKey, onActivity = () => {}, onActivityOff = () => {}, onOwnActivity = () => {}, onEntity = () => {}, onChange = () => {}, onOpen = () => {}, log = () => {}, warn = () => {} }) {
    Object.assign(this, { address, apiKey, onActivity, onActivityOff, onOwnActivity, onEntity, onChange, onOpen, log, warn });
    this.events = [];
    this.ws = null;
    this.state = "off";
    this.error = null;
    this.retry = null;
    this.wanted = false;
  }

  start() {
    this.wanted = true;
    if (this.ws) return;
    clearTimeout(this.retry);
    const url = `ws://${this.address || "127.0.0.1"}/ws`;
    let ws;
    try {
      ws = new WebSocket(url, { headers: { "API-KEY": this.apiKey, Authorization: `Bearer ${this.apiKey}` }, handshakeTimeout: 5000 });
    } catch (e) {
      this.fail(e.message);
      return;
    }
    this.ws = ws;
    this.state = "connecting";
    // every handler checks it's still the current socket: an old one closing late (e.g. after the remote slept)
    // must not mark the new connection as closed
    ws.on("open", () => {
      if (this.ws !== ws) return;
      this.state = "connected";
      this.error = null;
      this.heard = Date.now();
      this.pongs = false;
      ws.send(JSON.stringify({ kind: "req", id: 1, msg: "subscribe_events", msg_data: { channels: ["all"] } }));
      // heartbeat: a connection the remote dropped without closing (Wi-Fi off while it slept) otherwise looks
      // connected forever and no events arrive. Once the remote has answered a ping, silence means it's gone.
      clearInterval(this.beat);
      this.beat = setInterval(() => {
        if (this.ws !== ws) return clearInterval(this.beat);
        if (this.pongs && Date.now() - this.heard > HEARTBEAT_MS * 2.5) {
          this.warn("events: the remote stopped answering; reconnecting");
          try { ws.terminate(); } catch {}
          return;
        }
        try { ws.ping(); } catch {}
      }, HEARTBEAT_MS);
      this.beat.unref?.();
      try { this.onOpen(); } catch (e) { this.warn("events: " + e.message); }
    });
    ws.on("pong", () => { if (this.ws === ws) { this.heard = Date.now(); this.pongs = true; } });
    ws.on("message", (raw) => { if (this.ws !== ws) return; this.heard = Date.now(); this.onMessage(raw); });
    ws.on("error", (e) => { if (this.ws === ws) this.error = e.message; });
    ws.on("close", () => {
      if (this.ws !== ws) return;
      const wasUp = this.state === "connected";
      clearInterval(this.beat);
      this.ws = null;
      this.state = "off";
      // a working connection that dropped is tried again soon; a failing one every 30 s
      if (this.wanted) this.retry = setTimeout(() => this.start(), wasUp ? 2000 : 30000);
    });
  }

  /** Connects again from scratch: after the remote wakes up the old connection may be dead without knowing it. */
  restart() {
    const want = this.wanted;
    this.stop();
    if (want) this.start();
  }

  stop() {
    this.wanted = false;
    clearTimeout(this.retry);
    clearInterval(this.beat);
    const old = this.ws;
    this.ws = null;
    this.state = "off";
    try { old?.terminate(); } catch {}
  }

  fail(msg) {
    this.error = msg;
    this.ws = null;
    this.state = "off";
    if (this.wanted) this.retry = setTimeout(() => this.start(), 30000);
  }

  onMessage(raw) {
    let m;
    try { m = JSON.parse(String(raw)); } catch { return; }
    if (m.kind === "resp" && m.id === 1) {
      if (m.code && m.code >= 300) this.error = `subscribing failed (${m.code})`;
      return;
    }
    if (m.kind !== "event") return;
    const d = m.msg_data || {};
    const state = d.new_state?.attributes?.state;
    // every device's new values (activities too): the kept copies of device values stay current
    if (m.msg === "entity_change" && d.entity_id && d.new_state?.attributes) {
      try { this.onChange(d.entity_id, d.new_state.attributes); } catch (e) { this.warn("events: " + e.message); }
    }
    // an activity reported as ON = it was opened (started, or reopened while already on)
    // our own page / button changes are reported the same way as an activity being opened: skip those
    const ours = d.entity_id && wroteActivity(d.entity_id);
    if (m.msg === "entity_change" && d.entity_type === "activity" && d.entity_id && !ours && String(state || "").toUpperCase() === "ON") {
      try { this.onActivity(d.entity_id); } catch (e) { this.warn("events: " + e.message); }
    }
    // skipped as our own change: it may also have been opened in the same moment, so the caller checks the list
    if (m.msg === "entity_change" && d.entity_type === "activity" && d.entity_id && ours && String(state || "").toUpperCase() === "ON") {
      try { this.onOwnActivity(d.entity_id); } catch (e) { this.warn("events: " + e.message); }
    }
    if (m.msg === "entity_change" && d.entity_type === "activity" && d.entity_id && String(state || "").toUpperCase() === "OFF") {
      try { this.onActivityOff(d.entity_id); } catch (e) { this.warn("events: " + e.message); }
    }
    // any other device: its new values (display sensors keep them fresh this way)
    if (m.msg === "entity_change" && d.entity_type !== "activity" && d.entity_id && d.new_state?.attributes) {
      try { this.onEntity(d.entity_id, d.new_state.attributes); } catch (e) { this.warn("events: " + e.message); }
    }
    if (d.entity_type !== "activity") return; // keep the panel to activities
    const text = JSON.stringify(d);
    this.events.unshift({ at: new Date().toISOString(), msg: m.msg, cat: m.cat, data: text.slice(0, 400) });
    if (this.events.length > MAX) this.events.length = MAX;
  }

  status() {
    return { state: this.state, error: this.error, events: this.events };
  }
}
