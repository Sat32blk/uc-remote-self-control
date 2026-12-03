// Smart Layouts: the default activity becomes another one-page activity when a rule matches, and back.
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { SmartLayouts, validateLayouts, seqEntities, toSequence } from "../src/bin/layouts.js";
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };

// ---- a pretend remote ----
const cmd = (entity_id, cmd_id) => ({ type: "command", command: { entity_id, cmd_id } });
const A = {
  "uc.main.living": { name: { en: "Living room" }, state: "ON", pages: [{ page_id: "p1", grid: { width: 4, height: 6 }, items: [{ type: "text", text: "DEFAULT", location: { x: 0, y: 0 }, size: { width: 4, height: 1 } }] }],
    options: { included_entities: [{ entity_id: "tv" }, { entity_id: "avr" }], button_mapping: [{ button: "VOLUME_UP", short_press: { entity_id: "avr", cmd_id: "media_player.volume_up" } }, { button: "PLAY", short_press: { entity_id: "tv", cmd_id: "media_player.play_pause" } }],
      sequences: { on: [cmd("tv", "media_player.on"), cmd("avr", "media_player.on")], off: [cmd("tv", "media_player.off"), cmd("avr", "media_player.off")] } } },
  "uc.main.zidoo": { name: { en: "Watch Zidoo" }, state: "OFF", pages: [{ page_id: "z1", grid: { width: 6, height: 9 }, items: [{ type: "icon", icon: "custom:z.png", location: { x: 0, y: 0 }, size: { width: 1, height: 1 } }], background: { image: "custom:bg.jpg", scale: "fill" } }],
    options: { included_entities: [{ entity_id: "zidoo" }, { entity_id: "avr" }, { entity_id: "tv" }], button_mapping: [{ button: "DPAD_MIDDLE", short_press: { entity_id: "zidoo", cmd_id: "media_player.cursor_enter" }, long_press: { entity_id: "zidoo", cmd_id: "media_player.menu" } }, { button: "VOLUME_UP", short_press: { entity_id: "avr", cmd_id: "media_player.volume_up" } }],
      sequences: { on: [cmd("tv", "media_player.on"), cmd("zidoo", "media_player.on"), { type: "delay", delay: 50 }, cmd("avr", "media_player.select_source")], off: [cmd("zidoo", "media_player.off"), cmd("tv", "media_player.off")] } } },
  "uc.main.bed": { name: { en: "Bedroom" }, state: "OFF", pages: [{ page_id: "b1", grid: { width: 4, height: 6 }, items: [{ type: "text", text: "BED" }] }], options: { included_entities: [], button_mapping: [], sequences: { on: [], off: [] } } },
  "uc.main.radio": { name: { en: "Radio" }, state: "OFF", pages: [{ page_id: "r1", grid: { width: 4, height: 6 }, items: [{ type: "text", text: "RADIO" }] }], options: { included_entities: [{ entity_id: "avr" }], button_mapping: [], sequences: { on: [], off: [] } } },
  "uc.main.two": { name: { en: "Two pages" }, state: "OFF", pages: [{ page_id: "a" }, { page_id: "b" }], options: { included_entities: [] } }
};
const E = { tv: { state: "ON" }, avr: { state: "ON", source: "Shield" }, zidoo: { state: "OFF" } };
const calls = [];
const core = {
  async get(p) {
    let m;
    if ((m = /^\/entities\/(.+)$/.exec(p))) { const id = decodeURI(m[1]); if (A[id]) return { attributes: { state: A[id].state } }; if (E[id]) return { attributes: { ...E[id] } }; throw Object.assign(new Error("404"), { status: 404 }); }
    if ((m = /^\/activities\/([^/]+)\/ui\/pages$/.exec(p))) return structuredClone(A[decodeURI(m[1])].pages);
    if ((m = /^\/activities\/([^/]+)$/.exec(p))) { const a = A[decodeURI(m[1])]; return structuredClone({ name: a.name, options: a.options }); }
    throw new Error("GET " + p);
  },
  patch(p, b) { return this.request("PATCH", p, b); },
  async request(meth, p, b) {
    calls.push([meth, p, b]);
    let m;
    if (meth === "PATCH" && (m = /^\/activities\/([^/]+)\/ui\/pages\/([^/]+)$/.exec(p))) { const pg = A[decodeURI(m[1])].pages.find((x) => x.page_id === m[2]); Object.assign(pg, b); if (b.background === null) delete pg.background; return pg; }
    if (meth === "PATCH" && (m = /^\/activities\/([^/]+)\/buttons\/([^/]+)$/.exec(p))) { const o = A[decodeURI(m[1])].options; let bm = o.button_mapping.find((x) => x.button === m[2]); if (!bm) o.button_mapping.push((bm = { button: m[2] })); Object.assign(bm, b); return bm; }
    if (meth === "DELETE" && (m = /^\/activities\/([^/]+)\/buttons\/([^/]+)\/([a-z_]+)$/.exec(p))) { const bm = A[decodeURI(m[1])].options.button_mapping.find((x) => x.button === m[2]); if (bm) delete bm[m[3]]; return {}; }
    if (meth === "PATCH" && (m = /^\/activities\/([^/]+)$/.exec(p))) {
      const a = A[decodeURI(m[1])];
      if (b.name) a.name = b.name;
      if (b.options?.entity_ids) a.options.included_entities = b.options.entity_ids.map((entity_id) => ({ entity_id }));
      if (b.options?.sequences) a.options.sequences = b.options.sequences;
      return {};
    }
    if (meth === "PUT" && (m = /^\/entities\/([^/]+)\/command$/.exec(p))) { const id = decodeURI(m[1]); if (/\.on$/.test(b.cmd_id) && E[id]) E[id].state = "ON"; if (/\.off$/.test(b.cmd_id) && E[id]) E[id].state = "OFF"; return {}; }
    throw new Error(meth + " " + p);
  }
};
let screen = "uc.main.living";
const ran = [];
const runSteps = async (label, steps) => { ran.push([label, steps]); return `${label}: done`; };
const test = async (c) => (c === true ? true : c.entity ? (E[c.entity]?.[c.attr || "state"] ?? "") === c.is : false);
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sc-ly-")), "layouts.json");
const opts = { getCore: () => core, test, runSteps, onScreen: () => screen, canBg: () => true };
const ly = new SmartLayouts({ ...opts, file, busy: (a) => (a === "uc.main.busy" ? "busy" : null) });
const one = (cfg) => validateLayouts({ sets: [{ id: "ls_living", name: "Living", ...cfg }] });
const S = () => ly.sets[0];
const stage = () => A["uc.main.living"];
const btn = (b) => stage().options.button_mapping.find((x) => x.button === b) || {};

