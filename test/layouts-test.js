// Smart Layouts: a default activity ("Watch TV") becomes "Watch TV - Roku" (Roku's screen and buttons, its steps)
// when a layout's condition matches or you pick it, and back. The default activity's own sequences stay its own.
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { SmartLayouts, validateLayouts, seqEntities, seqSteps } from "../src/bin/layouts.js";
import { vActions } from "../src/bin/smart.js";
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };

// ---- a pretend remote ----
const cmd = (entity_id, cmd_id, params) => ({ type: "command", command: { entity_id, cmd_id, ...(params ? { params } : {}) } });
const LIVING_OFF = [cmd("tv", "media_player.off"), cmd("avr", "media_player.off")];
const A = {
  "uc.main.living": { name: { en: "Watch TV" }, state: "ON", pages: [{ page_id: "p1", grid: { width: 4, height: 6 }, items: [{ type: "text", text: "DEFAULT", location: { x: 0, y: 0 }, size: { width: 4, height: 1 } }] }],
    options: { included_entities: [{ entity_id: "tv" }, { entity_id: "avr" }], button_mapping: [{ button: "VOLUME_UP", short_press: { entity_id: "avr", cmd_id: "media_player.volume_up" } }, { button: "PLAY", short_press: { entity_id: "tv", cmd_id: "media_player.play_pause" } }],
      sequences: { on: [cmd("tv", "media_player.on"), cmd("avr", "media_player.on"), { type: "delay", delay: 50 }, cmd("avr", "media_player.select_source", { source: "TV" })], off: LIVING_OFF } } },
  "uc.main.roku": { name: { en: "Watch Roku" }, state: "OFF", pages: [{ page_id: "z1", grid: { width: 6, height: 9 }, items: [{ type: "icon", icon: "custom:r.png", location: { x: 0, y: 0 }, size: { width: 1, height: 1 } }], background: { image: "custom:bg.jpg", scale: "fill" } }],
    options: { included_entities: [{ entity_id: "roku" }, { entity_id: "avr" }, { entity_id: "tv" }], button_mapping: [{ button: "DPAD_MIDDLE", short_press: { entity_id: "roku", cmd_id: "media_player.cursor_enter" }, long_press: { entity_id: "roku", cmd_id: "media_player.menu" } }, { button: "VOLUME_UP", short_press: { entity_id: "avr", cmd_id: "media_player.volume_up" } }],
      sequences: { on: [cmd("tv", "media_player.on"), { type: "delay", delay: 50 }, cmd("roku", "media_player.on"), cmd("avr", "media_player.select_source", { source: "Roku" })], off: [cmd("roku", "media_player.off"), cmd("tv", "media_player.off")] } } },
  "uc.main.radio": { name: { en: "Radio" }, state: "OFF", pages: [{ page_id: "r1", grid: { width: 4, height: 6 }, items: [{ type: "text", text: "RADIO" }] }], options: { included_entities: [{ entity_id: "avr" }], button_mapping: [], sequences: { on: [], off: [] } } },
  "uc.main.bed": { name: { en: "Bedroom" }, state: "OFF", pages: [{ page_id: "b1", grid: { width: 4, height: 6 }, items: [{ type: "text", text: "BED" }] }], options: { included_entities: [], button_mapping: [], sequences: { on: [], off: [] } } },
  "uc.main.two": { name: { en: "Two pages" }, state: "OFF", pages: [{ page_id: "a" }, { page_id: "b" }], options: { included_entities: [] } }
};
const E = { tv: { state: "ON" }, avr: { state: "ON", source: "TV" }, roku: { state: "OFF" } };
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
    if (meth === "PUT" && (m = /^\/entities\/([^/]+)\/command$/.exec(p))) {
      const id = decodeURI(m[1]);
      if (A[id] && b.cmd_id === "activity.on") A[id].state = "ON";
      if (/\.on$/.test(b.cmd_id) && E[id]) E[id].state = "ON";
      return {};
    }
    throw new Error(meth + " " + p);
  }
};
let screen = "uc.main.living";
const ran = [];
const runSteps = async (label, steps) => { ran.push([label, steps]); return `${label}: done`; };
const test = async (c) => (c === true ? true : c.entity ? (E[c.entity]?.[c.attr || "state"] ?? "") === c.is : false);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-ly-"));
const pub = [];
const opts = { getCore: () => core, test, runSteps, onScreen: () => screen, canBg: () => true, publish: (id, a) => pub.push([id, a]) };
const ly = new SmartLayouts({ ...opts, file: path.join(dir, "layouts.json"), busy: (a) => (a === "uc.main.busy" ? "busy" : null) });
const S = () => ly.sets[0];
const stage = () => A["uc.main.living"];
const btn = (b) => stage().options.button_mapping.find((x) => x.button === b) || {};
const ROKU_STEPS = seqSteps(A["uc.main.roku"].options.sequences.on);
const ROKU = { id: "ly_roku", name: "Roku", if: { entity: "avr", attr: "source", is: "Roku" }, from: "uc.main.roku", mode: "steps", enter: ROKU_STEPS };
const one = (rules, extra = {}) => validateLayouts({ sets: [{ id: "ls_tv", name: "Watch TV", stage: "uc.main.living", rules, ...extra }] });

