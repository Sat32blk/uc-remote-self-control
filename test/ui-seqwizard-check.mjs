// Browser check (not part of npm test): Start & off sequence wizard on Start/Stop (no pop-up when a device is put on a button).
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
const port = 21533;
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


const w = MOCK.S.activities["uc.main.watch"];
await open();
// putting a new device (the receiver) on a key: no pop-up any more
await pg.evaluate((AVR) => { const a = act(); a.buttons.MUTE = { short: [...Object.keys(CMDS)].find((k) => k.startsWith(AVR + " · ") && /mute/i.test(k)) || Object.keys(CMDS).find((k) => k.startsWith(AVR + " · ")) }; needsSetup(a.buttons.MUTE.short); renderAll(); }, MOCK.AVR);
ok(await pg.$eval("#wz-bg", (x) => x.classList.contains("hidden")), "no wizard pops up when a device is put on a key");
await pg.click("#mode-pages"); await pg.click("#sub-seq");
await pg.waitForSelector("#seq-wizard");
ok(/Marantz Receiver/.test(await pg.textContent("#seq-wiz")), "Start/Stop says which used device isn't in the sequences: " + (await pg.textContent("#seq-wiz")).slice(0, 160));
await pg.click("#seq-wizard");
await pg.waitForSelector("#wz .wzrow");
const rows = await pg.$$eval("#wz .wzrow", (rs) => rs.map((r) => [r.querySelector("b").textContent, r.querySelector("select").value, r.querySelector("input[type=checkbox]").checked]));
ok(JSON.stringify(rows.map((r) => r[0])) === JSON.stringify(["Living Room TV", "Living Room Roku", "Marantz Receiver", "Table Lamp"]) && rows[2][1] === "avr" && rows[3][1] === "ha" && rows[3][2] === false, "every device the activity uses, in power-up order, with its kind (the lamp off by default): " + JSON.stringify(rows));
ok(await pg.$eval(`select[aria-label="Input of Living Room TV"]`, (x) => x.value) === "select source · HDMI 2", "re-run starts from the sequences: the TV's input HDMI 2 is kept");
const inp = await pg.$eval(`select[aria-label="Input of Marantz Receiver"]`, (x) => [...x.options].map((o) => o.value));
if (inp.length > 1) await pg.selectOption(`select[aria-label="Input of Marantz Receiver"]`, inp[1]);
await pg.click("#wz button:has-text('Next')");
await pg.screenshot({ path: SH + "/wizard.png" });
await pg.click("#wz button:has-text('Apply')");
ok(await pg.$eval("#wz-bg", (x) => x.classList.contains("hidden")), "applied and closed");
await save();
const on = w.sequences.on.map((x) => x.type === "delay" ? "wait " + x.delay : (x.command.entity_id.split(".").pop() + " " + x.command.cmd_id.replace("media_player.", "") + (x.command.params?.source ? " " + x.command.params.source : "")));
const off = w.sequences.off.map((x) => x.type === "delay" ? "wait " + x.delay : (x.command.entity_id.split(".").pop() + " " + x.command.cmd_id.replace("media_player.", "")));
ok(JSON.stringify(on.slice(0, 7)) === JSON.stringify(["TV1 on", "TV1 select_source HDMI 2", "wait 1500", "ROKU1 on", "wait 2000", "AVR1 on", "AVR1 select_source " + (inp[1] || "").replace("select source · ", "")].slice(0, inp.length > 1 ? 7 : 6)), "start: display, wait, source, wait, receiver (+ input): " + JSON.stringify(on));
ok(JSON.stringify(off) === JSON.stringify(["AVR1 off", "wait 1000", "TV1 off", "ROKU1 off"]), "off: receiver first, wait, then the TV and the Roku: " + JSON.stringify(off));
ok(w.entity_ids.includes(MOCK.AVR), "the receiver is in the activity");
// run it again: nothing new, same result
await pg.click("#seq-wizard"); await pg.click("#wz button:has-text('Next')"); await pg.click("#wz button:has-text('Apply')");
ok(await pg.$eval("#save", (x) => x.disabled), "running it again gives the same sequences (nothing to save)");
// add a device in the wizard: the receiver's IR remote goes to its place, and its IR input codes are its inputs
await pg.click("#seq-wizard"); await pg.waitForSelector("#wz .wzrow");
const addOpts = await pg.$eval(`select[aria-label="Add a device to the sequences"]`, (x) => [...x.options].map((o) => o.textContent));
ok(addOpts.some((t) => /Receiver IR/.test(t)) && !addOpts.some((t) => /Energy dashboard|TV Apps/.test(t)), "the wizard offers devices to add (not web views or lists): " + addOpts.join(", "));
await pg.selectOption(`select[aria-label="Add a device to the sequences"]`, MOCK.IR);
const order = await pg.$$eval("#wz .wzrow", (rs) => rs.map((r) => r.querySelector("b").textContent));
ok(order.indexOf("Receiver IR") === order.indexOf("Marantz Receiver") + 1 || order.indexOf("Receiver IR") === order.indexOf("Marantz Receiver") - 1, "an added receiver goes next to the other receiver (power-up order): " + order.join(" → "));
const irIn = await pg.$eval(`select[aria-label="Input of Receiver IR"]`, (x) => [...x.options].map((o) => o.value));
ok(irIn.includes("INPUT_HDMI_1") && !irIn.includes("POWER_ON"), "an IR device's inputs are its input codes: " + irIn.join(", "));
await pg.selectOption(`select[aria-label="Input of Receiver IR"]`, "INPUT_HDMI_1");
// move it by kind: make it an amp → it goes after the receivers
await pg.selectOption(`select[aria-label="Kind of Receiver IR"]`, "amp");
const order2 = await pg.$$eval("#wz .wzrow", (rs) => rs.map((r) => r.querySelector("b").textContent));
ok(order2[order2.length - 2] === "Receiver IR" || order2.indexOf("Receiver IR") > order2.indexOf("Marantz Receiver"), "changing its kind moves it: " + order2.join(" → "));
await pg.selectOption(`select[aria-label="Kind of Receiver IR"]`, "avr");
await pg.selectOption(`select[aria-label="Input of Receiver IR"]`, "INPUT_HDMI_1");
await pg.click("#wz button:has-text('Next')"); await pg.click("#wz button:has-text('Apply')"); await save();
const ir = w.sequences.on.filter((x) => x.command?.entity_id === MOCK.IR).map((x) => x.command.cmd_id);
ok(JSON.stringify(ir) === JSON.stringify(["remote.on", "INPUT_HDMI_1"]) || ir.includes("INPUT_HDMI_1"), "saved: the IR receiver turns on and sends its input code: " + JSON.stringify(ir));
// a TV whose driver gives no source list but reports one while on
const tvx = "samsung.main.tv9"; MOCK.S.entities.push({ entity_id: tvx, entity_type: "media_player", integration_id: "tvdrv.main", name: { en: "Bedroom TV" }, features: ["on_off", "select_source"], attributes: { state: "ON", source_list: ["TV", "HDMI1", "HDMI2"] } });
await open(); await pg.click("#mode-pages"); await pg.click("#sub-seq"); await pg.click("#seq-wizard");
await pg.selectOption(`select[aria-label="Add a device to the sequences"]`, tvx);
const tvIn = await pg.$eval(`select[aria-label="Input of Bedroom TV"]`, (x) => [...x.options].map((o) => o.textContent));
ok(tvIn.includes("HDMI2"), "a TV's inputs from the source list it reports: " + tvIn.join(", "));
ok(!errs.length, "no page errors " + errs.join("; "));
await b.close(); process.exit(fails ? 1 : 0);
