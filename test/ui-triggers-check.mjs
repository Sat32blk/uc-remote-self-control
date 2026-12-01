// Browser check (not part of npm test): the builder's Triggers tab: add a trigger, save it, let a device
// change fire it, see the result, Test now, and the activity start / stop and Run a Smart Control steps.
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT || "playwright");
import { startWebServer } from "../src/bin/web.js";
import { CoreClient } from "../src/bin/core.js";
import { SmartEngine, vCond, vActions } from "../src/bin/smart.js";
import { Triggers, validateTriggers, TRIGGER_LIMITS } from "../src/bin/triggers.js";
import { DeviceStates } from "../src/bin/states.js";
import * as MOCK from "./mock-editor-core.js";
import { startMockEditorCore, calls, TV } from "./mock-editor-core.js";
const mock = await startMockEditorCore(0);
const addr = "127.0.0.1:" + mock.address().port;
const core = new CoreClient(addr, { apiKey: "k" });
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-trg-"));
const smart = new SmartEngine({ core: () => core, self: { keys: [], read: () => "", run: async () => {} }, varsFile: path.join(dataDir, "vars.json"), log: () => {} });
smart.load({ buttons: [{ id: "smart_lights", name: "Lights", if: true, do: [{ cmd: "light.on", entity: "hass.main.light.lamp" }] }] });
const trg = new Triggers({ smart: () => smart, getCore: () => core, file: path.join(dataDir, "triggers.json") });
const ctx = { resolvable: (x) => typeof x === "string" && x.includes("."), selfKnown: () => true };
const triggersApi = {
  get: () => ({ triggers: trg.triggers, view: trg.view(), limits: TRIGGER_LIMITS, events: true }),
  config: () => trg.triggers,
  validate: (body) => validateTriggers(body, { vCond: (c, p, e) => vCond(c, p, e, ctx), vActions: (a, p, e) => vActions(a, p, e, ctx) }),
  save: (list) => trg.replace(list),
  test: (id, checkIf) => trg.test(id, { checkIf })
};
const states = new DeviceStates({ getCore: () => core, file: path.join(dataDir, "states_seen.json") });
const port = 21530;
startWebServer({ port, pagePath: new URL("../src/bin/web/builder.html", import.meta.url).pathname, editorPath: new URL("../src/bin/web/editor.html", import.meta.url).pathname, dataDir,
  getCore: () => core, makePinClient: (pin) => new CoreClient(addr, { pin }), smart: () => smart, controls: () => ({}), settings: {},
  loadRulesText: () => ({ text: JSON.stringify({ buttons: [{ id: "smart_lights", name: "Lights", if: true, do: [{ cmd: "light.on", entity: "hass.main.light.lamp" }] }] }) }), defaultRulesText: () => "{}",
  saveRules: () => {}, validate: () => [], stateIcons: () => ({}), validateIcons: () => ({ errors: [] }), extras: () => ({}), controlsApi: {}, deviceStates: () => states, validateExtras: () => ({ errors: [] }),
  returnSettings: async () => ({}), saveReturn: async () => [], triggersApi, onScreen: () => "uc.main.watch", version: "test", log: () => {}, warn: () => {} });
