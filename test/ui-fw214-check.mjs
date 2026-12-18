// Browser check (not part of npm test): Remote firmware 2.14 in the Page Editor: page backgrounds, the web view widget,
// home-group background size; nothing new is offered or sent on older firmware.
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT || "playwright");
import { startWebServer } from "../src/bin/web.js";
import { CoreClient } from "../src/bin/core.js";
import * as MOCK from "./mock-editor-core.js";
const mock = await MOCK.startMockEditorCore(0);
const addr = "127.0.0.1:" + mock.address().port;
const core = new CoreClient(addr, { apiKey: "k" });
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-fw-"));
const WV = "uc_web.main.dash";
const NUM = "amp.main.number.bass";
const setFw = (os) => { MOCK.S.os = os; MOCK.S.entities = MOCK.S.entities.filter((e) => e.entity_id !== WV && e.entity_id !== NUM); if (os >= "2.14") MOCK.S.entities.push({ entity_id: WV, entity_type: "webview", integration_id: "uc_web.main", name: { en: "Energy dashboard" }, features: [], attributes: { state: "ON" } }, { entity_id: NUM, entity_type: "number", integration_id: "amp.main", name: { en: "Bass" }, features: [], attributes: { state: "ON", value: 2 }, options: { min: -10, max: 10, step: 1, unit: "dB" } }); };
setFw("2.14.0");
const port = 21530;
startWebServer({ port, pagePath: new URL("../src/bin/web/builder.html", import.meta.url).pathname, editorPath: new URL("../src/bin/web/editor.html", import.meta.url).pathname, dataDir,
  getCore: () => core, makePinClient: (pin) => new CoreClient(addr, { pin }), smart: () => null, controls: () => ({}), settings: {}, loadRulesText: () => ({ text: "{}" }), defaultRulesText: () => "{}",
  saveRules: () => {}, validate: () => [], stateIcons: () => ({}), validateIcons: () => ({ errors: [] }), extras: () => ({}), controlsApi: {}, deviceStates: () => ({}), validateExtras: () => ({ errors: [] }),
  returnSettings: async () => ({}), saveReturn: async () => [], templatesApi: {}, triggersApi: { get: () => ({ triggers: [], view: [] }), config: () => [] }, onScreen: () => null, version: "test", log: () => {}, warn: () => {} });