// ---- validation ----
const ZID = { id: "ly_zidoo", name: "Zidoo", if: { entity: "avr", attr: "source", is: "Zidoo" }, from: "uc.main.zidoo", mode: "devices", turnOff: true, enter: [{ cmd: "media_player.select_source", entity: "avr", params: { source: "Zidoo" } }], leave: [{ delay: 100 }] };
let v = one({ stage: "uc.main.living", back: [{ set_var: "x", to: "1" }], rules: [ZID] });
const R = () => v.cfg.sets[0].rules[0];
ok(!v.errors.length && R().ends === "back" && R().power === "auto" && R().enter.length === 1 && v.cfg.sets[0].back.length === 1 && v.cfg.sets[0].rename === true, "a good setup passes: " + v.errors.join("; "));
const bad = validateLayouts({ sets: [{ id: "ls_a", stage: "", rules: [{ id: "x", name: "", from: "" }, { id: "ly_a", name: "a", if: true, from: "" }] }] });
ok(bad.errors.length >= 4, "a bad setup is refused: " + bad.errors.join("; "));
ok(one({ stage: "uc.main.living", rules: [{ id: "ly_a", name: "a", if: true, from: "uc.main.living" }] }).errors.some((e) => /isn't a Smart Layout's default/.test(e)), "a layout can't borrow the default activity itself");
const two = validateLayouts({ sets: [{ id: "ls_a", name: "A", stage: "uc.main.living", rules: [{ id: "ly_a", name: "a", if: true, from: "uc.main.bed" }] }, { id: "ls_b", name: "B", stage: "uc.main.bed", rules: [] }, { id: "ls_c", name: "C", stage: "uc.main.bed", rules: [] }] });
ok(two.errors.some((e) => /isn't a Smart Layout's default/.test(e)) && two.errors.some((e) => /already uses this default activity/.test(e)), "several Smart Layouts: each its own default activity, and none borrows another's");
const pw = one({ stage: "uc.main.living", rules: [{ ...ZID, power: "custom", powerOff: [{ cmd: "media_player.off", entity: "zidoo" }, { delay: 500 }, { run: "smart_x" }] }] });
ok(pw.errors.some((e) => /power off step 3: only device commands and waits/.test(e)), "a custom power-off takes only device commands and waits");
ok(JSON.stringify(toSequence([{ cmd: "media_player.off", entity: "zidoo" }, { delay: 500 }])) === JSON.stringify([{ type: "command", command: { entity_id: "zidoo", cmd_id: "media_player.off" } }, { type: "delay", delay: 500 }]), "power-off steps become the remote's sequence steps");
ok(validateLayouts({ stage: "uc.main.living", rules: [ZID] }).cfg.sets[0].stage === "uc.main.living", "the dev12 way (one Smart Layout) is still read");
ok(seqEntities(A["uc.main.zidoo"].options.sequences.on).join() === "tv,zidoo,avr", "the devices a start sequence turns on");

