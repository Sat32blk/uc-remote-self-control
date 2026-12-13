// Browser check (not part of npm test): Smart Launchers › Smart Layouts: pick the default activity (Watch TV),
// add a layout (Roku: Watch TV - Roku) whose steps start as Roku's start sequence, save it, see it active, and back.
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT || "playwright");
import { startWebServer } from "../src/bin/web.js";
import { CoreClient } from "../src/bin/core.js";
import { SmartEngine } from "../src/bin/smart.js";
import { DeviceStates } from "../src/bin/states.js";
import { validateLayouts } from "../src/bin/layouts.js";
import { startMockEditorCore, TV, ROKU, AVR } from "./mock-editor-core.js";
const mock = await startMockEditorCore(0);
const addr = "127.0.0.1:" + mock.address().port;
const core = new CoreClient(addr, { apiKey: "k" });
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-ly-ui-"));
const smart = new SmartEngine({ core: () => core, self: { keys: [], read: () => "", run: async () => {} }, varsFile: path.join(dataDir, "vars.json"), log: () => {} });
smart.load({ buttons: [] });
// the integration's side, as the builder sees it
const seq = (...x) => x.map((c) => (typeof c === "number" ? { type: "delay", delay: c } : { type: "command", command: { entity_id: c[0], cmd_id: c[1] } }));
const acts = [{ id: "uc.main.living", name: "Watch TV", pages: 1, on: seq([TV, "media_player.on"], [AVR, "media_player.on"], [AVR, "media_player.mute_toggle"]), off: seq([TV, "media_player.off"], [AVR, "media_player.off"]) },
  { id: "uc.main.zidoo", name: "Watch Roku", pages: 1, on: seq([TV, "media_player.on"], 2000, [ROKU, "media_player.on"], [AVR, "media_player.volume_up"]), off: seq([ROKU, "media_player.off"], [TV, "media_player.off"]) },
  { id: "uc.main.big", name: "Big one", pages: 3 }, { id: "uc.main.bed", name: "Bedroom", pages: 1, on: [], off: [] }, { id: "uc.main.radio", name: "Radio", pages: 1, on: [], off: [] }];
