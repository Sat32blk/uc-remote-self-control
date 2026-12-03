// Browser check (not part of npm test): Smart Launchers › Smart Layouts: pick the default activity, add a
// layout with a condition, save it, see "on the screen now", and Put the default layout back.
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT || "playwright");
import { startWebServer } from "../src/bin/web.js";
import { CoreClient } from "../src/bin/core.js";
import { SmartEngine } from "../src/bin/smart.js";
import { DeviceStates } from "../src/bin/states.js";
import { validateLayouts } from "../src/bin/layouts.js";
import { startMockEditorCore, TV } from "./mock-editor-core.js";
const mock = await startMockEditorCore(0);
const addr = "127.0.0.1:" + mock.address().port;
const core = new CoreClient(addr, { apiKey: "k" });
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-ly-ui-"));
const smart = new SmartEngine({ core: () => core, self: { keys: [], read: () => "", run: async () => {} }, varsFile: path.join(dataDir, "vars.json"), log: () => {} });
smart.load({ buttons: [] });
// the integration's side, as the builder sees it
const R1 = "rokudrv.main.ROKU1";
const seq = (...x) => x.map((c) => (typeof c === "number" ? { type: "delay", delay: c } : { type: "command", command: { entity_id: R1, cmd_id: c } }));
const acts = [{ id: "uc.main.living", name: "Living room", pages: 1, on: seq("media_player.on"), off: seq("media_player.off") }, { id: "uc.main.zidoo", name: "Watch Zidoo", pages: 1, on: seq("media_player.on", 2000, "media_player.home"), off: seq("media_player.off") }, { id: "uc.main.big", name: "Big one", pages: 3 }, { id: "uc.main.bed", name: "Bedroom", pages: 1 }, { id: "uc.main.radio", name: "Radio", pages: 1 }];
let saved = null;
let sets = [];
const layoutsApi = {
  get: async () => ({ sets, limits: { sets: 8, rules: 12 }, activities: acts }),
  status: () => ({ sets }),
  save: async (body) => {
    const v = validateLayouts(body);
    if (v.errors.length) return { ok: false, errors: v.errors };
    saved = v.cfg;
    // pretend the first one is on screen and its first layout matches straight away
    sets = v.cfg.sets.map((c, i) => ({ ...c, snap: { name: acts.find((a) => a.id === c.stage)?.name, at: new Date().toISOString() }, paused: false, swapping: null,
      current: i === 0 ? c.rules[0]?.id || "" : "",
      status: i === 0 ? { stageOn: true, onScreen: true, conds: { [c.rules[0]?.id]: true }, ms: 1800, at: new Date().toISOString(), history: [{ at: new Date().toISOString(), to: c.rules[0]?.name, why: "it matches", ms: 1800 }] } : { stageOn: false, onScreen: false, conds: {}, history: [] } }));
    return { ok: true, errors: [], notes: ['"Living room": 2 devices added to the default activity'], sets };
  },
  restore: async (id) => { const x = sets.find((y) => y.id === id); x.current = ""; x.paused = true; return { ok: true }; }
};
const states = new DeviceStates({ getCore: () => core, file: path.join(dataDir, "states_seen.json") });
const port = 21541;
startWebServer({ port, pagePath: new URL("../src/bin/web/builder.html", import.meta.url).pathname, editorPath: new URL("../src/bin/web/editor.html", import.meta.url).pathname, dataDir,
  getCore: () => core, makePinClient: (pin) => new CoreClient(addr, { pin }), smart: () => smart, controls: () => ({}), settings: {},
  loadRulesText: () => ({ text: JSON.stringify({ buttons: [] }) }), defaultRulesText: () => "{}",
  saveRules: () => {}, validate: () => [], stateIcons: () => ({}), validateIcons: () => ({ errors: [] }), extras: () => ({}), controlsApi: {}, deviceStates: () => states, validateExtras: () => ({ errors: [] }),
  returnSettings: async () => ({}), saveReturn: async () => [], layoutsApi, launchersApi: { get: () => ({ launchers: [], limits: {} }), config: () => [], copies: () => ({}) }, onScreen: () => "uc.main.living", version: "test", log: () => {}, warn: () => {} });
