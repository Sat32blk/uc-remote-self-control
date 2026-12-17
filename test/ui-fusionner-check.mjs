// Browser check (not part of npm test): Image Fusionner tiles in the Page Editor: transparent placeholders.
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
const port = 21531;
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


// ---- Image Fusionner: transparent placeholder tiles are kept for the layout, never added to the page / remote ----
const w = MOCK.S.activities["uc.main.watch"];
w.pages[0].items = []; w.pages[0].grid = { width: 2, height: 2 };
await open();
// the screen is the remote's 480 × 854 with square cells 480 ÷ columns wide from 105 px down, as Image Fusionner draws
// its backgrounds; a picture of its own fills its cell (tiles touching)
w.pages[0].items = [{ type: "icon", location: { x: 1, y: 1 }, size: { width: 1, height: 1 }, icon: "custom:netflix.png" }]; await open();
const geo = await pg.evaluate(() => { const s = document.querySelector(".screen").getBoundingClientRect(), r = document.querySelector("#grid .item").getBoundingClientRect(), k = 480 / s.width; return [s.height * k, (r.left - s.left) * k, (r.top - s.top) * k, r.width * k, r.height * k].map((v) => Math.round(v)); });
ok(JSON.stringify(geo) === JSON.stringify([854, 240, 345, 240, 240]), "2 × 2 page: the picture at r2c2 covers 240,345 – 480,585 of 480 × 854: " + JSON.stringify(geo));
w.pages[0].items = []; await open();
await pg.evaluate(async () => {
  const c = document.createElement("canvas"); c.width = c.height = 8; const g = c.getContext("2d"); g.fillStyle = "#c33"; g.fillRect(0, 0, 8, 8);
  const blob = await new Promise((r) => c.toBlob(r, "image/png"));
  const f = (n) => ({ folder: "Remote/black", name: n, size: blob.size, mod: Date.now(), h: n.length.toString(36).padStart(7, "0"), blob });
  FUS.setPath("C:\\x\\Image_Fusionner");
  const rec = { root: "Image_Fusionner", path: FUS.path(), at: Date.now(), tiles: [f("remote_r1c1-black-power.png"), f("remote_r1c2-transparent.png"), f("remote_r2c1-transparent.png"), f("remote_r2c2-black-home.png")], left: [], empty: [] };
  await FUS.save(rec); FUS.use(rec); setLib("fus"); FUS_OPEN = { "Remote/black": true }; renderFus();
});
await pg.waitForSelector("#fus-list .fus-tile.clear");
ok((await pg.$$eval("#fus-list .fus-tile.clear", (x) => x.length)) === 2 && (await pg.$$eval("#fus-list .fus-tile:not(.clear) img", (x) => x.length)) === 2, "placeholders are shown as empty spots, the real tiles as pictures");
await pg.click("#fus-list .fus-add");
const items = await pg.evaluate(() => page().items.map((i) => i.icon));
ok(items.length === 2 && items.every((n) => !/transparent/i.test(n)), "Add to page: only the 2 real tiles go on the page: " + JSON.stringify(items));
ok(/2 spots stay empty \(2 transparent placeholders/.test(await pg.textContent("body")), "says the placeholders were left out");

// ---- page backgrounds: Image Fusionner's Output_Images\Backgrounds, used / not used, delete ----
MOCK.S.resources.BackgroundImage = { "living-room-1.png": 50000, "old-unused.jpg": 40000 };
w.uiBg = undefined; w.pages[0].items = []; w.pages[0].grid = { width: 4, height: 6 }; w.pages[0].background = { image: "custom:living-room-1.png", scale: "fill", align: "center", dim: 40 };
await open();
await pg.evaluate(async () => {
  const make = async (W, H) => { const c = document.createElement("canvas"); c.width = W; c.height = H; const g = c.getContext("2d"); g.fillStyle = "#246"; g.fillRect(0, 0, W, H); return new Promise((r) => c.toBlob(r, "image/png")); };
  const blob = await make(480, 800), small = await make(48, 80);
  const rec = { root: "Image_Fusionner", path: FUS.path(), at: Date.now(), tiles: [], backgrounds: [{ name: "Night sky.png", size: blob.size, mod: Date.now(), h: "abc1234", blob }, { name: "Small.png", size: small.size, mod: Date.now(), h: "def5678", blob: small }], left: [], empty: [] };
  await FUS.save(rec); FUS.use(rec);
});
await pg.click("#pbg"); await pg.waitForSelector("#tp .bgtile");
const tl = await pg.$$eval("#tp .bgtile[aria-label]", (x) => x.map((b) => [b.getAttribute("aria-label"), b.querySelector(".sdot")?.className]));
ok(tl.some(([n, c]) => n === "living-room-1.png" && /used/.test(c)) && tl.some(([n, c]) => n === "old-unused.jpg" && /free/.test(c)), "on the remote: the page's background marked used, the other one not used: " + JSON.stringify(tl));
ok(tl.some(([n]) => n === "Image Fusionner Night sky") && /1 not used/.test(await pg.textContent("#tp")), "Image Fusionner's Backgrounds are offered, and the count of unused shows");
await pg.click("#tp .bgtile[aria-label='Image Fusionner Night sky']");
await pg.waitForFunction(() => /Uploaded/.test(document.querySelector("#tp .status")?.textContent || ""), null, { timeout: 8000 }).catch(() => {});
const up = Object.keys(MOCK.S.resources.BackgroundImage).find((n) => /Night_sky/.test(n));
ok(up && /_abc1234\.png$/.test(up) && /unchanged/.test(await pg.textContent("#tp .status")), "picked (already 480 × 800): uploaded as it is, under its name + fingerprint: " + up);
await pg.click("#tp .bgtile[aria-label='Image Fusionner Small']");
await pg.waitForFunction(() => /Uploaded Small/.test(document.querySelector("#tp .status")?.textContent || ""), null, { timeout: 8000 }).catch(() => {});
const up2 = Object.keys(MOCK.S.resources.BackgroundImage).find((n) => /Small/.test(n));
ok(up2 && /_def5678\.jpg$/.test(up2) && /resized/.test(await pg.textContent("#tp .status")), "a picture of another size is still made full screen: " + up2);
await pg.click("#tp button:has-text('Delete pictures…')");
await pg.click("#tp button:has-text('Select the')");
const delBtn = "#tp button.danger";
await pg.click(delBtn); await pg.click(delBtn);
await pg.waitForFunction(() => /deleted from the remote/.test(document.querySelector("#tp .status")?.textContent || ""), null, { timeout: 8000 }).catch(() => {});
ok(!("old-unused.jpg" in MOCK.S.resources.BackgroundImage) && !(up in MOCK.S.resources.BackgroundImage) && "living-room-1.png" in MOCK.S.resources.BackgroundImage && up2 in MOCK.S.resources.BackgroundImage, "delete: the unused ones go (the used and the one picked now stay): " + JSON.stringify(Object.keys(MOCK.S.resources.BackgroundImage)));
await pg.screenshot({ path: path.join(SH, "bg-delete.png") });
ok(!errs.length, "no page errors " + errs.join("; "));
await b.close(); process.exit(fails ? 1 : 0);