await new Promise((r) => setTimeout(r, 300));
const base = `http://127.0.0.1:${port}`;
const login = await fetch(base + "/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin: "1234" }) });
const [name, value] = (login.headers.get("set-cookie") || "").split(";")[0].split("=");
const b = await chromium.launch(); const bctx = await b.newContext({ viewport: { width: 1400, height: 1000 } });
await bctx.addCookies([{ name, value, url: base }]);
const pg = await bctx.newPage(); const errs = []; pg.on("pageerror", (e) => errs.push(e.message));
await pg.addInitScript(() => { try { localStorage.setItem("scb_tour_offer", JSON.stringify({ off: true, seen: {} })); localStorage.setItem("scb_tab", "trig"); } catch {} });
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const SH = process.env.SHOTS || fs.mkdtempSync(path.join(os.tmpdir(), "sc-trg-shots-"));
await pg.goto(base + "/"); await pg.waitForSelector("#session-bar:not([hidden])", { timeout: 15000 });
await pg.click("#tab-trig");
await pg.waitForSelector("#trig-list .empty", { timeout: 10000 });
ok(true, "Triggers tab opens with no triggers");
await pg.click("#trig-add");
await pg.fill("#tg0-n", "TV off ends Watch Roku");
await pg.selectOption("#tg0-d", TV);
ok(await pg.$eval("#tg0-t", (i) => i.value) === "OFF", "a new trigger starts as \"to OFF\" after 5 s");
await pg.fill("#tg0-w", "0");
// only if Watch Roku is running; then stop Watch Roku and run the Lights smart control
await pg.click("#trig-list .branch[data-part=if] button:has-text('Add condition')");
await pg.waitForSelector("#trig-list .branch[data-part=if] .line select");
const condSel = await pg.$$eval("#trig-list .branch[data-part=if] .line select", (s) => s.map((x) => x.value));
ok(condSel[0] === "activity", "Add condition starts with an activity condition (" + condSel.join(",") + ")");
await pg.selectOption("#trig-list .branch[data-part=if] .line select:nth-of-type(3)", "uc.main.watch");
const stepSel = await pg.$$eval("#trig-list .branch[data-part=then] .line select", (s) => s.map((x) => x.value));
ok(stepSel[0] === "activity" && stepSel[1] === "off", "the first step is Stop an activity (" + stepSel.join(",") + ")");
await pg.selectOption("#trig-list .branch[data-part=then] .line select:nth-of-type(3)", "uc.main.watch");
await pg.click("#trig-list .branch[data-part=then] button:has-text('Add step')");
await pg.selectOption("#trig-list .branch[data-part=then] .line:nth-of-type(2) select", "run");
ok(await pg.$eval("#trig-list .branch[data-part=then] .line:nth-of-type(2) select:nth-of-type(2)", (s) => s.value) === "smart_lights", "Run a Smart Control lists the smart controls");
// a third step: Show on the remote (an alert with a camera and a button)
await pg.click("#trig-list .branch[data-part=then] button:has-text('Add step')");
await pg.selectOption("#trig-list .branch[data-part=then] .line:nth-of-type(3) select", "show");
await pg.fill("#trig-list .branch[data-part=then] .line:nth-of-type(3) input[aria-label=Title]", "TV is off");
await pg.fill("#trig-list .branch[data-part=then] .line:nth-of-type(3) input[aria-label=Text]", "Watch Roku ended");
await pg.fill("#trig-list .branch[data-part=then] .line:nth-of-type(3) input[aria-label='Home Assistant camera (optional)']", "camera.front_door");
await pg.click("#trig-list .branch[data-part=then] .line:nth-of-type(3) button:has-text('+ Button')");
await pg.fill("#trig-list .branch[data-part=then] .line:nth-of-type(3) input[aria-label='Button 1']", "Lights on");
ok(!(await pg.$eval("#trig-save", (x) => x.hidden)), "Save shows once something changed");
await pg.screenshot({ path: SH + "/trig1.png", fullPage: true });
await pg.click("#trig-save");
await pg.waitForFunction(() => /Saved/.test(document.querySelector("#trig-status")?.textContent || ""), null, { timeout: 8000 });
const saved = JSON.parse(fs.readFileSync(path.join(dataDir, "triggers.json"), "utf8")).triggers;
console.log(JSON.stringify(saved));
ok(saved.length === 1 && saved[0].id === "trg_tv_off_ends_watch_roku" && saved[0].when.entity === TV && saved[0].when.to === "OFF" && saved[0].wait === 0, "saved: id from the name, device, to OFF, no wait");
ok(JSON.stringify(saved[0].if) === JSON.stringify({ activity_on: "uc.main.watch" }) && saved[0].do[0].cmd === "activity.off" && saved[0].do[1].run === "smart_lights", "saved: condition and steps (" + JSON.stringify(saved[0].do) + ")");
ok(JSON.stringify(saved[0].do[2]) === JSON.stringify({ show: "alert", title: "TV is off", text: "Watch Roku ended", buttons: [{ label: "Lights on", run: "smart_lights" }], camera: "camera.front_door" }), "saved: Show on the remote, with its button and camera");
// a device change fires it
await new Promise((r) => setTimeout(r, 300));
calls.length = 0;
trg.last.set(`${TV}|state`, "ON");
MOCK.S.activities["uc.main.watch"].state = "ON";
trg.event(TV, { state: "OFF" });
await new Promise((r) => setTimeout(r, 600));
console.log(calls.map((c) => c.m + " " + c.p + " " + JSON.stringify(c.b || "")).join("\n"));
const last = trg.view()[0].last;
console.log("last:", last);
ok(last?.fired && calls.some((c) => c.m === "PUT" && /uc\.main\.watch\/command/.test(c.p) && c.b?.cmd_id === "activity.off") && calls.some((c) => c.m === "PUT" && /light\.lamp\/command/.test(c.p)),
  "TV ON → OFF while Watch Roku runs: Watch Roku is stopped and the Lights smart control runs (" + (last && last.text) + ")");
MOCK.S.activities["uc.main.watch"].state = "OFF";
await pg.waitForFunction(() => /Last:/.test(document.querySelector("#trig-list .card")?.innerText || ""), null, { timeout: 8000 });
ok(true, "the tab shows the last result by itself");
// test now (with the conditions skipped by a forced run through the API, as the button does with checks)
await pg.click("#trig-list button:has-text('Test now')");
await pg.waitForFunction(() => /Trigger|condition|tested/.test(document.querySelector("#trig-status")?.textContent || ""), null, { timeout: 8000 });
console.log("test:", await pg.$eval("#trig-status", (x) => x.textContent));
ok(true, "Test now runs it and shows the result");
// minimise: one line saying what it does; expand again
await pg.click("#trig-collapse");
const sum = await pg.$eval("#trig-list .card .trigsum .hint", (x) => x.textContent);
console.log("summary:", sum);
ok(/When Living Room TV OFF · only if 1 condition → stop Watch Roku, run Lights/.test(sum.replace(/\s+/g, " ")) && !(await pg.$("#tg0-d")), "Minimise all: one line saying what it does, no editor");
await pg.screenshot({ path: SH + "/trig-min.png", fullPage: true });
await pg.click("#trig-list .trigtoggle");
ok(!!(await pg.$("#tg0-d")), "▸ expands it again");
// switch it off and save: shown dimmed
await pg.uncheck("#tg0-on2"); await pg.click("#trig-save");
await pg.waitForFunction(() => /Saved/.test(document.querySelector("#trig-status")?.textContent || ""), null, { timeout: 8000 });
ok(await pg.$eval("#trig-list .card", (c) => c.classList.contains("off")) && JSON.parse(fs.readFileSync(path.join(dataDir, "triggers.json"), "utf8")).triggers[0].on === false, "switched off: saved as off and shown dimmed");
await pg.screenshot({ path: SH + "/trig2.png", fullPage: true });
ok(await pg.isVisible("#tour-btn"), "▶ Show me how is there on the Triggers tab");
await pg.waitForSelector("#sp-trig-d", { timeout: 8000 });
await pg.selectOption("#sp-trig-d", TV);
await pg.waitForFunction(() => /state/i.test(document.querySelector("#states-trig .states-body")?.innerText || "") && document.querySelectorAll("#states-trig .states-body button, #states-trig .states-body td, #states-trig .states-body li").length > 1, null, { timeout: 10000 });
ok(true, "Device states (live) works on the Triggers tab");
await pg.click("#trig-expand");
await pg.click("#trig-list details.heard summary");
ok(/Heard lately \([1-9]/.test(await pg.$eval("#trig-list details.heard", (d) => d.innerText)), "Heard lately lists what the TV did (" + (await pg.$eval("#trig-list details.heard", (d) => d.innerText)).replace(/\n/g, " | ") + ")");
await pg.screenshot({ path: SH + "/trig3.png", fullPage: true });
console.log("screenshots:", SH);
ok(!errs.length, "no page errors " + errs.join("; "));
trg.stop(); await b.close(); process.exit(fails ? 1 : 0);