// ---- save ----
let r = await ly.replace(one({ stage: "uc.main.two", rules: [] }).cfg);
ok(r.errors.some((e) => /2 pages/.test(e)), "a default activity with several pages is refused");
r = await ly.replace(one({ stage: "uc.main.living", rules: [{ id: "ly_two", name: "Two", if: true, from: "uc.main.two" }] }).cfg);
ok(r.errors.some((e) => /2 pages/.test(e)), "a layout borrowing an activity with several pages is refused");
r = await ly.replace(v.cfg);
await ly.busyP;
ok(!r.errors.length && S().snap?.name === "Living room" && S().snap.items[0].text === "DEFAULT" && S().snap.buttons.length === 2, "saved: the default layout is kept: " + r.errors.join("; "));
ok(stage().options.included_entities.some((x) => x.entity_id === "zidoo") && r.notes.some((n) => /added to the default activity/.test(n)), "the layouts' devices are added to the default activity up front");
ok(S().current === "", "nothing matches yet: the default layout stays");

// ---- only while the default activity is the one on screen ----
E.avr.source = "Zidoo";
screen = "uc.main.radio"; calls.length = 0;
await ly.refresh();
ok(S().current === "" && !calls.length, "another activity on screen: the default activity is left as it is");
screen = "uc.main.living";
// ---- a rule matches ----
calls.length = 0; ran.length = 0;
await ly.refresh();
const pg = stage().pages[0];
ok(S().current === "ly_zidoo" && pg.grid.width === 6 && pg.items[0].icon === "custom:z.png" && pg.background?.image === "custom:bg.jpg", "Zidoo matches: its page (grid, icons, background) is on the default activity");
ok(btn("DPAD_MIDDLE").short_press?.cmd_id === "media_player.cursor_enter" && btn("DPAD_MIDDLE").long_press?.cmd_id === "media_player.menu" && !btn("PLAY").short_press, "its buttons are mapped, keys it doesn't use are cleared");
ok(!calls.some((c) => c[0] === "PATCH" && /buttons\/VOLUME_UP/.test(c[1])), "a key that's the same in both layouts isn't written");
ok(stage().name.en === "Living room · Zidoo", "the name at the top says which layout it is");
ok(stage().options.sequences.off.map((s) => s.command.entity_id).join() === "zidoo,tv,avr" && stage().options.sequences.on.length === 2, "the off sequence turns off what this layout uses (the start sequence is kept)");
const puts = calls.filter((c) => c[0] === "PUT").map((c) => decodeURI(c[1].split("/")[2]) + " " + c[2].cmd_id);
ok(puts.join() === "zidoo media_player.on,avr media_player.select_source", "devices: only Zidoo is turned on (the TV was on with the default layout) and the input switched: " + puts.join());
ok(typeof S().status.ms === "number" && S().status.history[0].to === "Zidoo", "the swap and its time are reported");
ok(ran.length === 1 && /switching to Zidoo/.test(ran[0][0]) && ran[0][1][0].entity === "avr", "the layout's own \"switching to it\" steps run");

