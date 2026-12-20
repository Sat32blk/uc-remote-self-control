// Browser check (not part of npm test): Activity setup pop-up: after creating an activity, and from Start/Stop.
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
const seqText = (l) => l.map((x) => x.type === "delay" ? "wait " + x.delay : (x.command.entity_id.split(".").pop() + " " + x.command.cmd_id.replace(/^(media_player|remote|switch|light)\./, "") + (x.command.params?.source ? " " + x.command.params.source : "")));
await open();
// ---- a new activity: the setup opens by itself ----
await pg.click("#newact-box button:has-text('New')");
await pg.fill("input[aria-label='New activity name']", "Movie night");
await pg.click("#newact-box button:has-text('Create')");
await pg.waitForSelector("#wz-bg:not(.hidden) .wzo", { timeout: 15000 });
ok(/Set up Movie night/.test(await pg.textContent("#wz")), "creating an activity opens its setup");
const players = await pg.$$eval("#wz .wzo b", (x) => x.map((b) => b.textContent));
ok(players.includes("Living Room Roku") && players.includes("SHIELD") && players.includes("Living Room TV") && players.includes("Marantz Receiver") && !players.includes("Table Lamp") && !players.includes("Living Room Subwoofer"), "page 1 lists what plays media (players, the TV, the receiver), not lights or the sub: " + players.join(", "));
ok(!players.includes("Receiver IR"), "the receiver's IR remote is the same device as the receiver (one entry)");
await pg.click("#wz .wzo:has-text('Living Room Roku')");
await pg.click("#wz-next");
await pg.click("#wz .wzo:has-text('Living Room TV')");
const tvIn = await pg.$eval("select[aria-label='Input of Living Room TV']", (x) => [...x.options].map((o) => o.textContent));
ok(tvIn.some((t) => /HDMI 2/.test(t)), "page 2: the TV's inputs: " + tvIn.join(", "));
await pg.selectOption("select[aria-label='Input of Living Room TV']", "select source · HDMI 2");
await pg.click("#wz-next");
await pg.click("#wz .wzo:has-text('Marantz Receiver')");
const seg = await pg.$$eval("#wz .seg button", (x) => x.map((b) => b.textContent));
ok(JSON.stringify(seg) === JSON.stringify(["Network", "IR"]), "page 3: the receiver can be controlled by network or IR (separate connections): " + seg.join(", "));
await pg.click("#wz .seg button:has-text('IR')");
const avrIn = await pg.$eval("select[aria-label='Input of Marantz Receiver']", (x) => [...x.options].map((o) => o.value));
ok(avrIn.includes("INPUT_HDMI_1"), "with IR, its inputs are the IR input codes: " + avrIn.join(", "));
await pg.selectOption("select[aria-label='Input of Marantz Receiver']", "INPUT_HDMI_1");
await pg.check("#wz .wzo:has-text('Living Room Subwoofer') input");
await pg.click("#wz-next");
// page 4: an extra command
await pg.selectOption("select[aria-label='Device for the command']", MOCK.LAMP);
await pg.selectOption("#wz .wzadd select[aria-label='Command']", "on");
await pg.click("#wz .wzadd button");
ok(/Turn on/.test(await pg.textContent("#wz .wzc")), "page 4: a start command added (lamp on)");
await pg.click("#wz-next");
// page 5: groups with their activities, + new group
ok(/Living room AV/.test(await pg.textContent("#wz")) && /Watch Roku/.test(await pg.textContent("#wz")), "page 5 lists the groups with their activities");
await pg.click("#wz .wzo:has-text('Create a new group')");
ok(await pg.$eval("#wz-next", (x) => x.disabled), "a new group needs a name first");
await pg.fill("input[aria-label='New group name']", "Movie room");
await pg.screenshot({ path: SH + "/setup-p5.png" });
await pg.click("#wz-next");
await pg.waitForFunction(() => /Saved/.test(document.querySelector("#savestatus")?.textContent || ""), null, { timeout: 15000 }).catch(() => {});
const nid = Object.keys(MOCK.S.activities).find((k) => MOCK.S.activities[k].name?.en === "Movie night" || MOCK.S.activities[k].name === "Movie night");
const nm = MOCK.S.activities[nid];
const on = seqText(nm.sequences.on), off = seqText(nm.sequences.off);
ok(JSON.stringify(on) === JSON.stringify(["TV1 on", "ROKU1 on", "ir-receiver on", "subwoofer on", "wait 2000", "ir-receiver INPUT_HDMI_1", "wait 2000", "TV1 select_source HDMI 2", "lamp on"]), "start: everything on first, then the IR receiver's input at 2 s and the network TV's at 4 s, then the lamp: " + JSON.stringify(on));
ok(JSON.stringify(off) === JSON.stringify(["subwoofer off", "wait 500", "ir-receiver off", "TV1 off", "ROKU1 off"]), "off: sub, 0.5 s, then receiver, TV, Roku: " + JSON.stringify(off));

const g = Object.values(MOCK.S.groups).find((x) => (x.name?.en || x.name) === "Movie room");
ok(g && g.activity_ids.includes(nid), "the new group was made with the activity in it");
ok([MOCK.TV, MOCK.ROKU, MOCK.IR, MOCK.SUB, MOCK.LAMP].every((e) => nm.entity_ids.includes(e)), "the devices are in the activity");
// ---- an activity that's set up: from Start/Stop, starting from what it does now ----
await open(); await pg.click("#mode-pages"); await pg.click("#sub-seq");
await pg.click("#seq-wizard"); await pg.waitForSelector("#wz-bg:not(.hidden) .wzo");
ok(await pg.$eval("#wz .wzo.sel", (x) => x.textContent).then((t) => /Living Room Roku/.test(t)), "Watch TV: its player (the Roku) is already picked");
await pg.click("#wz-next");
ok(await pg.$eval("select[aria-label='Input of Living Room TV']", (x) => x.value) === "select source · HDMI 2", "its TV input is kept");
await pg.click("#wz-next"); await pg.click("#wz-next"); await pg.click("#wz-next");
ok(/Living room AV/.test(await pg.$eval("#wz .wzo.sel", (x) => x.textContent)), "its group is picked");
await pg.click("#wz button[aria-label='Close without changes']");
ok(await pg.$eval("#wz-bg", (x) => x.classList.contains("hidden")) && await pg.$eval("#save", (x) => x.disabled), "closing changes nothing");
ok(!errs.length, "no page errors " + errs.join("; "));
await b.close(); process.exit(fails ? 1 : 0);
