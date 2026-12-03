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
const acts = [{ id: "uc.main.living", name: "Living room", pages: 1 }, { id: "uc.main.zidoo", name: "Watch Zidoo", pages: 1 }, { id: "uc.main.big", name: "Big one", pages: 3 }];
let saved = null;
const view = { stage: "", rename: true, rules: [], current: "", swapping: null, paused: false, snap: null, status: { stageOn: true, conds: {}, history: [] } };
const layoutsApi = {
  get: async () => ({ ...view, activities: acts }),
  status: () => view,
  save: async (body) => {
    const v = validateLayouts(body);
    if (v.errors.length) return { ok: false, errors: v.errors };
    saved = v.cfg;
    Object.assign(view, v.cfg, { snap: { name: "Living room", at: new Date().toISOString() } });
    // pretend its condition matches straight away
    view.current = v.cfg.rules[0]?.id || "";
    view.status = { stageOn: true, conds: { [view.current]: true }, ms: 1800, at: new Date().toISOString(), history: [{ at: new Date().toISOString(), to: v.cfg.rules[0]?.name, why: "it matches", ms: 1800 }] };
    return { ok: true, errors: [], notes: ["2 devices added to the default activity"], ...view };
  },
  restore: async () => { view.current = ""; view.paused = true; return { ok: true }; }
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
await pg.waitForSelector("#ly-stage", { timeout: 10000 });
ok(await pg.isVisible("#secbar .sec:has-text('Smart Layouts')"), "Smart Launchers has a Smart Layouts section");
ok(!(await pg.isVisible("#launch-add")), "the launchers' own controls are hidden in this section");
const stageOpts = await pg.$$eval("#ly-stage option", (o) => o.map((x) => x.value));
ok(stageOpts.includes("uc.main.living") && !stageOpts.includes("uc.main.big"), "only one-page activities can be the default one");
ok(await pg.isDisabled("#ly-root button:has-text('+ Add a layout')"), "a layout can be added once the default activity is picked");
await pg.selectOption("#ly-stage", "uc.main.living");
await pg.click("#ly-root button:has-text('+ Add a layout')");
await pg.waitForSelector("#ly0-f");
const fromOpts = await pg.$$eval("#ly0-f option", (o) => o.map((x) => x.value));
ok(fromOpts.includes("uc.main.zidoo") && !fromOpts.includes("uc.main.living") && !fromOpts.includes("uc.main.big"), "a layout borrows another one-page activity");
await pg.selectOption("#ly0-f", "uc.main.zidoo");
ok(await pg.$eval("#ly0-n", (i) => i.value) === "Zidoo", "picking the activity names the layout (\"Watch\" left off)");
ok(await pg.isVisible("#ly-root .lyrule .line select"), "the layout has a condition row");
await pg.selectOption("#ly0-m", "devices");
ok(await pg.isVisible("#ly0-o"), "\"Screen, buttons and devices\" offers turning off what's no longer used");
await pg.check("#ly0-o");
ok(await pg.$eval("#ly-dirty", (e) => e.textContent) === "Not saved yet.", "unsaved changes are shown");
await pg.screenshot({ path: path.join(SH, "layouts-edit.png"), fullPage: true });
await pg.click("#ly-save");
await pg.waitForSelector("#ly-msg.ok", { timeout: 5000 });
ok(/Saved\. 2 devices added/.test(await pg.textContent("#ly-msg")), "saved, with the integration's note");
ok(saved?.stage === "uc.main.living" && saved.rules[0].from === "uc.main.zidoo" && saved.rules[0].mode === "devices" && saved.rules[0].turnOff && saved.rules[0].if?.entity, "what's sent: default activity, the layout, its condition and device choices");
ok(/showing\s*Zidoo/.test(await pg.textContent("#ly-live")) && await pg.isVisible("#ly-root [data-now]:has-text('on the screen now')"), "Now: showing Zidoo, and the layout says it's on the screen");
ok(/1\.8 s/.test(await pg.textContent("#ly-live")), "how long the change took");
await pg.screenshot({ path: path.join(SH, "layouts-saved.png"), fullPage: true });
await pg.click("#ly-restore");
await pg.waitForFunction(() => /Put back by you/.test(document.querySelector("#ly-live")?.textContent || ""), null, { timeout: 5000 });
ok(/its own layout/.test(await pg.textContent("#ly-live")), "Put the default layout back: its own layout, paused until it's turned off");
// the Launchers section is still there
await pg.click("#secbar .sec:has-text('Launchers')");
ok(await pg.isVisible("#launch-add") && !(await pg.isVisible("#ly-stage")), "the Launchers section still works");
ok(!errs.length, "no page errors: " + errs.join("; "));
console.log("screenshots in " + SH);
await b.close(); mock.close();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