// ---- it stays while the rule matches ----
calls.length = 0;
await ly.refresh();
ok(!calls.length, "nothing is written while the same layout is shown");

// ---- the rule stops matching: back ----
E.avr.source = "Shield";
S().lastSwap = 0; calls.length = 0; ran.length = 0;
await ly.refresh();
ok(S().current === "" && stage().pages[0].items[0].text === "DEFAULT" && stage().pages[0].grid.width === 4 && !stage().pages[0].background, "Zidoo stops matching: the default layout is back (and the background removed)");
ok(btn("PLAY").short_press?.cmd_id === "media_player.play_pause" && !btn("DPAD_MIDDLE").short_press && stage().name.en === "Living room", "default buttons and name are back");
ok(calls.some((c) => c[0] === "PUT" && /zidoo/.test(c[1]) && c[2].cmd_id === "media_player.off"), "with \"turn off\", the Zidoo (only the Zidoo layout used it) is turned off");
ok(ran.map((x) => x[0].replace(/^Living: /, "")).join() === "leaving Zidoo,switching to the default layout" && ran[1][1][0].set_var === "x", "the steps of the layout it leaves, then the default layout's own steps, run in that order");

// ---- edits to the default activity made between swaps are kept ----
stage().pages[0].items.push({ type: "text", text: "NEW", location: { x: 0, y: 2 }, size: { width: 1, height: 1 } });
E.avr.source = "Zidoo"; S().lastSwap = 0;
await ly.refresh();
E.avr.source = "Shield"; S().lastSwap = 0;
await ly.refresh();
ok(stage().pages[0].items.some((it) => it.text === "NEW"), "an icon added to the default layout meanwhile is kept");

// ---- turned off while swapped: put back ----
E.avr.source = "Zidoo"; S().lastSwap = 0;
await ly.refresh();
stage().state = "OFF"; ran.length = 0;
ly.activityOff("uc.main.living");
await ly.busyP;
ok(S().current === "" && stage().pages[0].items[0].text === "DEFAULT" && !ran.length, "the default activity turned off: the default layout is put back (no steps run)");
await ly.refresh();
ok(S().current === "", "no swap while the default activity is off");

// ---- a swap cut off halfway is finished after a restart ----
stage().state = "ON"; S().lastSwap = 0;
await ly.refresh();
S().swapping = "ly_zidoo"; S().current = ""; ly.save();
const ly2 = new SmartLayouts({ ...opts, file });
const S2 = () => ly2.sets[0];
ok(S2().swapping === "ly_zidoo", "a swap that didn't finish is remembered");
await ly2.refresh();
ok(S2().swapping === null && S2().current === "ly_zidoo" && stage().pages[0].grid.width === 6, "after a restart it's finished");

// ---- "stay" and "Put the default back" ----
S2().cfg.rules[0].ends = "stay";
E.avr.source = "Shield"; S2().lastSwap = 0;
await ly2.refresh();
ok(S2().current === "ly_zidoo", "a layout set to stay stays when its condition ends");
await ly2.restore("ls_living");
S2().lastSwap = 0; E.avr.source = "Zidoo";
await ly2.refresh();
ok(S2().current === "" && S2().paused, "Put the default back: the default layout, and no swaps until the activity is turned off");

// ---- a borrowed activity that gained a page ----
A["uc.main.zidoo"].pages.push({ page_id: "z2" });
const ly3 = new SmartLayouts({ ...opts, file: file + "3" });
r = await ly3.replace(one({ stage: "uc.main.living", rules: [{ ...ZID }] }).cfg);
ok(r.errors.some((e) => /2 pages/.test(e)), "a layout whose activity now has two pages can't be saved");

