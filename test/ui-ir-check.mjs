// Browser check (not part of npm test): the Page Editor's IR devices section.
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT || "playwright");
import { startWebServer } from "../src/bin/web.js";
import { CoreClient } from "../src/bin/core.js";
import { startMockEditorCore } from "./mock-editor-core.js";
import * as MOCK from "./mock-editor-core.js";
import { IrDevices, draftFromFile, sendirToPronto } from "../src/bin/irdevices.js";
const mock = await startMockEditorCore(0);
const addr = "127.0.0.1:" + mock.address().port;
const core = new CoreClient(addr, { apiKey: "k" });
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-ui-ir-"));
const port = 21512;
const sent = [];
const ir = new IrDevices({ file: path.join(dataDir, "ir.json"), getCore: () => ({ request: async (m, p, b) => { sent.push(b); return {}; } }), prefix: "self_control.main." });
const irApi = {
  view: () => ({ ...ir.view(), entityPrefix: "self_control.main." }),
  emitters: async () => ({ emitters: [{ id: "uc_gc_driver.main.GC:IR", name: "iTachIP2IR IR emitter", type: "EXTERNAL", ports: [{ id: "1:1", name: "1:1 IR" }, { id: "1:2", name: "1:2 IR" }] }, { id: "UCD3", name: "Dock 3", type: "DOCK", ports: [{ id: "3", name: "Dock" }] }] }),
  parse: (b) => draftFromFile(b.text, b.file),
  save: (b) => ir.view(ir.put(b.device).id),
  remove: (b) => { ir.remove(b.id); return ir.view(); },
  test: async (b) => { sent.push(b); return { sent: true }; },
  set: (b) => { ir.setValue(b.id, b.v, b.to); return ir.view(b.id); },
  send: async (b) => { await ir.send(b.id, b.key); return ir.view(b.id); },
  usage: async () => ({ used: { "POWER ON": ["Watch TV · start sequence", "Watch TV · POWER key"], "INPUT GAME": ["Game time (Smart Control)"] } }),
  publish: async (b) => { const d = ir.dev(b.id); d.added = true; ir.save(true); const ent = "self_control.main." + ir.entityId(d);
    if (!MOCK.S.entities.some((e) => e.entity_id === ent)) MOCK.S.entities.push({ entity_id: ent, entity_type: "media_player", integration_id: "self_control.main", name: { en: d.name }, features: ["on_off"], attributes: { state: "OFF" } });
    return { entity: ent, added: true, device: ir.view(d.id) }; }
};
startWebServer({ irApi, port, pagePath: new URL("../src/bin/web/builder.html", import.meta.url).pathname, editorPath: new URL("../src/bin/web/editor.html", import.meta.url).pathname, dataDir,
  getCore: () => core, makePinClient: (pin) => new CoreClient(addr, { pin }), smart: () => null, controls: () => ({}), settings: {}, loadRulesText: () => ({ text: "{}" }), defaultRulesText: () => "{}",
  saveRules: () => {}, validate: () => [], stateIcons: () => ({}), validateIcons: () => ({ errors: [] }), extras: () => ({}), controlsApi: {}, deviceStates: () => ({}), validateExtras: () => ({ errors: [] }),
  returnSettings: async () => ({}), saveReturn: async () => [], onScreen: () => "uc.main.watch", version: "test", log: () => {}, warn: () => {} });
