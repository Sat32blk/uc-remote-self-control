// Triggers: "when a device changes, do these steps": matching from / to, the wait, glitches, the extra
// condition, loops, validation, the smart "run" step, and the whole path through the driver's web API.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Triggers, validateTriggers } from "../src/bin/triggers.js";
import { SmartEngine, validateRules, vCond, vActions } from "../src/bin/smart.js";

let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TV = "uc.main.tv", AVR = "uc.main.avr", MOVIE = "uc.main.movie_night";
const ents = { [TV]: { state: "ON", source: "HDMI 1" }, [AVR]: { state: "ON" }, [MOVIE]: { state: "ON" } };
const sent = [];
const core = {
  async get(p) { const m = /^\/entities\/(.+)$/.exec(p); if (m && ents[decodeURI(m[1])]) return { name: decodeURI(m[1]), attributes: { ...ents[decodeURI(m[1])] } }; throw new Error("no route " + p); },
  async request(method, p, body) { sent.push(`${decodeURI(/^\/entities\/(.+)\/command$/.exec(p)[1])} ${body.cmd_id}`); return {}; }
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trg-"));
const smart = new SmartEngine({ core: () => core, self: { keys: [], read: () => "", run: async () => {} }, varsFile: path.join(dir, "vars.json"), log: () => {} });
smart.load({ buttons: [{ id: "smart_lights", name: "Lights", if: true, do: [{ cmd: "light.on", entity: "uc.main.lamp" }] }] });
const ctx = { resolvable: (x) => x.includes("."), selfKnown: () => true };
const check = (list) => validateTriggers(list, { vCond: (c, p, e) => vCond(c, p, e, ctx), vActions: (a, p, e) => vActions(a, p, e, ctx) });

// ---- validation ----
const base = { id: "trg_tv_off", name: "TV off ends Movie night", when: { entity: TV, attr: "state", to: "OFF" }, wait: 0, if: { activity_on: MOVIE }, do: [{ cmd: "activity.off", entity: MOVIE }] };
ok(!check([base]).errors.length, "a normal trigger is accepted");
ok(check([base]).triggers[0].on === true, "triggers are on unless switched off");
ok(check([{ ...base, id: "Bad id" }]).errors.some((e) => /id must/.test(e)), "a bad id is refused");
ok(check([{ ...base, do: [] }]).errors.some((e) => /at least one step/.test(e)), "no steps is refused");
ok(check([{ ...base, when: { entity: "tv" } }]).errors.some((e) => /device to watch/.test(e)), "a missing device is refused");
ok(check([{ ...base, when: { entity: TV, from: "ON", to: "ON" } }]).errors.some((e) => /same/.test(e)), "from = to is refused (it could never fire)");
ok(check([{ ...base, wait: 99999 }]).errors.some((e) => /wait must/.test(e)), "a wait over an hour is refused");
ok(check([{ ...base, do: [{ bogus: 1 }] }]).errors.some((e) => /unknown step/.test(e)), "unknown steps are refused like in Smart Controls");
ok(check([base, { ...base }]).errors.some((e) => /duplicate/.test(e)), "duplicate ids are refused");
ok(!validateRules({ buttons: [{ id: "smart_a", name: "A", if: true, do: [{ run: "smart_b" }] }] }).errors.length, "smart: the new \"run\" step is accepted");

// ---- matching ----
const trg = new Triggers({ smart: () => smart, getCore: () => core, file: path.join(dir, "triggers.json") });
trg.replace(check([
  base,
  { id: "trg_input", name: "Input to HDMI 2", when: { entity: TV, attr: "source", to: "HDMI 2" }, do: [{ cmd: "media_player.select_sound_mode", entity: AVR, params: { mode: "Movie" } }] },
  { id: "trg_any", name: "Any receiver change", when: { entity: AVR }, do: [{ cmd: "light.toggle", entity: "uc.main.lamp" }] },
  { id: "trg_off", name: "Switched off", on: false, when: { entity: TV, to: "OFF" }, do: [{ cmd: "light.on", entity: "uc.main.lamp" }] }
]).triggers);
ok(fs.existsSync(path.join(dir, "triggers.json")), "triggers are saved to triggers.json");
await sleep(50); // prime() read the current values
ok(trg.last.get(`${TV}|state`) === "ON" && trg.last.get(`${TV}|source`) === "HDMI 1", "the current values are read first (so the first change counts)");

trg.event(TV, { state: "ON" });
await sleep(20);
ok(!sent.length, "the same value again does nothing");
trg.event(TV, { state: "OFF" });
await sleep(30);
ok(sent.join() === `${MOVIE} activity.off`, "TV ON → OFF while Movie night runs: Movie night is turned off (" + sent.join() + ")");
ok(trg.view().find((v) => v.id === "trg_tv_off").last.fired, "the last result is kept for the builder");
ok(!sent.includes("uc.main.lamp light.on"), "a switched-off trigger doesn't run");

sent.length = 0;
trg.event(TV, { state: "ON" }); trg.event(TV, { state: "OFF" });
await sleep(30);
ok(!sent.length, "right after running, the trigger's own changes don't fire it again (loop guard)");
await sleep(2100);

sent.length = 0;
ents[MOVIE].state = "OFF";
trg.event(TV, { state: "ON" }); trg.event(TV, { state: "OFF" });
await sleep(30);
ok(!sent.length && /condition not met/.test(trg.view().find((v) => v.id === "trg_tv_off").last.text), "TV off while Movie night isn't running: the extra condition stops it");

sent.length = 0;
trg.event(TV, { source: "HDMI 2" });
await sleep(30);
ok(sent.join() === `${AVR} media_player.select_sound_mode`, "input switched to HDMI 2: the receiver's sound mode is set");
trg.event(TV, { source: "HDMI 1" });
await sleep(30);
ok(sent.length === 1, "switching away from HDMI 2 doesn't fire the \"to HDMI 2\" trigger");

sent.length = 0;
trg.event(AVR, { state: "UNAVAILABLE" }); trg.event(AVR, { state: "ON" });
await sleep(30);
ok(!sent.length, "to / from UNAVAILABLE doesn't count as a change (device dropped off the network)");
trg.event(AVR, { state: "OFF" });
await sleep(30);
ok(sent.join() === "uc.main.lamp light.toggle", "with no from / to, any real change fires");
trg.event("uc.main.other", { state: "OFF" });
trg.event(TV, { volume: 20 });
await sleep(20);
ok(sent.length === 1, "other devices and other values are ignored");

const h = trg.view().find((v) => v.id === "trg_tv_off").heard;
ok(h.length && h.some((x) => /matches/.test(x.what)) && trg.view().find((v) => v.id === "trg_any").heard.some((x) => /UNAVAILABLE|ignored/.test(x.what)), "each trigger keeps what it heard and why it ran or not (" + h.map((x) => x.what).join(" | ") + ")");

// ---- the wait ----
const t2 = new Triggers({ smart: () => smart, getCore: () => core, file: path.join(dir, "t2.json") });
ents[TV].state = "ON";
t2.replace(check([{ id: "trg_wait", name: "TV off for a while", when: { entity: TV, from: "ON", to: "OFF" }, wait: 0.3, do: [{ cmd: "light.on", entity: "uc.main.lamp" }] }]).triggers);
await sleep(30);
sent.length = 0;
t2.event(TV, { state: "OFF" });
await sleep(100);
ok(t2.view()[0].waiting !== null && !sent.length, "with a wait, nothing happens at once (the builder shows it waiting)");
t2.event(TV, { state: "ON" });
await sleep(400);
ok(!sent.length && /before the wait ended/.test(t2.view()[0].last.text), "a blink (back ON before the wait ended) is ignored");
t2.event(TV, { state: "OFF" });
await sleep(450);
ok(sent.join() === "uc.main.lamp light.on", "OFF that lasts the wait runs the steps");

// ---- reconnect, test button, run step ----
sent.length = 0;
ents[TV].state = "OFF";
await t2.reconnected();
ok(t2.last.get(`${TV}|state`) === "OFF", "after the events reconnect, current values are read again (no false change)");
const r = await t2.test("trg_wait");
ok(/light on|Trigger/.test(r) && sent.join() === "uc.main.lamp light.on", "Test runs the steps now (" + r + ")");
sent.length = 0;
await smart.runSteps("x", [{ run: "smart_lights" }]);
ok(sent.join() === "uc.main.lamp light.on", "smart: a step can run another Smart Control");
t2.stop(); trg.stop();

fs.rmSync(dir, { recursive: true, force: true });
console.log(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