// ---- the controls-only mode never touches devices ----
A["uc.main.zidoo"].pages.pop();
r = await ly3.replace(one({ stage: "uc.main.living", rules: [{ ...ZID, mode: "controls", enter: [], leave: [] }] }).cfg);
await ly3.busyP;
calls.length = 0;
ly3.sets[0].lastSwap = 0;
await ly3.refresh();
ok(!r.errors.length && ly3.sets[0].current === "ly_zidoo" && !calls.some((c) => c[0] === "PUT"), "\"Just the screen and buttons\": no device commands " + r.errors.join());
await ly3.restore("ls_living"); // the default layout back (properly), then Zidoo gains a page
A["uc.main.zidoo"].pages.push({ page_id: "z2" });
ly3.sets[0].paused = false; ly3.sets[0].lastSwap = 0; ly3.sets[0].failed = null;
await ly3.refresh();
ok(ly3.sets[0].current === "" && /2 pages/.test(ly3.sets[0].status.error || ""), "a layout whose activity gained a page later isn't used, with a message");
A["uc.main.zidoo"].pages.pop();

// ---- a custom power-off, and a second Smart Layout ----
stage().state = "OFF"; await ly3.refresh(); stage().state = "ON";
r = await ly3.replace(validateLayouts({ sets: [
  { id: "ls_living", name: "Living", stage: "uc.main.living", rules: [{ ...ZID, enter: [], leave: [], power: "custom", powerOff: [{ cmd: "media_player.off", entity: "zidoo" }, { delay: 500 }, { cmd: "media_player.off", entity: "projector" }] }] },
  { id: "ls_bed", name: "Bed", stage: "uc.main.bed", rules: [{ id: "ly_radio", name: "Radio", if: { entity: "avr", attr: "source", is: "Zidoo" }, from: "uc.main.radio" }] }] }).cfg);
await ly3.busyP;
ok(!r.errors.length && A["uc.main.living"].options.included_entities.some((x) => x.entity_id === "projector"), "a device used only in a custom power-off is added to the default activity: " + r.errors.join());
ly3.sets.forEach((x) => (x.lastSwap = 0));
await ly3.refresh();
ok(JSON.stringify(stage().options.sequences.off) === JSON.stringify(toSequence([{ cmd: "media_player.off", entity: "zidoo" }, { delay: 500 }, { cmd: "media_player.off", entity: "projector" }])), "custom power-off: exactly the steps you set");
ok(ly3.sets[1].current === "" && A["uc.main.bed"].pages[0].items[0].text === "BED", "the Bedroom Smart Layout waits: Bedroom isn't on (or on screen)");
A["uc.main.bed"].state = "ON"; screen = "uc.main.bed";
await ly3.refresh();
ok(ly3.sets[1].current === "ly_radio" && A["uc.main.bed"].pages[0].items[0].text === "RADIO" && ly3.sets[0].current === "ly_zidoo", "Bedroom on screen: its own layout changes; Living room's stays as it was");
ok(ly3.view().sets.length === 2 && ly3.view().sets[1].status.onScreen && !ly3.view().sets[0].status.onScreen, "the builder sees both, and which is on screen");

// ---- the dev12 file is read as one Smart Layout ----
const f5 = file + "5";
fs.writeFileSync(f5, JSON.stringify({ stage: "uc.main.living", rename: true, rules: [{ id: "ly_zidoo", name: "Zidoo", if: true, from: "uc.main.zidoo" }], snap: { name: "Living room" }, current: "ly_zidoo", swapping: null }));
const ly5 = new SmartLayouts({ ...opts, file: f5 });
ok(ly5.sets.length === 1 && ly5.sets[0].stage === "uc.main.living" && ly5.sets[0].current === "ly_zidoo" && ly5.sets[0].cfg.rules[0].power === "auto", "a dev12 setup is kept (as one Smart Layout)");

// ---- picking a layout with a button ("Change layout" step) ----
{
  const { vActions } = await import("../src/bin/smart.js");
  const ve = []; vActions([{ layout: "ls_living", to: "next" }, { layout: "ls_living", to: "" }, { layout: "ls_living", to: "ly_zidoo" }, { layout: "ls_living", to: "auto" }], "s", ve, { resolvable: () => true, selfKnown: () => true });
  ok(!ve.length, "the Change layout step is accepted: " + ve.join("; "));
  const vb = []; vActions([{ layout: "x", to: "next" }, { layout: "ls_a", to: "sideways" }], "s", vb, { resolvable: () => true, selfKnown: () => true });
  ok(vb.length === 2, "a bad Change layout step is refused: " + vb.join("; "));
}
A["uc.main.bed"].state = "OFF";
for (const k of Object.keys(A)) if (k !== "uc.main.living") A[k].state = "OFF";
stage().state = "OFF"; await ly3.refresh(); stage().state = "ON"; screen = "uc.main.living";
r = await ly3.replace(validateLayouts({ sets: [{ id: "ls_living", name: "Living", stage: "uc.main.living", rules: [
  { id: "ly_zidoo", name: "Zidoo", if: { entity: "avr", attr: "source", is: "Zidoo" }, from: "uc.main.zidoo", mode: "steps", enter: [{ cmd: "media_player.on", entity: "zidoo" }] },
  { id: "ly_radio", name: "Radio", if: "manual", from: "uc.main.radio" }] }] }).cfg);