await new Promise((r) => setTimeout(r, 300));
const code = (n) => `sendir,1:1,1,38000,1,69,343,172,${Array.from({ length: 31 }, (_, i) => (i === n % 31 ? "21,65" : "21,22")).join(",")},21,1673,343,86,21,3732`;
const names = ["POWER ON", "POWER OFF", "POWER TOGGLE", "INPUT GAME", "INPUT HDMI 2", "INPUT TV", "MODE DOLBY ATMOS", "MODE STEREO", "VOLUME UP", "VOLUME DOWN", "DIRECT VOLUME -40DB", "DIRECT VOLUME -20DB", "MUTE ON", "MUTE OFF", "CURSOR UP", "CURSOR DOWN", "CURSOR ENTER", "IPOD USB PLAY", "TUNER PRESET 1", "ECO MODE ON", "ECO MODE OFF", "DIMMER"];
const csv = "key, code1, code, code2, hexcode2\n\n" + names.map((n, i) => `"${n}","${code(i)}","${sendirToPronto(code(i))}",,`).join("\n\n");
const file = path.join(dataDir, "Marantz_SR5011_Filtered.csv"); fs.writeFileSync(file, csv);
const base = `http://127.0.0.1:${port}`;
const login = await fetch(base + "/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin: "1234" }) });
const [cn, cv] = (login.headers.get("set-cookie") || "").split(";")[0].split("=");
const b = await chromium.launch(); const ctx = await b.newContext({ viewport: { width: 1400, height: 1000 } });
await ctx.addCookies([{ name: cn, value: cv, url: base }]);
const pg = await ctx.newPage(); const errs = []; pg.on("pageerror", (e) => errs.push(e.message));
await pg.addInitScript(() => { try { localStorage.setItem("scb_tour_offer", JSON.stringify({ off: true, seen: {} })); } catch {} });
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const SH = process.env.SHOTS || os.tmpdir();
await pg.goto(base + "/editor"); await pg.waitForSelector("button.slider", { timeout: 15000 });
await pg.click("#mode-dev"); await pg.waitForTimeout(500);
await pg.click(".mcard:has-text('IR devices')"); await pg.waitForSelector(".ir");
ok(await pg.isVisible("text=No IR devices yet."), "IR devices section opens, none yet");
await pg.setInputFiles(".ir input[type=file]", file);
await pg.waitForSelector(".ir-tabs", { timeout: 8000 });
ok(/22\s*commands/.test(await pg.textContent(".ir-stats")) && (await pg.inputValue(".ir-f input")) === "Marantz SR5011", "file read: 22 commands, named from the file");
ok((await pg.$$eval(".ir-f select option", (o) => o.map((x) => x.textContent))).includes("iTachIP2IR IR emitter · 1:2 IR"), "emitters listed by port");
await pg.selectOption(".ir-f select >> nth=1", "uc_gc_driver.main.GC:IR|1:2");
await pg.click("text=▶ Test: send Power Toggle");
await pg.waitForSelector("text=Did the device react?");
ok(sent.at(-1).emitter === "uc_gc_driver.main.GC:IR" && sent.at(-1).port === "1:2", "test send to the picked emitter and port");
await pg.screenshot({ path: SH + "/ir1.png" });
await pg.click(".ir-tabs button:has-text('Commands')");
const kept = async () => Number((await pg.textContent(".ir-ed .hint >> nth=0")).match(/(\d+) of/)[1]);
const k0 = await kept();
ok(k0 === 20, `rarely used left out to start (${k0} of 22 kept)`);
await pg.click(".ir-grp:has(summary:has-text('Inputs')) >> text=Select none");
ok((await kept()) === 17, "Select none on Inputs");
await pg.click(".ir-grp:has(summary:has-text('Inputs')) >> text=Select all");
ok((await kept()) === 20, "Select all on Inputs");
await pg.click(".ir-grp:has(summary:has-text('Other')) summary b");
await pg.click("tr:has(input[value='Dimmer']) .ir-chip");
await pg.selectOption("tr:has(input[value='Dimmer']) select", "power:flip");
await pg.click("tr:has(input[value='Dimmer']) >> text=OK");
ok((await pg.textContent("tr:has(input[value='Dimmer']) .ir-chip")) === "Power: flips", "what a command sets can be changed");
await pg.screenshot({ path: SH + "/ir2.png", fullPage: true });
await pg.click("text=Save and add to the remote");
await pg.waitForSelector("text=is on the remote now", { timeout: 15000 });
const d = ir.devices[0];
ok(d && d.added && d.emitter.port === "1:2" && d.cmds.find((c) => c.key === "DIMMER").m?.flip && d.cmds.filter((c) => c.on).length === 20, "saved and on the remote, with its emitter, picks and meanings");
await pg.waitForTimeout(800);
if (!(await pg.isVisible(".ir-tabs"))) { await pg.click(".mcard:has-text('IR devices')"); await pg.click(".ir .btn:has-text('Marantz SR5011')"); }
await pg.click(".ir-tabs button:has-text('Commands')");
await pg.click("text=Check where they're used").catch(() => {});
await pg.waitForSelector(".ir-used", { timeout: 8000 });
ok((await pg.textContent("tr:has(input[value='Power On']) .ir-used")) === "in use · 2" && /Watch TV · POWER key/.test(await pg.getAttribute("tr:has(input[value='Power On']) .ir-used", "title")), "in use: count and where (on hover)");
ok(/1 in use/.test(await pg.textContent(".ir-grp:has(summary:has-text('Inputs')) summary")), "the group says how many are in use");
await pg.click(".ir-grp:has(summary:has-text('Inputs')) >> text=Select none");
ok(await pg.isChecked("tr:has(input[value='Input Game']) input[type=checkbox]") && !(await pg.isChecked("tr:has(input[value='Input TV']) input[type=checkbox]")), "Select none keeps commands in use");
await pg.click("tr:has(input[value='Power On']) button[title='Send it now']");
await pg.waitForSelector("text=/Power is now On/");
ok(ir.devices[0].vals.power === "On", "▶ on a saved device: sent, and the values follow (power on)");
await pg.uncheck("tr:has(input[value='Power On']) input[type=checkbox]");
ok(/stop working/.test(await pg.textContent("tr:has(input[value='Power On'])")), "unticking a command in use warns");
await pg.screenshot({ path: SH + "/ir3.png", fullPage: true });
await pg.click(".ir-tabs button:has-text('Values it keeps')");
await pg.selectOption(".ir-val:has(h4:has-text('Input')) select", "Game");
await pg.waitForSelector("text=nothing was sent");
ok(ir.devices[0].vals.input === "Game", "correct it: sets the guess");
await pg.fill(".ir-val:has(h4:has-text('Volume')) input[type=number]", "-30");
await pg.click(".ir-val:has(h4:has-text('Volume')) >> text=Set");
await pg.waitForSelector("text=Volume set to -30 dB");
ok(ir.devices[0].vals.volume === "-30 dB", "volume corrected by typing it (dB)");
await pg.screenshot({ path: SH + "/ir4.png", fullPage: true });
// a value with a range: add it, give two commands its steps, save, then count
await pg.fill("input[aria-label='New value name']", "Dimmer level"); await pg.fill("input[aria-label='New value lowest']", "0"); await pg.fill("input[aria-label='New value highest']", "3");
await pg.click(".ir-val:has(h4:has-text('A value with a range')) >> text=Add");
ok(!!ir.devices[0] && /Dimmer level added/.test(await pg.textContent(".ir")), "a value with a range added");
await pg.click(".ir-tabs button:has-text('Commands')");
await pg.click("tr:has(input[value='Dimmer']) .ir-chip");
ok((await pg.$$eval("tr:has(input[value='Dimmer']) select option", (o) => o.map((x) => x.textContent))).includes("Dimmer level −1 step"), "its steps offered for a command");
await pg.selectOption("tr:has(input[value='Dimmer']) select", "dimmer_level:-1");
await pg.click("tr:has(input[value='Dimmer']) >> text=OK");
await pg.click("text=Save and update the remote");
await pg.waitForSelector("text=/on the remote now|updated on the remote/", { timeout: 10000 });
ok(ir.devices[0].ranges.dimmer_level?.max === 3 && ir.devices[0].cmds.find((c) => c.key === "DIMMER").m.v === "dimmer_level", "saved: the range and the command's step");
await pg.click(".ir-tabs button:has-text('Commands')");
await pg.click("tr:has(input[value='Dimmer']) button[title='Send it now']");
await pg.waitForSelector("text=/Dimmer level is now 0/");
ok(ir.devices[0].vals.dimmer_level === "0", "lowered from unknown: starts at the bottom (0)");
await pg.screenshot({ path: SH + "/ir6.png", fullPage: true });
await pg.click(".ir-tabs button:has-text('Values it keeps')");
await pg.screenshot({ path: SH + "/ir7.png", fullPage: true });
await pg.click(".ir-tabs button:has-text('On the remote')");
ok(/Input list.*1: Game/.test(await pg.textContent(".ir-map")) && /Volume slider.*2 direct-volume codes/.test(await pg.textContent(".ir-map")), "how it shows up: input list (as saved: only Game kept), volume slider");
await pg.screenshot({ path: SH + "/ir5.png", fullPage: true });
ok(!errs.length, "no page errors " + errs.join("; "));
await b.close(); mock.close();
console.log(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