await new Promise((r) => setTimeout(r, 300));
const base = `http://127.0.0.1:${port}`;
const login = await fetch(base + "/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin: "1234" }) });
const [name, value] = (login.headers.get("set-cookie") || "").split(";")[0].split("=");
const b = await chromium.launch(); const ctx = await b.newContext({ viewport: { width: 1400, height: 1000 } });
await ctx.addCookies([{ name, value, url: base }]);
const pg = await ctx.newPage(); const errs = []; pg.on("pageerror", (e) => errs.push(e.message));
await pg.addInitScript(() => { try { localStorage.setItem("scb_tour_offer", JSON.stringify({ off: true, seen: {} })); } catch {} });
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const SH = process.env.SHOTS || fs.mkdtempSync(path.join(os.tmpdir(), "sc-fw-shots-"));
const ups = []; pg.on("request", (r) => { if (r.url().endsWith("/api/core/upload")) ups.push(JSON.parse(r.postData())); });
const jpegSize = (b64) => { const d = Buffer.from(b64, "base64"); for (let i = 2; i < d.length - 9; i++) if (d[i] === 0xff && d[i + 1] >= 0xc0 && d[i + 1] <= 0xc2) return [d.readUInt16BE(i + 7), d.readUInt16BE(i + 5)]; return null; };
const open = async () => { await pg.goto(base + "/editor"); await pg.waitForSelector("#newact-box button:has-text('Delete')", { timeout: 15000 }); await pg.selectOption("#act", "uc.main.watch"); };
const save = async () => { await pg.click("#save");  await pg.waitForFunction(() => /^(No changes|Saved)/.test(document.querySelector("#savestatus").textContent), null, { timeout: 15000 }).catch(async (e) => { console.log("  save stuck:", await pg.textContent("#savestatus"), "|", await pg.$eval("#save", (x) => x.disabled), "|", (await pg.textContent("body")).match(/(Nothing saved|Couldn.t|error)[^\n]{0,120}/i)?.[0]); throw e; }); };
// a picture from the computer (a 1000 × 700 PNG)
const png = await pg.evaluate(async () => { const c = document.createElement("canvas"); c.width = 1000; c.height = 700; const g = c.getContext("2d"); g.fillStyle = "#2a6"; g.fillRect(0, 0, 1000, 700); g.fillStyle = "#fff"; g.fillRect(100, 100, 300, 300); return c.toDataURL("image/png").split(",")[1]; });
const picFile = path.join(SH, "sofa.png"); fs.writeFileSync(picFile, Buffer.from(png, "base64"));

await open();
// ---- page background ----
ok(await pg.isVisible("#pbg"), "2.14: the page has a Background… button");
await pg.click("#pbg");
await pg.waitForSelector("#tp .bgtiles", { timeout: 8000 }).catch(async (e) => { console.log("ERRS", errs); throw e; });
await pg.setInputFiles("#tp input[type=file]", picFile);
await pg.waitForFunction(() => /Uploaded/.test(document.querySelector("#tp .status")?.textContent || ""), null, { timeout: 10000 });
const sz = jpegSize(ups.at(-1).data);
ok(ups.at(-1).type === "BackgroundImage" && sz && sz[0] === 480 && sz[1] === 800, "a picture from the computer is made 480 × 800 for the Remote 3 (" + sz + ")");
await pg.selectOption("#tp select[aria-label=Fit]", "fit");
await pg.selectOption("#tp select[aria-label=Align]", "top");
await pg.fill("#tp input[aria-label=Darken]", "60");
await pg.screenshot({ path: SH + "/bg-dialog.png" });
await pg.click("#tp button:has-text('Use it')");
ok(/url\(/.test(await pg.$eval(".screen", (x) => x.style.backgroundImage)), "the editor's screen shows the background");
await pg.screenshot({ path: SH + "/bg-screen.png" });
await save();
const w = MOCK.S.activities["uc.main.watch"];
ok(w.pages[0].background?.image === "custom:sofa.jpg" && w.pages[0].background.scale === "fit" && w.pages[0].background.align === "top" && w.pages[0].background.dim === 60, "saved on the page: " + JSON.stringify(w.pages[0].background));
// every page (the default background)
await open();
await pg.click("#pbg");
await pg.click("#tp input[name=bgscope] >> nth=1");
await pg.click("#tp .bgtile[aria-label='living-room-1.png']");
await pg.click("#tp button:has-text('Use it')");
await save();
ok(w.uiBg?.image === "custom:living-room-1.png" && w.pages[0].background?.image === "custom:sofa.jpg", "the default background of every page is saved; the page keeps its own");
// a later page change doesn't touch the background
await open();
await pg.fill("#pname", "Main page");
await save();
const pc = MOCK.calls.filter((c) => c.m === "PATCH" && /\/ui\/pages\//.test(c.p)).at(-1);
ok(pc && !("background" in (pc.b || {})) && w.pages[0].background?.image === "custom:sofa.jpg", "renaming a page doesn't send or lose its background");
// remove it
await pg.click("#pbg"); await pg.click("#tp input[name=bgscope] >> nth=0"); await pg.click("#tp .bgtile.none >> nth=0"); await pg.click("#tp button:has-text('Use it')"); await save();
ok(!w.pages[0].background, "None removes the page's background");

// ---- web view widget ----
await open();
ok(await pg.isVisible(".pal:has-text('Web view')"), "2.14: Web view is in the widgets");
// a free 4 × 4 spot: empty the page first
w.pages[0].items = []; await open();
await pg.dragAndDrop(".pal:has-text('Web view')", "#grid .cell[data-k='0,0']");
await pg.waitForSelector("#grid .item.webview");
await pg.screenshot({ path: SH + "/webview.png" });
await pg.selectOption("select[aria-label=Touch]", "0");
await save();
const wvItem = w.pages[0].items.find((x) => x.type === "webview");
ok(wvItem?.webview?.webview_id === WV && wvItem.webview.interactive === false && wvItem.size.width === 4 && wvItem.size.height === 4 && w.entity_ids.includes(WV), "saved: a 4 × 4 web view widget, the web view added to the activity's devices: " + JSON.stringify(wvItem?.webview));
await open();
await pg.evaluate(() => addPage());
await pg.dragAndDrop(".pal:has-text('Web view')", "#grid .cell[data-k='0,0']");
ok(/one web view|at least 3 × 3/.test(await pg.textContent("#dropmsg")), "a second web view (or one with no room) is refused: " + (await pg.textContent("#dropmsg")));

// ---- slider and number widgets ----
await open();
ok(await pg.isVisible(".pal:has-text('Slider')") && await pg.isVisible(".pal:has-text('Number'):not(:has-text('pad'))"), "2.14: Slider and Number are in the widgets");
w.pages[0].items = []; await open();
await pg.dragAndDrop(".pal:has-text('Slider')", "#grid .cell[data-k='0,5']");
await pg.waitForSelector("#grid .item.slider");
const ctl = await pg.$eval("select[aria-label=Controls]", (x) => [...x.options].map((o) => o.textContent));
ok(ctl.includes("Living Room TV") && ctl.includes("Bass") && !ctl.includes("Living Room Roku"), "the slider offers only devices with a level (TV volume, a number), not the Roku: " + ctl.join(", "));
await pg.selectOption("select[aria-label=Controls]", MOCK.TV);
await pg.selectOption("select[aria-label=Look]", "bar");
await pg.fill("input[aria-label=Highest]", "60"); await pg.press("input[aria-label=Highest]", "Tab");
await pg.dragAndDrop(".pal:has-text('Number'):not(:has-text('pad'))", "#grid .cell[data-k='0,4']");
await pg.waitForSelector("#grid .item.number", { timeout: 5000 }).catch(async (e) => { console.log("DROP:", await pg.textContent("#dropmsg"), errs); throw e; });
await pg.selectOption("select[aria-label='Shown as']", "stepper");
await pg.screenshot({ path: SH + "/sliders.png" });
await save();
const sl = w.pages[0].items.find((x) => x.type === "slider"), nu = w.pages[0].items.find((x) => x.type === "number");
ok(sl?.slider?.entity_id === MOCK.TV && sl.slider.feature === "volume" && sl.slider.style === "bar" && sl.slider.max === 60 && sl.size.width === 2 && sl.size.height === 1 && sl.text === "Volume", "saved: a 2 × 1 volume slider (the smallest, its starting size), bar look, up to 60: " + JSON.stringify(sl?.slider));
ok(nu?.number?.number_id === NUM && nu.number.display_mode === "stepper", "saved: the number widget as − value +: " + JSON.stringify(nu?.number));
ok(w.entity_ids.includes(MOCK.TV), "the slider's device is in the activity");
await open();
ok((await pg.$$eval("#grid .item.slider, #grid .item.number", (x) => x.length)) === 2 && /60|–|%|\d/.test(await pg.textContent("#grid .item.slider")), "they load again and show their values");

// ---- widgets can pick a device that isn't on the remote yet (like icon / text buttons) ----
w.pages[0].items = []; await open();
await pg.dragAndDrop(".pal:has-text('Sensor')", "#grid .cell[data-k='0,0']");
await pg.waitForSelector("#grid .item.sensor");
await pg.waitForFunction(() => [...document.querySelectorAll("select[aria-label=Device] optgroup")].some((g) => g.label.startsWith("Not added yet")), null, { timeout: 8000 });
const sg = await pg.$$eval("select[aria-label=Device] optgroup", (gs) => gs.map((g) => [g.label, [...g.children].map((o) => o.textContent)]));
const sNew = sg.find((g) => g[0].startsWith("Not added yet"));
ok(sNew && sNew[1].length === 1 && /Kitchen Motion/.test(sNew[1][0]), "sensor widget: Not added yet lists only sensors: " + JSON.stringify(sg));
await pg.selectOption("select[aria-label=Device]", { label: sNew[1][0] });
await pg.waitForFunction(() => /Kitchen Motion was added to the remote/.test(document.querySelector("#insp")?.textContent || ""), null, { timeout: 8000 }).catch(() => {});
ok(/Kitchen Motion was added to the remote/.test(await pg.textContent("#insp")) && /Kitchen Motion/.test(await pg.$eval("select[aria-label=Device]", (x) => x.selectedOptions[0]?.textContent || "")), "picked: added to the remote and shown by the widget");
await pg.dragAndDrop(".pal:has-text('Slider')", "#grid .cell[data-k='0,5']");
await pg.waitForSelector("#grid .item.slider");
const cg = await pg.$$eval("select[aria-label=Controls] optgroup", (gs) => gs.map((g) => [g.label, [...g.children].map((o) => o.textContent)]));
const cNew = cg.find((g) => g[0].startsWith("Not added yet"));
ok(cNew && cNew[1].some((t) => /Desk Lamp/.test(t)) && !cNew[1].some((t) => /Porch|Fan|Motion/.test(t)), "slider widget: Not added yet lists only what has a level (Desk Lamp, not the porch light): " + JSON.stringify(cNew));

// ---- home group backgrounds: 480 × 275 ----
ok(await pg.evaluate(() => /480 × 275/.test(document.body.innerHTML)), "home group backgrounds are described as 480 × 275");

// ---- older firmware ----
setFw("2.12.1");
await open();
const n0 = MOCK.calls.length;
ok(!(await pg.isVisible("#pbg")) && !(await pg.isVisible(".pal:has-text('Web view')")) && !(await pg.isVisible(".pal:has-text('Slider')")), "2.12: no Background… button, no Web view, Slider or Number widget");
await pg.fill("#pname", "Main");
await save();
const bad = MOCK.calls.slice(n0).filter((c) => c.b && typeof c.b === "object" && "background" in c.b);
ok(MOCK.calls.length > n0 && !bad.length, "2.12: saving a page sends no background " + JSON.stringify(bad));
ok(!errs.length, "no page errors " + errs.join(" | "));
console.log("screenshots:", SH);
await b.close(); mock.close(); process.exit(fails ? 1 : 0);