await ly3.busyP;
const L = () => ly3.sets[0];
ok(!r.errors.length, "a layout without a condition (button only) can be saved: " + r.errors.join("; "));
E.avr.source = "Shield"; L().lastSwap = 0;
await ly3.refresh();
ok(L().current === "" && L().status.conds.ly_radio === false, "a button-only layout never matches by itself");
ran.length = 0; calls.length = 0; E.zidoo.state = "OFF";
let said = await ly3.pick("ls_living", "next");
await ly3.busyP;
ok(L().current === "ly_zidoo" && /Zidoo/.test(said), "next: from the default layout to the first one");
ok(ran.length === 1 && ran[0][1][0].entity === "zidoo" && !calls.some((c) => c[0] === "PUT"), "\"my own steps\": only the layout's steps run, no automatic device commands");
await ly3.pick("ls_living", "next"); await ly3.busyP;
ok(L().current === "ly_radio", "next again: the button-only layout");
await ly3.pick("ls_living", "next"); await ly3.busyP;
ok(L().current === "", "next again: back round to the default layout");
await ly3.pick("ls_living", "prev"); await ly3.busyP;
ok(L().current === "ly_radio", "previous: the last layout");
L().lastSwap = 0; await ly3.refresh();
ok(L().current === "ly_radio" && ly3.view().sets[0].manual === "ly_radio", "a picked layout holds while the conditions stay the same");
E.avr.source = "Zidoo"; L().lastSwap = 0; await ly3.refresh();
ok(L().current === "ly_zidoo" && !L().manual, "the conditions change (Zidoo matches): they take over again");
await ly3.pick("ls_living", ""); await ly3.busyP;
ok(L().current === "", "the default layout can be picked even while a layout matches");
await ly3.pick("ls_living", "auto"); await ly3.busyP;
ok(L().current === "ly_zidoo", "automatic again: back to what the conditions pick");
screen = "uc.main.radio";
said = await ly3.pick("ls_living", "ly_radio"); await ly3.busyP;
ok(L().current === "ly_zidoo" && /when you open it again/.test(said), "picked while another activity is on screen: shown when you open it again");
screen = "uc.main.living"; L().lastSwap = 0; await ly3.refresh();
ok(L().current === "ly_radio", "…and it is");
stage().state = "OFF"; await ly3.refresh();
ok(!L().manual && L().current === "", "turning the activity off forgets the pick");
let threw = ""; try { await ly3.pick("ls_living", "next"); } catch (e) { threw = e.message; }
ok(/isn't on/.test(threw), "a pick while the default activity is off says so");
threw = ""; try { await ly3.pick("ls_nope", "next"); } catch (e) { threw = e.message; }
ok(/no Smart Layout/.test(threw), "an unknown Smart Layout says so");

// ---- power-on skipped for devices already on; the default layout's own power-off ----
stage().state = "ON"; screen = "uc.main.living";
r = await ly3.replace(validateLayouts({ sets: [{ id: "ls_living", name: "Living", stage: "uc.main.living", back: [{ cmd: "media_player.on", entity: "tv" }, { delay: 50 }, { cmd: "media_player.select_source", entity: "avr", params: { source: "TV" } }],
  power: "custom", powerOff: [{ cmd: "media_player.off", entity: "tv" }, { cmd: "media_player.off", entity: "zidoo" }],
  rules: [{ id: "ly_zidoo", name: "Zidoo", if: "manual", from: "uc.main.zidoo", mode: "steps", turnOff: true, enter: [{ cmd: "media_player.on", entity: "tv" }, { delay: 50 }, { cmd: "media_player.on", entity: "zidoo" }, { cmd: "media_player.select_source", entity: "avr", params: { source: "Zidoo" } }] }] }] }).cfg);
await ly3.busyP;
ok(!r.errors.length && JSON.stringify(stage().options.sequences.off) === JSON.stringify(toSequence([{ cmd: "media_player.off", entity: "tv" }, { cmd: "media_player.off", entity: "zidoo" }])), "your own default power-off is on the activity while it shows its own layout: " + r.errors.join());
E.tv.state = "ON"; E.zidoo.state = "OFF"; ran.length = 0;
await ly3.pick("ls_living", "ly_zidoo"); await ly3.busyP;
const sw = ran.find((x) => /switching to Zidoo/.test(x[0]))?.[1] || [];
ok(sw.length === 2 && sw[0].entity === "zidoo" && sw[1].cmd === "media_player.select_source", "switching: the TV (already on) and the wait after it are skipped; Zidoo on and the input run: " + JSON.stringify(sw));
ran.length = 0; E.zidoo.state = "ON";
await ly3.pick("ls_living", ""); await ly3.busyP;
const bk = ran.find((x) => /switching to the default layout/.test(x[0]))?.[1] || [];
const offd = ran.find((x) => /turning off what Zidoo used/.test(x[0]))?.[1] || [];
ok(bk.length === 1 && bk[0].cmd === "media_player.select_source", "going back: the TV was on with Zidoo, so only the input is switched: " + JSON.stringify(bk));
ok(offd.length === 1 && offd[0].entity === "zidoo" && offd[0].cmd === "media_player.off", "turn off what only Zidoo used: the Zidoo, with its power-off step: " + JSON.stringify(offd));
r = await ly3.replace(validateLayouts({ sets: [{ id: "ls_living", name: "Living", stage: "uc.main.living", rules: [] }] }).cfg);
await ly3.busyP;
ok(JSON.stringify(stage().options.sequences.off) === JSON.stringify(A["uc.main.living"].options.sequences.off) && stage().options.sequences.off.length === 2 && stage().options.sequences.off[1].command.entity_id === "avr", "your own default power-off removed: the activity's own one is back");

// ---- the remote entity: "Change Smart Layout: <name>" ----
r = await ly3.replace(validateLayouts({ sets: [{ id: "ls_living", name: "Living", stage: "uc.main.living", rules: [{ id: "ly_zidoo", name: "Zidoo", if: { entity: "avr", attr: "source", is: "Zidoo" }, from: "uc.main.zidoo" }, { id: "ly_radio", name: "Radio", if: "manual", from: "uc.main.radio" }] }] }).cfg);
await ly3.busyP;
const pub = [];
ly3.publishFn = (id, a) => pub.push([id, a]);
E.avr.source = "Shield"; ly3.sets[0].lastSwap = 0;
await ly3.refresh();
ok(SmartLayouts.entityId("ls_living") === "layout_living" && pub.at(-1)?.[0] === "layout_living" && pub.at(-1)[1].options.join("|") === "Automatic|Living room (default)|Zidoo|Radio" && pub.at(-1)[1].current_option === "Automatic", "the entity offers Automatic, the default layout and each layout: " + JSON.stringify(pub.at(-1)));
await ly3.entityCommand("ls_living", "select_option", { option: "radio" }); await ly3.busyP;
ok(ly3.sets[0].current === "ly_radio" && pub.at(-1)[1].current_option === "Radio", "picking a layout on the remote jumps straight to it");
E.avr.source = "Zidoo"; ly3.sets[0].lastSwap = 0;
await ly3.refresh();
ok(ly3.sets[0].current === "ly_zidoo" && pub.at(-1)[1].current_option === "Automatic", "triggers still work: the receiver switching to Zidoo takes over, and the entity says Automatic");
await ly3.entityCommand("ls_living", "select_next"); await ly3.busyP;
ok(ly3.sets[0].current === "ly_radio", "next on the entity: the layout after the one shown");
threw = ""; try { await ly3.entityCommand("ls_living", "select_option", { option: "Bedroom" }); } catch (e) { threw = e.message; }
ok(/no layout "Bedroom"/.test(threw), "an unknown choice says so");

console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