// ---- validation ----
let v = one([ROKU]);
ok(!v.errors.length && v.cfg.sets[0].rules[0].ends === "back" && v.cfg.sets[0].rules[0].enter.length === 4, "a good setup passes: " + v.errors.join("; "));
ok(JSON.stringify(ROKU_STEPS[1]) === JSON.stringify({ delay: 50 }) && ROKU_STEPS[3].params.source === "Roku", "an activity's start sequence as steps (commands, waits, parameters)");
const old = one([{ ...ROKU, leave: [{ delay: 1 }], power: "custom", powerOff: [{ run: "x" }], turnOff: true }], { back: [{ delay: 1 }], power: "custom", powerOff: [{ delay: 1 }], skipOn: false, rename: false });
const oc = old.cfg.sets[0];
ok(!old.errors.length && !("back" in oc) && !("power" in oc) && !("powerOff" in oc.rules[0]) && !("leave" in oc.rules[0]) && !("turnOff" in oc.rules[0]), "the earlier builds' extras (default steps, power-offs, turn off) are no longer kept");
ok(one([{ ...ROKU, mode: "controls" }]).cfg.sets[0].rules[0].enter.length === 0, "only the screen and buttons: no steps");
const bad = validateLayouts({ sets: [{ id: "ls_a", stage: "", rules: [{ id: "x", name: "", from: "" }, { id: "ly_a", name: "a", if: true, from: "" }] }] });
ok(bad.errors.length >= 4, "a bad setup is refused: " + bad.errors.join("; "));
ok(one([{ id: "ly_a", name: "a", if: true, from: "uc.main.living" }]).errors.some((e) => /isn't a Smart Layout's default/.test(e)), "a layout can't borrow the default activity itself");
const two = validateLayouts({ sets: [{ id: "ls_a", name: "A", stage: "uc.main.living", rules: [{ id: "ly_a", name: "a", if: true, from: "uc.main.bed" }] }, { id: "ls_b", name: "B", stage: "uc.main.bed", rules: [] }, { id: "ls_c", name: "C", stage: "uc.main.bed", rules: [] }] });
ok(two.errors.some((e) => /isn't a Smart Layout's default/.test(e)) && two.errors.some((e) => /already uses this default activity/.test(e)), "several Smart Layouts: each its own default activity, and none borrows another's");
{ const ve = []; vActions([{ layout: "ls_tv", to: "next" }, { layout: "ls_tv", to: "" }, { layout: "ls_tv", to: "ly_roku" }, { layout: "ls_tv", to: "auto" }], "s", ve, { resolvable: () => true, selfKnown: () => true }); ok(!ve.length, "the Change layout step is accepted: " + ve.join("; ")); }

// ---- save ----
let r = await ly.replace(validateLayouts({ sets: [{ id: "ls_tv", name: "x", stage: "uc.main.two", rules: [] }] }).cfg);
ok(r.errors.some((e) => /2 pages/.test(e)), "a default activity with several pages is refused");
r = await ly.replace(v.cfg);
await ly.busyP;
ok(!r.errors.length && S().snap?.name === "Watch TV" && S().snap.items[0].text === "DEFAULT", "saved: the default layout is kept: " + r.errors.join("; "));
ok(stage().options.included_entities.some((x) => x.entity_id === "roku"), "the layouts' devices are added to the default activity up front");
ok(S().current === "" && S().label("") === "Watch TV" && S().label("ly_roku") === "Watch TV - Roku", "names: Watch TV, and Watch TV - Roku");
const ent = pub.at(-1);
ok(SmartLayouts.entityId("ls_tv") === "layout_tv" && ly.entityName(S()) === "Watch TV (Smart Layout)" && ent?.[1].options.join("|") === "Watch TV|Watch TV - Roku" && ent[1].current_option === "Watch TV" && ent[1].state === "ON", "the entity: named after the activity, a choice per layout, Watch TV active: " + JSON.stringify(ent));

// ---- only while it's on screen ----
E.avr.source = "Roku";
screen = "uc.main.radio"; calls.length = 0;
await ly.refresh();
ok(S().current === "" && !calls.length, "another activity on screen: left as it is");
screen = "uc.main.living";