await new Promise((r) => setTimeout(r, 300));
const base = `http://127.0.0.1:${port}`;
const login = await fetch(base + "/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin: "1234" }) });
const [name, value] = (login.headers.get("set-cookie") || "").split(";")[0].split("=");
const b = await chromium.launch(); const bctx = await b.newContext({ viewport: { width: 1400, height: 1000 } });
await bctx.addCookies([{ name, value, url: base }]);
const pg = await bctx.newPage(); const errs = []; pg.on("pageerror", (e) => errs.push(e.message));
await pg.addInitScript(() => { try { localStorage.setItem("scb_tour_offer", JSON.stringify({ off: true, seen: {} })); localStorage.setItem("scb_tab", "launch"); localStorage.setItem("scb_secs", JSON.stringify({ launch: "layouts" })); } catch {} });
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const SH = process.env.SHOTS || fs.mkdtempSync(path.join(os.tmpdir(), "sc-ly-shots-"));
await pg.goto(base + "/"); await pg.waitForSelector("#session-bar:not([hidden])", { timeout: 15000 });
await pg.click("#tab-launch");
await pg.waitForSelector("#ly-new", { timeout: 10000 });
ok(await pg.isVisible("#secbar .sec:has-text('Smart Layouts')"), "Smart Launchers has a Smart Layouts section");
ok(!(await pg.isVisible("#launch-add")), "the launchers' own controls are hidden in this section");
await pg.click("#ly-new");
await pg.waitForSelector("#ly-stage");
const stageOpts = await pg.$$eval("#ly-stage option", (o) => o.map((x) => x.value));
ok(stageOpts.includes("uc.main.living") && !stageOpts.includes("uc.main.big"), "only one-page activities can be the default one");
ok(await pg.isDisabled("#ly-add"), "a layout can be added once the default activity is picked");
await pg.selectOption("#ly-stage", "uc.main.living");
ok(await pg.$eval("#ly-name", (i) => i.value) === "Living room", "the Smart Layout is named after its default activity");
await pg.click("#ly-add");
await pg.waitForSelector("#ly0-0-f");
const fromOpts = await pg.$$eval("#ly0-0-f option", (o) => o.map((x) => x.value));
ok(fromOpts.includes("uc.main.zidoo") && !fromOpts.includes("uc.main.living") && !fromOpts.includes("uc.main.big"), "a layout borrows another one-page activity");
await pg.selectOption("#ly0-0-f", "uc.main.zidoo");
ok(await pg.$eval("#ly0-0-n", (i) => i.value) === "Zidoo", "picking the activity names the layout (\"Watch\" left off)");
const SW = ".lyrule details:has(summary:has-text('Steps when switching to it'))", PO = ".lyrule details:has(summary:has-text('Power off with this layout'))";
ok(await pg.$$eval(SW + " .line", (l) => l.length) === 3, "switching to it: Zidoo's start steps are there as steps (3), not a list to look at");
ok(await pg.$$eval(PO + " .line", (l) => l.length) === 1, "power off: the activity's power-off is there as steps");
ok(await pg.$$eval(SW + " .line select", (l) => l.every((x) => !x.disabled)), "every step can be edited");
await pg.check("#ly0-0-o");
await pg.click(SW + " button:has-text('Add step')");
ok(await pg.$$eval(SW + " .line", (l) => l.length) === 4, "a step can be added to them");
await pg.click(PO + " button:has-text('Add wait')");
ok(await pg.$$eval(PO + " .line", (l) => l.length) === 2, "power-off: a device command and a wait");
// the default layout's own sections
ok(await pg.$$eval(".lysteps:has(summary:has-text('going back to the default layout')) .line", (l) => l.length) === 1, "going back to the default layout: Living room's start steps are there as steps");
ok(await pg.$$eval(".lysteps:has(summary:has-text('Power off with the default layout')) .line", (l) => l.length) === 1, "the default layout's power-off is there as steps");
ok(/Change Smart Layout: Living room/.test(await pg.textContent("#ly-root")), "the remote entity is named, to add it on the remote");
await pg.selectOption("#ly0-0-m", "controls");
ok(!(await pg.isVisible(SW + " .line")) && /\(off\)/.test(await pg.textContent(SW + " summary")), "only the screen and buttons: the steps are off");
await pg.selectOption("#ly0-0-m", "steps");
ok(await pg.$$eval(SW + " .line", (l) => l.length) === 4, "…and back, the steps are still there");
// a second layout with no condition, only for a button; and a Change layout step
await pg.click("#ly-add");
await pg.selectOption("#ly0-1-f", "uc.main.radio");
await pg.locator(".lyrule").nth(1).locator(".branch button:has-text('Remove')").first().click();
ok(/only with a button/.test(await pg.locator(".lyrule").nth(1).textContent()), "a layout without a condition: only with a button");
// a second Smart Layout
await pg.click("#ly-new");
const stage2 = await pg.$$eval("#ly-stage option", (o) => o.map((x) => x.value));
ok(!stage2.includes("uc.main.living") && !stage2.includes("uc.main.zidoo") && stage2.includes("uc.main.bed"), "a second Smart Layout can't use the first one's default activity or its layouts' activities");
await pg.selectOption("#ly-stage", "uc.main.bed");
await pg.click("#ly-add");
await pg.selectOption("#ly1-0-f", "uc.main.radio");
ok(await pg.$$eval(".lysets button[role=tab]", (b) => b.map((x) => x.textContent).join("|")) === "Living room|Bedroom", "both Smart Layouts are listed");
ok(await pg.$eval("#ly-dirty", (e) => e.textContent) === "Not saved yet.", "unsaved changes are shown");
await pg.click(".lysets button:has-text('Living room')");
await pg.screenshot({ path: path.join(SH, "layouts-edit.png"), fullPage: true });
await pg.click("#ly-save");
await pg.waitForSelector("#ly-msg.ok", { timeout: 5000 });
ok(/Saved\. "Living room": 2 devices added/.test(await pg.textContent("#ly-msg")), "saved, with the integration's note");
const z = saved?.sets[0]?.rules[0];
ok(saved?.sets.length === 2 && saved.sets[0].stage === "uc.main.living" && saved.sets[1].rules[0].from === "uc.main.radio", "what's sent: two Smart Layouts");
ok(z?.from === "uc.main.zidoo" && z.mode === "steps" && z.turnOff && z.enter.length === 4 && z.enter[1].delay === 2000 && z.enter[2].cmd === "media_player.home" && z.power === "custom" && z.powerOff.length === 2 && z.powerOff[0].cmd === "media_player.off" && "delay" in z.powerOff[1], "the layout: its steps (copied, plus one) and power-off: " + JSON.stringify(z?.enter));
ok(saved.sets[0].skipOn === true && saved.sets[0].back.length === 1 && saved.sets[0].power === "custom" && saved.sets[0].powerOff[0].cmd === "media_player.off", "the default layout: going-back steps, skip powered-on devices, its power-off");
ok(saved.sets[0].rules[1]?.if === "manual", "the button-only layout is saved as manual");
ok(/is on screen\s*·\s*showing\s*Zidoo/.test(await pg.textContent("#ly-live")) && await pg.isVisible("#ly-root [data-now]:has-text('on the screen now')"), "Now: on screen, showing Zidoo, and the layout says so");
ok(/1\.8 s/.test(await pg.textContent("#ly-live")), "how long the change took");
await pg.screenshot({ path: path.join(SH, "layouts-saved.png"), fullPage: true });
await pg.click("#ly-restore");
await pg.waitForFunction(() => /Put back by you/.test(document.querySelector("#ly-live")?.textContent || ""), null, { timeout: 5000 });
ok(/its own layout/.test(await pg.textContent("#ly-live")), "Put the default layout back: its own layout, paused until it's turned off");
await pg.click(".lysets button:has-text('Bedroom')");
ok(/Bedroom\s*is off/.test(await pg.textContent("#ly-live")), "the Bedroom Smart Layout shows its own state");
// the Change layout step, in a layout's own steps
await pg.click(".lysets button:has-text('Living room')");
const lineSel = ".lyrule details:has(summary:has-text('Steps when switching to it')) .line";
await pg.locator(lineSel).last().locator("select").first().selectOption("layout");
await pg.waitForSelector(lineSel + " select[aria-label='Smart Layout']");
const tos = await pg.locator(lineSel).last().locator("select[aria-label='Show'] option").allTextContents();
ok(tos.includes("next layout") && tos.includes("Zidoo") && tos.includes("the default layout") && tos.some((t) => /automatic again/.test(t)), "Change layout step: next, the default one, a layout, or automatic again: " + tos.join("|"));
// the Launchers section is still there
await pg.click("#secbar .sec:has-text('Launchers')");
ok(await pg.isVisible("#launch-add") && !(await pg.isVisible("#ly-stage")), "the Launchers section still works");
ok(!errs.length, "no page errors: " + errs.join("; "));
console.log("screenshots in " + SH);
await b.close(); mock.close();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
