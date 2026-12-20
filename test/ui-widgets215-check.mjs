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
const STRIP = "hass.main.light.strip";
MOCK.S.entities.push({ entity_id: STRIP, entity_type: "light", integration_id: "hass.main", name: { en: "LED Strip" }, features: ["on_off", "toggle", "dim", "color"], attributes: { state: "ON", hue: 120, saturation: 255, brightness: 200 } });
const port = 21532;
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
const w = MOCK.S.activities["uc.main.watch"];
w.pages[0].items = []; w.pages[0].grid = { width: 4, height: 6 };
await open();
ok(await pg.isVisible(".pal.off:has-text('Toggle')") && await pg.isVisible(".pal.off:has-text('Colour wheel')") && /2\.15/.test(await pg.textContent(".pal.off:has-text('Toggle')")), "2.14: Toggle and Colour wheel are shown greyed out, 'firmware 2.15+'");
MOCK.S.os = "2.15.0"; await open();
ok(await pg.isVisible(".pal:not(.off):has-text('Toggle')"), "2.15: Toggle can be dragged");
await pg.dragAndDrop(".pal:has-text('Toggle')", "#grid .cell[data-k='0,5']");
await pg.waitForSelector("#grid .item.toggle");
const tg = await pg.$eval("select[aria-label=Switches]", (x) => [...x.options].map((o) => o.textContent));
ok(tg.includes("Living Room TV") && tg.includes("Living Room Subwoofer") && tg.includes("LED Strip") && !tg.includes("Living Room Temperature") && !tg.includes("TV Apps"), "the toggle offers what can be switched (players with on/off, switches, lights), not sensors / selects: " + tg.join(", "));
await pg.selectOption("select[aria-label=Switches]", MOCK.TV);
const what = await pg.$eval("select[aria-label=What]", (x) => [...x.options].map((o) => o.value));
ok(JSON.stringify(what) === JSON.stringify(["on_off", "mute"]), "TV: On / off and Mute (it has mute_toggle, no shuffle): " + what);
await pg.selectOption("select[aria-label=What]", "mute");
await pg.fill("#insp input[maxlength='50']", "Mute");
// resize to 2 × 1, label left
await pg.dragAndDrop(".pal:has-text('Colour wheel')", "#grid .cell[data-k='0,0']");
await pg.waitForSelector("#grid .item.color_wheel");
const lt = await pg.$eval("select[aria-label=Light]", (x) => [...x.options].map((o) => o.textContent));
ok(lt.includes("LED Strip") && !lt.includes("Table Lamp"), "the colour wheel offers only lights with colour: " + lt.join(", "));
ok(await pg.$eval("#grid .item.color_wheel", (n) => !!n.querySelector(".wheel .mk")), "the wheel marks the light's current colour");
const cw = await pg.$eval("#grid .item.color_wheel", (n) => [n.style.gridColumn, n.style.gridRow].join(" "));
await pg.selectOption("select[aria-label=Sends]", "live");
await pg.screenshot({ path: SH + "/widgets215.png" });
await save();
const T = w.pages[0].items.find((x) => x.type === "toggle"), C = w.pages[0].items.find((x) => x.type === "color_wheel");
ok(T?.toggle?.entity_id === MOCK.TV && T.toggle.feature === "mute" && T.text === "Mute" && T.size.width === 1 && T.size.height === 1, "saved: a 1 × 1 Mute toggle for the TV: " + JSON.stringify(T));
ok(C?.color_wheel?.entity_id === STRIP && C.color_wheel.update_mode === "live" && C.size.width === 2 && C.size.height === 2 && !("icon" in C), "saved: a 2 × 2 colour wheel for the strip, live: " + JSON.stringify(C));
ok(w.entity_ids.includes(STRIP) && w.entity_ids.includes(MOCK.TV), "their devices were added to the activity");
// too small for a wheel
w.pages[0].items = Array.from({ length: 23 }, (_, i) => ({ type: "text", text: "x", location: { x: i % 4, y: Math.floor(i / 4) }, size: { width: 1, height: 1 } }));
await open();
await pg.dragAndDrop(".pal:has-text('Colour wheel')", "#grid .cell[data-k='3,5']");
const dm = await pg.textContent("#dropmsg"); ok(!(await pg.$("#grid .item.color_wheel")) && /2 × 2|overlaps/.test(dm), "no 2 × 2 free: the wheel isn't dropped, and it says why: " + dm);
// media widget: hide the row of control buttons (2.15)
w.pages[0].items = [{ type: "media_player", location: { x: 0, y: 0 }, size: { width: 4, height: 3 }, media_player_id: MOCK.TV }];
await open();
await pg.click("#grid .item.media");
ok(await pg.isChecked("input[aria-label='Show the control buttons']") && await pg.$("#grid .item.media .mctl"), "media widget: the control row is shown by default");
await pg.uncheck("input[aria-label='Show the control buttons']");
ok(!(await pg.$("#grid .item.media .mctl")), "unticked: the preview hides the row");
await save();
ok(w.pages[0].items[0].media_player?.show_controls === false, "saved: media_player.show_controls false: " + JSON.stringify(w.pages[0].items[0]));
// home group background darkening (2.15)
MOCK.S.resources.BackgroundImage = { ...(MOCK.S.resources.BackgroundImage || {}), "hdr.jpg": 30000 };
MOCK.S.homePages[0].image = "custom:hdr.jpg";
await open(); await pg.click("#mode-home");
const rng = "input[aria-label='Darken the background of Living room']";
await pg.waitForSelector(rng);
ok(await pg.$eval(rng, (x) => x.value) === "70", "home group: Darken starts at the remote's 70 %");
await pg.$eval(rng, (x) => { x.value = "30"; x.dispatchEvent(new Event("input", { bubbles: true })); });
await pg.click("#hsave");
await pg.waitForFunction(() => /Saved|No changes/.test(document.querySelector("#hstatus")?.textContent || ""), null, { timeout: 10000 }).catch(() => {});
ok(MOCK.S.homePages[0].image_dim === 30 && MOCK.S.homePages[0].image === "custom:hdr.jpg", "saved: image_dim 30: " + JSON.stringify(MOCK.S.homePages[0]));
// on 2.14 neither is offered or sent
MOCK.S.os = "2.14.0"; await open(); await pg.click("#mode-home");
ok(!(await pg.$(rng)), "2.14: no Darken for home groups");
ok(!errs.length, "no page errors " + errs.join("; "));
await b.close(); process.exit(fails ? 1 : 0);