let saved = null;
let sets = [];
const lbl = (c, id) => { const base = acts.find((a) => a.id === c.stage)?.name; const r = c.rules.find((x) => x.id === id); return r ? `${base} - ${r.name}` : base; };
const layoutsApi = {
  get: async () => ({ sets, limits: { sets: 8, rules: 12 }, activities: acts }),
  status: () => ({ sets }),
  save: async (body) => {
    const v = validateLayouts(body);
    if (v.errors.length) return { ok: false, errors: v.errors };
    saved = v.cfg;
    // pretend the first one is on screen and its first layout matches straight away
    sets = v.cfg.sets.map((c, i) => {
      const cur = i === 0 ? c.rules[0]?.id || "" : "";
      return { ...c, snap: { name: acts.find((a) => a.id === c.stage)?.name, at: new Date().toISOString(), on: [] }, paused: false, swapping: null, current: cur, manual: null,
        label: lbl(c, cur), labels: Object.fromEntries(["", ...c.rules.map((r) => r.id)].map((id) => [id, lbl(c, id)])),
        status: i === 0 ? { stageOn: true, onScreen: true, conds: { [c.rules[0]?.id]: true }, ms: 1800, at: new Date().toISOString(), history: [{ at: new Date().toISOString(), to: lbl(c, cur), why: "it matches", ms: 1800 }] } : { stageOn: false, onScreen: false, conds: {}, history: [] } };
    });
    return { ok: true, errors: [], notes: ['"Watch TV": 2 devices added to the default activity'], sets };
  },
  restore: async (id) => { const x = sets.find((y) => y.id === id); x.current = ""; x.label = lbl(x, ""); x.paused = true; return { ok: true }; },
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
await pg.click("#ly-new");
await pg.waitForSelector("#ly-stage");
const stageOpts = await pg.$$eval("#ly-stage option", (o) => o.map((x) => x.value));
ok(stageOpts.includes("uc.main.living") && !stageOpts.includes("uc.main.big"), "only one-page activities can be the default one");
await pg.selectOption("#ly-stage", "uc.main.living");
ok(!(await pg.$("#ly-name")) && !(await pg.$("#ly-rename")) && !(await pg.$("#ly-skip")), "no name, rename or other settings for the default activity: it's just the activity");
ok(!(await pg.isVisible(".lysteps:has(summary:has-text('default layout'))")) && !(await pg.isVisible("summary:has-text('Power off')")), "no steps or power-off to edit for the default activity: its own sequences are used");
ok(/own start and power-off sequences are used as they are/i.test(await pg.textContent("#ly-root")), "…and it says so (in How Smart Layouts work)");
ok(!(await pg.$eval(".lysteps:has(summary:has-text('How Smart Layouts work'))", (d) => d.open)), "the explanations are folded away");
await pg.click("#ly-add");
await pg.waitForSelector("#ly0-0-f");
const order = await pg.$eval(".lyrule", (c) => { const f = c.querySelector("#ly0-0-f"), w = c.querySelector(".branch"); return !!(f.compareDocumentPosition(w) & Node.DOCUMENT_POSITION_FOLLOWING); });
ok(order, "the activity it shows comes first, above the conditions");
ok(!(await pg.$("#ly0-0-n")) && /Pick its activity/.test(await pg.textContent("#ly0-0-label")), "no name field: the name comes from the activity");
ok(await pg.$eval("#ly0-0-f", (f) => { const row = f.closest(".fields"); return !!row.querySelector("#ly0-0-m") && !!row.querySelector("#ly0-0-e"); }), "When it becomes active and When it stops matching sit next to the activity");
const fs1 = await pg.$eval("#ly0-0-f", (x) => getComputedStyle(x).fontSize), fs2 = await pg.$eval(".lyrule .branch .line select", (x) => getComputedStyle(x).fontSize);
ok(fs1 === fs2 && fs1 === await pg.$eval("#ly0-0-e", (x) => getComputedStyle(x).fontSize), `the settings' drop-downs are as big as the conditions' (${fs1} / ${fs2})`);
ok(!(await pg.$("#ly-settle")), "no wait setting: it's always half a second");
// the Memory value that picks a layout
ok(!(await pg.isVisible("#ly-var")) && await pg.isVisible("summary:has-text('Advanced: jump to a layout')"), "the Memory value is an advanced setting, folded away");
await pg.click("summary:has-text('Advanced: jump to a layout')");
ok(await pg.$eval("#ly-var", (x) => x.value) === "watch_tv_layout", "the Memory value is named after the activity: watch_tv_layout");
ok(!(await pg.$("#ly-addbtn")) && !(await pg.isVisible(".lystep:has(h2:has-text('Layout buttons'))")), "no Layout buttons section any more");
await pg.selectOption("#ly0-0-f", "uc.main.zidoo");
ok((await pg.textContent("#ly0-0-label")) === "Watch TV - Roku", "picking Watch Roku names it: Watch TV - Roku (\"Watch\" left off)");
const SW = ".lyrule details:has(summary:has-text('Start steps'))", ST = ".lyrule details:has(summary:has-text('Stop steps'))";
ok(/Start steps: what Watch TV - Roku adds to Watch TV/.test(await pg.textContent(SW + " summary")), "start steps: what Watch TV - Roku adds to Watch TV");
ok(await pg.$$eval(SW + " .line", (l) => l.length) === 2, "start steps: only what Watch TV doesn't already do (Roku on, volume up; not the TV or the wait)");
ok(await pg.$$eval(ST + " .line", (l) => l.length) === 2 && /Stop steps: back to Watch TV/.test(await pg.textContent(ST + " summary")), "stop steps: the Roku off, and the receiver back as Watch TV sets it");
ok(!(await pg.isVisible("summary:has-text('Power off')")) && !(await pg.$("#ly0-0-o")), "no power-off or turn-off settings per layout");
await pg.click(SW + " button:has-text('Add step')");
ok(await pg.$$eval(SW + " .line", (l) => l.length) === 3, "a step can be added");
await pg.selectOption("#ly0-0-m", "controls");
ok(!(await pg.isVisible(SW)), "only the screen and buttons: no steps");
await pg.selectOption("#ly0-0-m", "steps");
ok(await pg.$$eval(SW + " .line", (l) => l.length) === 3, "…and back, the steps are still there");
ok(!/Smart Layout\)”/.test(await pg.textContent("#ly-root")) && /Change layout/.test(await pg.textContent("#ly-root")), "no remote entity; picking a layout is a Change layout step");
// a second layout with no condition: only with a Change layout step
await pg.click("#ly-add");
await pg.selectOption("#ly0-1-f", "uc.main.radio");
await pg.locator(".lyrule").nth(1).locator(".branch button:has-text('Remove')").first().click();
ok(/only with a Change layout step/.test(await pg.locator(".lyrule").nth(1).textContent()), "a layout without a condition: only with a Change layout step");
// a second Smart Layout
await pg.click("#ly-new");
const stage2 = await pg.$$eval("#ly-stage option", (o) => o.map((x) => x.value));
ok(!stage2.includes("uc.main.living") && !stage2.includes("uc.main.zidoo") && stage2.includes("uc.main.bed"), "a second Smart Layout can't use the first one's default activity or its layouts' activities");
await pg.selectOption("#ly-stage", "uc.main.bed");
await pg.click("#ly-add");
await pg.selectOption("#ly1-0-f", "uc.main.radio");
ok(await pg.$$eval(".lysets button[role=tab]", (b) => b.map((x) => x.textContent).join("|")) === "Watch TV|Bedroom", "both Smart Layouts are listed by their activity");
await pg.click(".lysets button:has-text('Watch TV')");
ok(/sets\s*watch_tv_layout\s*\(Set memory step\) to\s*Watch TV,\s*Roku\s*or\s*Radio, or\s*auto/.test(await pg.textContent("#ly-varhint")), "it says what to set it to: Watch TV, Roku or Radio, or auto: " + await pg.textContent("#ly-varhint"));
// layouts fold open and shut
await pg.click("#ly-collapse");
ok(await pg.$$eval("details.lyrule", (d) => d.every((x) => !x.open)) && !(await pg.isVisible("#ly0-0-f")), "Collapse all: the layouts fold shut, their names still showing");
await pg.click("#ly-expand");
ok(await pg.$$eval("details.lyrule", (d) => d.every((x) => x.open)), "Expand all: they open again");
await pg.click("details.lyrule >> nth=1 >> summary .lyname");
ok(await pg.$$eval("details.lyrule", (d) => d[0].open && !d[1].open), "one layout folds on its own by clicking its name");
await pg.click("details.lyrule >> nth=1 >> summary .lyname");
await pg.click("details.lyrule >> nth=1 >> summary button:has-text('↑')").catch(() => {});
ok(await pg.$$eval("details.lyrule", (d) => d.length === 2 && d.every((x) => x.open)), "the buttons in a layout's header (↑) don't fold it");
await pg.click("details.lyrule >> nth=0 >> summary button:has-text('↓')");
await pg.screenshot({ path: path.join(SH, "layouts-edit.png"), fullPage: true });
await pg.click("#ly-save");
await pg.waitForSelector("#ly-msg.ok", { timeout: 5000 });
ok(/Saved\. "Watch TV": 2 devices added/.test(await pg.textContent("#ly-msg")), "saved, with the integration's note");
const z = saved?.sets[0]?.rules[0];
ok(saved?.sets.length === 2 && saved.sets[0].name === "Watch TV" && saved.sets[1].rules[0].from === "uc.main.radio", "what's sent: two Smart Layouts, named after their activity");
ok(z?.from === "uc.main.zidoo" && z.mode === "steps" && z.start.length === 3 && z.start[0].entity === ROKU && z.start[1].cmd === "media_player.volume_up" && z.stop.length === 2 && z.stop[0].cmd === "media_player.off" && z.stop[1].cmd === "media_player.mute_toggle", "the layout: start (plus one) and stop steps: " + JSON.stringify([z?.start, z?.stop]));
ok(saved.sets[0].rules[1]?.if === "manual", "the layout without a condition is saved as manual");
ok(!("settle" in saved.sets[0]) || saved.sets[0].settle === 0.5, "the wait is half a second");
ok(saved.sets[0].var === "watch_tv_layout" && saved.sets[1].var === "bedroom_layout" && !("buttons" in saved.sets[0]), "the Memory values are saved (watch_tv_layout, bedroom_layout)");
ok(await pg.$eval("#ly-live", (x) => x.getBoundingClientRect().width) <= 620, "the Now box is narrower");
ok(/Watch TV - Roku\s*is active/.test(await pg.textContent("#ly-live")) && await pg.isVisible("#ly-root [data-now]:has-text('active')"), "Now: Watch TV - Roku is active");
ok(/1\.8 s/.test(await pg.textContent("#ly-live")), "how long the change took");
await pg.screenshot({ path: path.join(SH, "layouts-saved.png"), fullPage: true });
sets[0].status.hold = ["Marantz Receiver"];
await pg.waitForFunction(() => /Holding: Marantz Receiver is unavailable/.test(document.querySelector("#ly-live")?.textContent || ""), null, { timeout: 5000 }).catch(() => {});
ok(/Holding: Marantz Receiver is unavailable/.test(await pg.textContent("#ly-live")), "a drop-out: the Now box says it's holding until the receiver is back");
sets[0].status.hold = null; sets[0].status.wait = { to: "Watch TV", left: 2 };
await pg.waitForFunction(() => /Changing to Watch TV in 2 s/.test(document.querySelector("#ly-live")?.textContent || ""), null, { timeout: 5000 }).catch(() => {});
ok(/Changing to Watch TV in 2 s if it stays that way/.test(await pg.textContent("#ly-live")), "a change waiting to settle is shown");
sets[0].status.wait = null;
await pg.click("#ly-restore");
await pg.waitForFunction(() => /Put back by you/.test(document.querySelector("#ly-live")?.textContent || ""), null, { timeout: 5000 });
ok(/Watch TV\s*is active/.test(await pg.textContent("#ly-live")), "Back to Watch TV: its own layout, paused until it's turned off");
await pg.click(".lysets button:has-text('Bedroom')");
ok(/Bedroom\s*is off/.test(await pg.textContent("#ly-live")), "the Bedroom Smart Layout shows its own state");
// the Change layout step, in a layout's steps
await pg.click(".lysets button:has-text('Watch TV')");
const lineSel = SW + " .line";
await pg.locator(lineSel).last().locator("select").first().selectOption("layout");
await pg.waitForSelector(lineSel + " select[aria-label='Smart Layout']");
const tos = await pg.locator(lineSel).last().locator("select[aria-label='Make active'] option").allTextContents();
ok(tos.includes("next layout") && tos.includes("Watch TV") && tos.includes("Watch TV - Roku") && tos.some((t) => /automatic again/.test(t)), "Change layout step: next, Watch TV, Watch TV - Roku, or automatic again: " + tos.join("|"));
{ const line = pg.locator(lineSel).last();
  await line.locator("select[aria-label='Make active']").selectOption({ label: "Watch TV - Roku" });
  ok(await line.locator("text=then back to automatic when its start steps are done").count() === 1, "Change layout step: a \"then back to automatic\" choice"); }