// ---- a layout becomes active ----
calls.length = 0; ran.length = 0;
await ly.refresh();
const pg = stage().pages[0];
ok(S().current === "ly_roku" && pg.grid.width === 6 && pg.items[0].icon === "custom:r.png" && pg.background?.image === "custom:bg.jpg", "Watch TV - Roku: Roku's page (grid, icons, background)");
ok(btn("DPAD_MIDDLE").short_press?.cmd_id === "media_player.cursor_enter" && btn("DPAD_MIDDLE").long_press?.cmd_id === "media_player.menu" && !btn("PLAY").short_press, "Roku's buttons; keys it doesn't use are cleared");
ok(stage().name.en === "Watch TV - Roku", "the name at the top: Watch TV - Roku");
ok(JSON.stringify(stage().options.sequences) === JSON.stringify(A["uc.main.living"].options.sequences) && stage().options.sequences.off === LIVING_OFF, "the activity's own start and power-off sequences aren't touched");
const sw = ran[0]?.[1] || [];
ok(ran.length === 1 && /^Watch TV - Roku: switching/.test(ran[0][0]) && sw.length === 2 && sw[0].entity === "roku" && sw[1].params.source === "Roku", "its steps run, without powering on the TV (already on) and the wait after it: " + JSON.stringify(sw));
ok(pub.at(-1)[1].current_option === "Watch TV - Roku", "the entity says Watch TV - Roku is active");
calls.length = 0;
await ly.refresh();
ok(!calls.length, "nothing is written while the same layout is active");

// ---- back ----
E.avr.source = "TV"; E.roku.state = "ON";
S().lastSwap = 0; ran.length = 0;
await ly.refresh();
ok(S().current === "" && stage().pages[0].items[0].text === "DEFAULT" && !stage().pages[0].background && stage().name.en === "Watch TV" && btn("PLAY").short_press, "Roku stops matching: Watch TV with its own page, buttons and name");
const bk = ran[0]?.[1] || [];
ok(ran.length === 1 && bk.map((x) => x.cmd || "wait").join() === "media_player.select_source" && bk[0].params.source === "TV", "Watch TV's own start sequence runs again: the TV and receiver were on, so only the input is switched: " + JSON.stringify(bk));

// ---- edits to the default activity made between swaps are kept ----
stage().pages[0].items.push({ type: "text", text: "NEW", location: { x: 0, y: 2 }, size: { width: 1, height: 1 } });
E.avr.source = "Roku"; S().lastSwap = 0; await ly.refresh();
E.avr.source = "TV"; S().lastSwap = 0; await ly.refresh();
ok(stage().pages[0].items.some((it) => it.text === "NEW"), "an icon added to the default layout meanwhile is kept");

// ---- turned off: always back to the default layout, no steps ----
E.avr.source = "Roku"; S().lastSwap = 0; await ly.refresh();
stage().state = "OFF"; ran.length = 0;
ly.activityOff("uc.main.living");
await ly.busyP;
ok(S().current === "" && stage().name.en === "Watch TV" && !ran.length && pub.at(-1)[1].state === "OFF" && pub.at(-1)[1].current_option === "", "turned off: Watch TV's own layout back, no steps run; the entity is off");

// ---- the entity: pick a layout (it starts the activity if it's off) ----
r = await ly.replace(validateLayouts({ sets: [{ id: "ls_tv", name: "Watch TV", stage: "uc.main.living", rules: [ROKU, { id: "ly_radio", name: "Radio", if: "manual", from: "uc.main.radio", mode: "controls" }] }] }).cfg);
await ly.busyP;
ok(!r.errors.length && pub.at(-1)[1].options.join("|") === "Watch TV|Watch TV - Roku|Watch TV - Radio", "the entity's choices follow the layouts: " + JSON.stringify(pub.at(-1)?.[1]?.options));
E.avr.source = "TV"; screen = "uc.main.bed"; calls.length = 0;
let said = await ly.entityCommand("ls_tv", "select_option", { option: "Watch TV - Radio" });
ok(stage().state === "ON" && calls.some((c) => c[0] === "PUT" && /uc\.main\.living/.test(c[1]) && c[2].cmd_id === "activity.on") && /started \(open it to see it\)/.test(said), "picked while it's off: Watch TV is started: " + said);
await ly.busyP;
ok(S().current === "" && S().manual?.target === "ly_radio", "…and the pick waits until you open it");
screen = "uc.main.living"; ly.activityOn("uc.main.living"); await ly.busyP;
ok(S().current === "ly_radio" && stage().pages[0].items[0].text === "RADIO" && stage().name.en === "Watch TV - Radio" && pub.at(-1)[1].current_option === "Watch TV - Radio", "opened: Watch TV - Radio is active");
ran.length = 0;
await ly.entityCommand("ls_tv", "select_option", { option: "watch tv" }); await ly.busyP;
ok(S().current === "" && !ran.length, "pick Watch TV: back to its own layout (Radio ran no steps, so none run back)");
await ly.entityCommand("ls_tv", "select_next"); await ly.busyP;
ok(S().current === "ly_roku", "next: Watch TV - Roku");
S().lastSwap = 0; await ly.refresh();
ok(S().current === "ly_roku", "a pick holds while the conditions stay the same");
await ly.entityCommand("ls_tv", "select_next"); await ly.busyP;
E.avr.source = "Roku"; S().lastSwap = 0; await ly.refresh();
ok(S().current === "ly_roku" && !S().manual, "triggers keep working: the receiver switches to Roku and that takes over the pick");
let threw = ""; try { await ly.entityCommand("ls_tv", "select_option", { option: "Bedroom" }); } catch (e) { threw = e.message; }
ok(/no layout "Bedroom"/.test(threw), "an unknown choice says so");