await pg.locator(lineSel).last().locator("select").first().selectOption("setvar");
await pg.locator(lineSel).last().locator("input[aria-label='Memory name']").fill("watch_tv_layout");
await pg.locator(lineSel).last().locator("input[aria-label='Memory name']").dispatchEvent("change");
await pg.waitForTimeout(200);
const vals = await pg.locator(lineSel).last().locator("datalist option").evaluateAll((o) => o.map((x) => x.value));
ok(vals.includes("Roku") && vals.includes("Watch TV") && vals.includes("auto"), "a Set memory step with watch_tv_layout offers the layouts: " + vals.join("|"));
// the Launchers section is still there
await pg.click("#secbar .sec:has-text('Launchers')");
ok(await pg.isVisible("#launch-add") && !(await pg.isVisible("#ly-stage")), "the Launchers section still works");
// a layout's switch on the remote: a toggle before the conditions, with its options
{
  await pg.click("#secbar .sec:has-text('Smart Layouts')"); await pg.waitForTimeout(300);
  await pg.click(".lysets button:has-text('Watch TV')"); await pg.waitForTimeout(200);
  await pg.evaluate(() => document.querySelectorAll("details.lyrule").forEach((d) => (d.open = true)));
  const card = pg.locator("details.lyrule").first();
  const html = await card.innerHTML();
  ok(html.indexOf("Switch on the remote") > 0 && html.indexOf("Switch on the remote") < html.indexOf("WHEN"), "the switch toggle sits before the conditions");
  ok(await card.locator("input[id$='-sw-auto']").isDisabled(), "its options are off while the switch is off");
  await card.locator(".lytoggle").click();
  ok(await card.locator("input[id$='-sw-auto']").isChecked() && !(await card.locator("input[id$='-sw-start']").isChecked()), "switched on: back to automatic ticked, turn on unticked");
  ok(/Watch TV - Roku/.test(await card.locator(".lyswitch").textContent()), "named after the layout");
  await card.locator("input[id$='-sw-start']").check();
  await card.locator(".lyswitch").screenshot({ path: SH + "/layout-switch.png" });
  await pg.click("#ly-save");
  await pg.waitForTimeout(800);
  // the default screen's switch, in step 1
  await pg.locator(".lystep .lytoggle:has(#ly-home-sw)").click();
  ok(/Watch TV/.test(await pg.textContent(".lystep .lyswitch")) && !(await pg.isDisabled("#ly-home-sw-start")), "step 1: a switch back to Watch TV's own screen");
  await pg.locator(".lystep .lyswitch").first().screenshot({ path: SH + "/home-switch.png" });
  await pg.click("#ly-save");
  await pg.waitForTimeout(800);
  ok(saved?.sets[0]?.switch && saved.sets[0].switch.start === false, "saved: " + JSON.stringify(saved?.sets[0]?.switch));
  const r0 = saved?.sets[0]?.rules[0];
  ok(r0?.switch?.auto === true && r0.switch.start === true, "saved with the layout: " + JSON.stringify(r0?.switch));
}
ok(!errs.length, "no page errors: " + errs.join("; "));
console.log("screenshots in " + SH);
await b.close(); mock.close();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