// ---- a Change layout step ----
ran.length = 0;
said = await ly.pick("ls_tv", "ly_radio"); await ly.busyP;
ok(S().current === "ly_radio" && said === "Watch TV - Radio", "a Change layout step makes a layout active");
await ly.pick("ls_tv", "auto"); await ly.busyP;
ok(S().current === "ly_roku", "automatic again: what the conditions pick");
stage().state = "OFF"; await ly.refresh();
threw = ""; try { await ly.pick("ls_tv", "next"); } catch (e) { threw = e.message; }
ok(/isn't on/.test(threw), "a step while the activity is off says so (the entity starts it instead)");
stage().state = "ON";

// ---- dev15 had put its own power-off on the activity: its own one comes back ----
const f2 = path.join(dir, "old.json");
fs.writeFileSync(f2, JSON.stringify({ sets: [{ id: "ls_tv", name: "Watch TV", stage: "uc.main.living", power: "custom", powerOff: [{ delay: 5 }], back: [{ delay: 1 }],
  rules: [{ id: "ly_roku", name: "Roku", if: "manual", from: "uc.main.roku", mode: "devices", enter: [], power: "custom", powerOff: [{ delay: 9 }], leave: [] }],
  snap: { ...S().snap, off: LIVING_OFF }, current: "", swapping: null }] }));
stage().options.sequences = { on: stage().options.sequences.on, off: [{ type: "delay", delay: 5 }] };
const ly2 = new SmartLayouts({ ...opts, file: f2 });
ok(ly2.sets[0].cfg.rules[0].mode === "devices" && !("powerOff" in ly2.sets[0].cfg.rules[0]), "an older file is read (its extras dropped)");
r = await ly2.replace(validateLayouts({ sets: [{ id: "ls_tv", name: "Watch TV", stage: "uc.main.living", rules: [{ ...ROKU, if: "manual" }] }] }).cfg);
ok(!r.errors.length && JSON.stringify(stage().options.sequences.off) === JSON.stringify(LIVING_OFF), "saved again: the activity's own power-off is back: " + r.errors.join());

// ---- a second Smart Layout ----
r = await ly.replace(validateLayouts({ sets: [{ id: "ls_tv", name: "Watch TV", stage: "uc.main.living", rules: [ROKU] }, { id: "ls_bed", name: "Bedroom", stage: "uc.main.bed", rules: [{ id: "ly_radio", name: "Radio", if: { entity: "avr", attr: "source", is: "Roku" }, from: "uc.main.radio", mode: "controls" }] }] }).cfg);
await ly.busyP;
ly.sets.forEach((x) => (x.lastSwap = 0));
await ly.refresh();
ok(!r.errors.length && ly.sets[1].current === "" && A["uc.main.bed"].pages[0].items[0].text === "BED", "Bedroom waits: it isn't on");
A["uc.main.bed"].state = "ON"; screen = "uc.main.bed";
await ly.refresh();
ok(ly.sets[1].current === "ly_radio" && A["uc.main.bed"].name.en === "Bedroom - Radio" && ly.sets[0].current === "ly_roku", "Bedroom on screen: Bedroom - Radio; Watch TV stays as it was");

// ---- a swap cut off halfway is finished after a restart ----
screen = "uc.main.living";
const f3 = path.join(dir, "layouts.json");
const s0 = ly.sets[0]; s0.swapping = ""; ly.save();
const ly3 = new SmartLayouts({ ...opts, file: f3 });
await ly3.refresh();
ok(ly3.sets[0].swapping === null && ly3.sets[0].current === "ly_roku" && stage().name.en === "Watch TV - Roku", "a swap that didn't finish is finished after a restart (to what the conditions pick)");
ok(seqEntities(A["uc.main.roku"].options.sequences.on).join() === "tv,roku,avr", "the devices a start sequence uses");

console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
