// Smart Layouts: a default activity ("Watch TV") becomes "Watch TV - Roku" (Roku's screen and buttons) when a layout's
// condition matches or a Change layout step picks it, and back. Start / stop steps run only what differs.
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { SmartLayouts, validateLayouts, seqEntities, seqSteps, suggestSteps, dropSteps, layoutVar } from "../src/bin/layouts.js";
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
      sequences: { on: [cmd("tv", "media_player.on"), { type: "delay", delay: 50 }, cmd("roku", "media_player.on"), cmd("avr", "media_player.select_source", { source: "Roku" }), cmd("avr", "media_player.select_sound_mode", { mode: "Movie" })], off: [cmd("roku", "media_player.off"), cmd("tv", "media_player.off")] } } },
  "uc.main.zidoo": { name: { en: "Watch Zidoo" }, state: "OFF", pages: [{ page_id: "zz", grid: { width: 4, height: 6 }, items: [{ type: "text", text: "ZIDOO" }] }],
    options: { included_entities: [{ entity_id: "zidoo" }, { entity_id: "avr" }, { entity_id: "tv" }], button_mapping: [],
      sequences: { on: [cmd("tv", "media_player.on"), cmd("zidoo", "media_player.on"), { type: "delay", delay: 50 }, cmd("avr", "media_player.select_source", { source: "Zidoo" }), cmd("avr", "media_player.select_sound_mode", { mode: "Movie" })], off: [cmd("zidoo", "media_player.off"), cmd("tv", "media_player.off")] } } },
  "uc.main.radio": { name: { en: "Radio" }, state: "OFF", pages: [{ page_id: "r1", grid: { width: 4, height: 6 }, items: [{ type: "text", text: "RADIO" }] }], options: { included_entities: [{ entity_id: "avr" }], button_mapping: [], sequences: { on: [], off: [] } } },
  "uc.main.bed": { name: { en: "Bedroom" }, state: "OFF", pages: [{ page_id: "b1", grid: { width: 4, height: 6 }, items: [{ type: "text", text: "BED" }] }], options: { included_entities: [], button_mapping: [], sequences: { on: [], off: [] } } },
  "uc.main.two": { name: { en: "Two pages" }, state: "OFF", pages: [{ page_id: "a" }, { page_id: "b" }], options: { included_entities: [] } }
};
const E = { tv: { state: "ON" }, avr: { state: "ON", source: "TV" }, roku: { state: "OFF" }, zidoo: { state: "OFF" } };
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
      if (/\.off$/.test(b.cmd_id) && E[id]) E[id].state = "OFF";
      return {};
    }
    throw new Error(meth + " " + p);
  }
};
let screen = "uc.main.living";
const ran = [];
const runSteps = async (label, steps) => { ran.push([label, steps]); for (const x of steps) if (x.cmd && E[x.entity]) { if (/\.on$/.test(x.cmd)) E[x.entity].state = "ON"; if (/\.off$/.test(x.cmd)) E[x.entity].state = "OFF"; } return `${label}: done`; };
const test = async (c) => (c === true ? true : c.entity ? (E[c.entity]?.[c.attr || "state"] ?? "") === c.is : false);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-ly-"));
const opts = { getCore: () => core, test, runSteps, onScreen: () => screen, canBg: () => true };
const ly = new SmartLayouts({ ...opts, file: path.join(dir, "layouts.json"), busy: (a) => (a === "uc.main.busy" ? "busy" : null) });
const S = () => ly.sets[0];
const stage = () => A["uc.main.living"];
const btn = (b) => stage().options.button_mapping.find((x) => x.button === b) || {};
const seqOf = (id) => A[id].options.sequences;
const show = (steps) => steps.map((x) => ("delay" in x ? "wait" : `${x.entity} ${x.cmd.replace("media_player.", "")}${x.params ? " " + Object.values(x.params).join() : ""}`)).join(", ");
const runOf = (re) => ran.filter((x) => re.test(x[0])).map((x) => show(x[1])).join(" | ");

// ---- the suggested start / stop steps: only what differs from Watch TV ----
const sr = suggestSteps(seqOf("uc.main.living").on, seqOf("uc.main.roku").on, seqOf("uc.main.roku").off);
ok(show(sr.start) === "roku on, avr select_source Roku, avr select_sound_mode Movie", "Roku's start steps leave out the TV (Watch TV turns it on) and the wait after it: " + show(sr.start));
ok(show(sr.stop) === "roku off, avr select_source TV", "Roku's stop steps: the Roku off (Watch TV doesn't use it), the receiver back to TV (the TV stays on): " + show(sr.stop));
const sz = suggestSteps(seqOf("uc.main.living").on, seqOf("uc.main.zidoo").on, seqOf("uc.main.zidoo").off);
const ROKU = { id: "ly_roku", name: "Roku", if: { entity: "avr", attr: "source", is: "Roku" }, from: "uc.main.roku", mode: "steps", ...sr };
const ZIDOO = { id: "ly_zidoo", name: "Zidoo", if: { entity: "avr", attr: "source", is: "Zidoo" }, from: "uc.main.zidoo", mode: "steps", ...sz };
ok(show(dropSteps([{ delay: 1 }, { cmd: "a", entity: "x" }, { delay: 2 }, { cmd: "b", entity: "y" }, { delay: 3 }], (x) => x.entity === "x")) === "y b, wait", "a wait right after a left-out step (and at the start) is left out too");
const one = (rules, extra = {}) => VL({ sets: [{ id: "ls_tv", name: "Watch TV", stage: "uc.main.living", rules, ...extra }] });

// ---- validation ----
// (these checks change layouts at once; the settle time and drop-out hold have their own checks below)
function VL(b) { return validateLayouts({ ...b, sets: b.sets.map((x) => ({ settle: 0, ...x })) }); }
let v = one([ROKU, ZIDOO]);
ok(!v.errors.length && v.cfg.sets[0].rules[0].start.length === 3 && v.cfg.sets[0].rules[0].stop.length === 2, "a good setup passes: " + v.errors.join("; "));
ok(one([{ ...ROKU, start: undefined, enter: [{ delay: 1 }] }]).cfg.sets[0].rules[0].start.length === 1, "the earlier builds' switching steps are read as start steps");
ok(one([{ ...ROKU, mode: "controls" }]).cfg.sets[0].rules[0].start.length === 0, "only the screen and buttons: no steps");
const bad = VL({ sets: [{ id: "ls_a", stage: "", rules: [{ id: "x", name: "", from: "" }, { id: "ly_a", name: "a", if: true, from: "" }] }] });
ok(bad.errors.length >= 4, "a bad setup is refused: " + bad.errors.join("; "));
ok(one([{ id: "ly_a", name: "a", if: true, from: "uc.main.living" }]).errors.some((e) => /isn't a Smart Layout's default/.test(e)), "a layout can't borrow the default activity itself");
{ const ve = []; vActions([{ layout: "ls_tv", to: "next" }, { layout: "ls_tv", to: "" }, { layout: "ls_tv", to: "ly_roku" }, { layout: "ls_tv", to: "auto" }], "s", ve, { resolvable: () => true, selfKnown: () => true }); ok(!ve.length, "the Change layout step is accepted: " + ve.join("; ")); }

// ---- save ----
let r = await ly.replace(v.cfg);
await ly.busyP;
ok(!r.errors.length && S().snap?.name === "Watch TV" && S().label("ly_roku") === "Watch TV - Roku", "saved: Watch TV, and Watch TV - Roku: " + r.errors.join("; "));
ok(stage().options.included_entities.some((x) => x.entity_id === "roku") && stage().options.included_entities.some((x) => x.entity_id === "zidoo"), "the layouts' devices are added to Watch TV up front");
ok(!("entityAttrs" in ly) && !("entityCommand" in ly), "no remote entity any more");

// ---- only while it's on screen ----
E.avr.source = "Roku";
screen = "uc.main.radio"; A["uc.main.radio"].state = "ON"; calls.length = 0;
await ly.refresh();
ok(S().current === "" && !calls.length && S().status.screen === "uc.main.radio", "another activity opened after it and still on: left as it is (and says which)");
A["uc.main.radio"].state = "OFF"; E.avr.source = "TV";
await ly.refresh();
ok(S().status.onScreen === true && S().status.screen === null, "that one turned off: the default activity counts as in use again");
E.avr.source = "Roku"; ran.length = 0; calls.length = 0;
screen = "uc.main.living";

// ---- Watch TV → Watch TV - Roku ----
ran.length = 0;
await ly.refresh();
ok(S().current === "ly_roku" && stage().pages[0].grid.width === 6 && btn("DPAD_MIDDLE").short_press?.cmd_id === "media_player.cursor_enter" && !btn("PLAY").short_press && stage().name.en === "Watch TV - Roku", "Watch TV - Roku: Roku's page, buttons and the name");
ok(JSON.stringify(stage().options.sequences) === JSON.stringify(seqOf("uc.main.living")) && stage().options.sequences.off === LIVING_OFF, "Watch TV's own start and power-off sequences aren't touched");
ok(runOf(/./) === "roku on, avr select_source Roku, avr select_sound_mode Movie", "only Roku's start steps run: " + runOf(/./));

// ---- Watch TV - Roku → Watch TV - Zidoo: only what's new, only what Zidoo doesn't use is turned off ----
E.avr.source = "Zidoo"; S().lastSwap = 0; ran.length = 0;
await ly.refresh();
ok(S().current === "ly_zidoo" && stage().name.en === "Watch TV - Zidoo", "Watch TV - Zidoo is active");
ok(runOf(/stopping/) === "roku off", "Roku's stop steps leave out the receiver (Zidoo sets it): only the Roku is turned off: " + runOf(/stopping/));
ok(runOf(/starting/) === "zidoo on, wait, avr select_source Zidoo", "Zidoo's start steps leave out the sound mode (Roku already set it): " + runOf(/starting/));
ok(ran.findIndex((x) => /stopping/.test(x[0])) < ran.findIndex((x) => /starting/.test(x[0])), "stop first, then start");

// ---- Watch TV - Zidoo → Watch TV: Zidoo's stop steps ----
E.avr.source = "TV"; S().lastSwap = 0; ran.length = 0;
await ly.refresh();
ok(S().current === "" && stage().pages[0].items[0].text === "DEFAULT" && stage().name.en === "Watch TV" && btn("PLAY").short_press, "Watch TV with its own page, buttons and name");
ok(runOf(/./) === "zidoo off, avr select_source TV", "Zidoo's stop steps: the Zidoo off, the receiver back to TV: " + runOf(/./));

// ---- a device that's already on isn't powered on again ----
E.roku.state = "ON"; E.avr.source = "Roku"; S().lastSwap = 0; ran.length = 0;
await ly.refresh();
ok(runOf(/./) === "avr select_source Roku, avr select_sound_mode Movie", "the Roku was already on: not powered on again: " + runOf(/./));

// ---- turned off while a layout is active ----
stage().state = "OFF"; ran.length = 0;
ly.activityOff("uc.main.living");
await ly.busyP;
ok(S().current === "" && stage().name.en === "Watch TV" && stage().pages[0].items[0].text === "DEFAULT", "turned off: always back to Watch TV's own layout");
ok(runOf(/./) === "roku off", "…and the layout's power-off stop steps for what Watch TV's power-off doesn't cover (the Roku); nothing else: " + runOf(/./));

// ---- a Change layout step ----
stage().state = "ON"; E.avr.source = "TV"; S().lastSwap = 0;
await ly.refresh();
let said = await ly.pick("ls_tv", "ly_zidoo"); await ly.busyP;
ok(S().current === "ly_zidoo" && said === "Watch TV - Zidoo", "a Change layout step makes a layout active");
await ly.pick("ls_tv", "next"); await ly.busyP;
ok(S().current === "", "next: back round to Watch TV");
S().lastSwap = 0; await ly.refresh();
ok(S().current === "", "a pick holds while the conditions stay the same");
E.avr.source = "Roku"; S().lastSwap = 0; await ly.refresh();
ok(S().current === "ly_roku" && !S().manual, "triggers keep working: the receiver switches to Roku and that takes over the pick");
await ly.pick("ls_tv", ""); await ly.busyP;
await ly.pick("ls_tv", "auto"); await ly.busyP;
ok(S().current === "ly_roku", "automatic again: what the conditions pick");

// ---- a pick "then back to automatic" (a smart switch): the conditions decide again after its start steps ----
let autos = 0; ly.o.onAuto = () => autos++;
said = await ly.pick("ls_tv", "ly_zidoo", { thenAuto: true }); await ly.busyP;
ok(S().current === "ly_zidoo" && S().manual?.auto && S().manual.release > 0 && /then back to automatic/.test(said), "switch to Zidoo, then back to automatic: shown, start steps done, waiting for the conditions");
S().lastSwap = 0; await ly.refresh();
ok(S().current === "ly_zidoo" && S().manual, "the receiver hasn't reported Zidoo yet: stays (no bounce back to Roku)");
E.avr.source = "Zidoo"; S().lastSwap = 0; await ly.refresh();
ok(S().current === "ly_zidoo" && !S().manual && autos === 1, "the receiver says Zidoo: back to automatic (the Memory value says auto)");
E.avr.source = "Roku"; S().lastSwap = 0; await ly.refresh();
ok(S().current === "ly_roku", "automatic: the receiver to Roku changes the layout again");
await ly.pick("ls_tv", "ly_zidoo", { thenAuto: true }); await ly.busyP;
S().manual.release = Date.now() - 1; S().lastSwap = 0; await ly.refresh();
ok(S().current === "ly_roku" && !S().manual && autos === 2, "the conditions never agree: after the grace time, back to automatic (Roku)");
await ly.pick("ls_tv", "ly_roku", { thenAuto: true }); await ly.busyP; S().lastSwap = 0; await ly.refresh(); await ly.refresh();
ok(S().current === "ly_roku" && !S().manual && autos === 3, "switch to the layout already showing (and the conditions agree): nothing to start, automatic at once");
ly.o.onAuto = null;

// ---- a layout's switch on the remote: its own button, named after the layout ----
{
  const vs = validateLayouts({ sets: [{ id: "ls_tv", name: "Watch TV", stage: "uc.main.living", settle: 0, rules: [{ ...ZIDOO, switch: { auto: true, start: true } }, ROKU] }] });
  ok(!vs.errors.length && vs.cfg.sets[0].rules[0].switch?.start === true && !vs.cfg.sets[0].rules[1].switch, "a layout's switch (and its options) is kept when saved");
  const keep = S().cfg.rules.find((r) => r.id === "ly_zidoo");
  keep.switch = { auto: true, start: true };
  const sws = ly.switches();
  ok(sws.length === 1 && sws[0].id === "lysw_zidoo" && sws[0].name === "Watch TV - Zidoo", "one switch: " + JSON.stringify(sws.map((w) => [w.id, w.name])));
  stage().state = "OFF"; calls.length = 0; E.avr.source = "TV";
  said = await ly.pressSwitch("lysw_zidoo");
  ok(calls.some((c) => c[0] === "PUT" && /\/entities\/uc\.main\.living\/command/.test(c[1]) && c[2]?.cmd_id === "activity.on") && S().manual?.target === "ly_zidoo" && S().manual.auto, "pressed while Watch TV is off: Watch TV turned on, Zidoo picked, then automatic: " + said);
  stage().state = "ON"; S().lastSwap = 0; await ly.refresh(); await ly.busyP;
  ok(S().current === "ly_zidoo", "…and Zidoo shows once Watch TV is on");
  S().manual = null; delete keep.switch; S().lastSwap = 0; E.avr.source = "Roku"; await ly.refresh(); await ly.busyP;
  // the default screen's switch (a menu): held whatever the conditions say, until they change; then automatic
  ok(validateLayouts({ sets: [{ id: "ls_tv", name: "Watch TV", stage: "uc.main.living", settle: 0, switch: { start: true }, rules: [ROKU] }] }).cfg.sets[0].switch?.start === true, "the default screen's switch is kept when saved");
  S().cfg.switch = { start: false };
  const home = ly.switches().find((w) => w.rule === "");
  ok(home?.id === "lysw_tv_home" && home.name === "Watch TV" && !home.auto, "a switch named after the default activity: " + JSON.stringify(home));
  let autosH = 0; ly.o.onAuto = () => autosH++;
  ok(S().current === "ly_roku", "start: Roku showing (the receiver's on Roku)");
  await ly.pressSwitch("lysw_tv_home"); await ly.busyP;
  ok(S().current === "" && S().manual?.target === "", "pressed: Watch TV's own screen, though the receiver's still on Roku");
  S().lastSwap = 0; await ly.refresh(); await ly.refresh();
  ok(S().current === "" && autosH === 0, "it stays there (a menu) while the conditions stay the same");
  E.avr.source = "Zidoo"; S().lastSwap = 0; await ly.refresh(); await ly.busyP;
  ok(S().current === "ly_zidoo" && !S().manual && autosH === 1, "you leave it (the receiver to Zidoo): automatic again, the Memory value says auto");
  ly.o.onAuto = null; delete S().cfg.switch;
}

// ---- a Smart Control that starts the activity and then picks a layout ----
stage().state = "OFF"; E.avr.source = "TV"; await ly.refresh();
ok(S().current === "", "off: Watch TV");
said = await ly.pick("ls_tv", "ly_zidoo");
ok(/when Watch TV is on/.test(said) && S().waitOn > 0, "picked while it's off: the pick waits for the activity: " + said);
await ly.refresh();
ok(S().manual?.target === "ly_zidoo", "…and isn't forgotten while the activity is starting");
stage().state = "ON"; S().lastSwap = 0;
await ly.refresh();
ok(S().current === "ly_zidoo" && S().waitOn === 0, "the activity is on: Watch TV - Zidoo");

// ---- dev15 had put its own power-off on the activity: its own one comes back ----
const f2 = path.join(dir, "old.json");
fs.writeFileSync(f2, JSON.stringify({ sets: [{ id: "ls_tv", name: "Watch TV", stage: "uc.main.living", settle: 0, power: "custom", powerOff: [{ delay: 5 }],
  rules: [{ id: "ly_roku", name: "Roku", if: "manual", from: "uc.main.roku", mode: "steps", enter: [{ delay: 1 }] }], snap: { ...S().snap, off: LIVING_OFF }, current: "", swapping: null }] }));
stage().options.sequences = { on: stage().options.sequences.on, off: [{ type: "delay", delay: 5 }] };
const ly2 = new SmartLayouts({ ...opts, file: f2 });
ok(ly2.sets[0].cfg.rules[0].start.length === 1 && ly2.sets[0].cfg.rules[0].stop.length === 0, "an older file is read (switching steps as start steps)");
r = await ly2.replace(VL({ sets: [{ id: "ls_tv", name: "Watch TV", stage: "uc.main.living", rules: [{ ...ROKU, if: "manual" }] }] }).cfg);
ok(!r.errors.length && JSON.stringify(stage().options.sequences.off) === JSON.stringify(LIVING_OFF), "saved again: the activity's own power-off is back: " + r.errors.join());

// ---- a second Smart Layout ----
r = await ly.replace(VL({ sets: [{ id: "ls_tv", name: "Watch TV", stage: "uc.main.living", rules: [ROKU] }, { id: "ls_bed", name: "Bedroom", stage: "uc.main.bed", rules: [{ id: "ly_radio", name: "Radio", if: { entity: "avr", attr: "source", is: "Roku" }, from: "uc.main.radio", mode: "controls" }] }] }).cfg);
await ly.busyP;
ly.sets.forEach((x) => (x.lastSwap = 0));
E.avr.source = "Roku";
await ly.refresh();
ok(!r.errors.length && ly.sets[1].current === "" && A["uc.main.bed"].pages[0].items[0].text === "BED", "Bedroom waits: it isn't on");
A["uc.main.bed"].state = "ON"; screen = "uc.main.bed";
await ly.refresh();
ok(ly.sets[1].current === "ly_radio" && A["uc.main.bed"].name.en === "Bedroom - Radio", "Bedroom on screen: Bedroom - Radio");

// ---- a swap cut off halfway is finished after a restart ----
screen = "uc.main.living";
const s0 = ly.sets[0]; s0.swapping = ""; ly.save();
const ly3 = new SmartLayouts({ ...opts, file: path.join(dir, "layouts.json") });
await ly3.refresh();
ok(ly3.sets[0].swapping === null && ly3.sets[0].current === "ly_roku" && stage().name.en === "Watch TV - Roku", "a swap that didn't finish is finished after a restart (to what the conditions pick)");
ok(seqEntities(seqOf("uc.main.roku").on).join() === "tv,roku,avr", "the devices a start sequence uses");

// ---- network drop-outs: hold while a condition's device is unavailable; a change must settle first ----
{
  await ly3.sets[0].swap("", { devices: false }); // Watch TV back to its own layout first
  let t = 1_000_000;
  const now = () => t;
  E.avr.state = "ON"; E.avr.source = "TV"; stage().state = "ON"; screen = "uc.main.living";
  const lyN = new SmartLayouts({ ...opts, now, file: path.join(dir, "net.json") });
  const N = () => lyN.sets[0];
  ok(validateLayouts({ sets: [{ id: "ls_tv", name: "Watch TV", stage: "uc.main.living", rules: [ROKU] }] }).cfg.sets[0].settle === 0.5, "a change waits half a second by default");
  const vv = validateLayouts({ sets: [{ id: "ls_tv", name: "Watch TV", stage: "uc.main.living", settle: 3, rules: [ROKU, ZIDOO] }] });
  ok(!vv.errors.length && vv.cfg.sets[0].settle === 3, "…or what you set (3 s here)");
  ok(validateLayouts({ sets: [{ id: "ls_tv", name: "Watch TV", stage: "uc.main.living", settle: 99, rules: [] }] }).errors.some((e) => /0 to 60 seconds/.test(e)), "the wait is 0 to 60 seconds");
  await lyN.replace(vv.cfg); await lyN.busyP;
  N().lastSwap = 0; await lyN.refresh();
  ok(N().current === "", "start: Watch TV");
  E.avr.source = "Roku"; ran.length = 0;
  await lyN.refresh();
  ok(N().current === "" && N().status.wait?.to === "Watch TV - Roku" && N().status.wait.left === 3, "the receiver says Roku: Watch TV - Roku in 3 s if it stays that way");
  t += 1500; await lyN.refresh();
  ok(N().current === "", "1.5 s later: still waiting");
  E.avr.source = "TV"; t += 500; await lyN.refresh();
  ok(N().current === "" && !N().status.wait && !ran.length, "it blinked back to TV before 3 s: nothing changes, no steps run");
  E.avr.source = "Roku"; await lyN.refresh(); t += 3100; await lyN.refresh();
  ok(N().current === "ly_roku", "Roku for 3 s: Watch TV - Roku");
  // the receiver drops off the network
  E.avr.state = "UNAVAILABLE"; E.avr.source = undefined; ran.length = 0; t += 5000;
  await lyN.refresh(); t += 10000; await lyN.refresh();
  ok(N().current === "ly_roku" && !ran.length && N().status.hold?.length === 1, "the receiver is unavailable: Watch TV - Roku stays, no stop steps run");
  ok(lyN.view().sets[0].status.hold[0] === "avr", "…and the builder is told which device it's waiting for");
  E.avr.state = "ON"; E.avr.source = "Roku"; t += 1000;
  await lyN.refresh();
  ok(N().current === "ly_roku" && !N().status.hold && !ran.length, "it's back, still on Roku: nothing changes");
  // a pick is at once
  said = await lyN.pick("ls_tv", "ly_zidoo"); await lyN.busyP;
  ok(N().current === "ly_zidoo", "a Change layout step doesn't wait");
  // 0 = at once
  await lyN.replace(validateLayouts({ sets: [{ id: "ls_tv", name: "Watch TV", stage: "uc.main.living", settle: 0, rules: [ROKU, ZIDOO] }] }).cfg); await lyN.busyP;
  N().lastSwap = 0; E.avr.source = "TV"; await lyN.refresh();
  ok(N().current === "", "wait 0: changes at once");
  clearTimeout(N().retry);
}

// ---- a Memory value picks a layout ----
{
  E.avr.state = "ON"; E.avr.source = "TV"; stage().state = "ON"; screen = "uc.main.living";
  const { SmartEngine } = await import("../src/bin/smart.js");
  const lyV = new SmartLayouts({ ...opts, file: path.join(dir, "var.json") });
  const V = () => lyV.sets[0];
  ok(layoutVar("Watch TV") === "watch_tv_layout" && layoutVar("Bedroom (2)") === "bedroom_2_layout", "the Memory value's name comes from the activity: watch_tv_layout");
  const dupe = validateLayouts({ sets: [{ id: "ls_a", name: "A", stage: "uc.main.living", var: "x_layout", rules: [] }, { id: "ls_b", name: "B", stage: "uc.main.bed", var: "x_layout", rules: [] }, { id: "ls_c", name: "C", stage: "uc.main.radio", var: "bad name", rules: [] }] });
  ok(dupe.errors.some((e) => /already follows the Memory value x_layout/.test(e)) && dupe.errors.some((e) => /letters, digits/.test(e)), "each Smart Layout its own Memory value, with a plain name: " + dupe.errors.join("; "));
  const vv = validateLayouts({ sets: [{ id: "ls_tv", name: "Watch TV", stage: "uc.main.living", settle: 0, var: "watch_tv_layout", rules: [ROKU, ZIDOO, { id: "ly_radio", name: "Radio", if: "manual", from: "uc.main.radio", mode: "controls" }] }] });
  ok(!vv.errors.length && vv.cfg.sets[0].var === "watch_tv_layout" && !("buttons" in vv.cfg.sets[0]), "saved with its Memory value (no layout buttons any more): " + vv.errors.join());
  await lyV.replace(vv.cfg); await lyV.busyP;
  ok(V().current === "", "start: Watch TV");
  // a Smart Control's "Set memory value" step, through the smart engine
  const eng = new SmartEngine({ core: () => core, self: { keys: [], read: () => "", run: async () => {} }, varsFile: path.join(dir, "vars.json"), onVarSet: (n, x) => lyV.varSet(n, x) });
  eng.load({ buttons: [{ id: "smart_radio", name: "Radio", do: [{ set_var: "watch_tv_layout", to: "Radio" }] }, { id: "smart_z", name: "Z", do: [{ set_var: "watch_tv_layout", to: "Watch TV - Zidoo" }] },
    { id: "smart_home", name: "Home", do: [{ set_var: "watch_tv_layout", to: "Watch TV" }] }, { id: "smart_auto", name: "Auto", do: [{ set_var: "watch_tv_layout", to: "auto" }] },
    { id: "smart_bad", name: "Bad", do: [{ set_var: "watch_tv_layout", to: "Netflix" }] }, { id: "smart_other", name: "Other", do: [{ set_var: "night", to: "on" }] }] });
  let res = await eng.run("smart_radio"); await lyV.busyP;
  ok(V().current === "ly_radio" && stage().name.en === "Watch TV - Radio" && /Watch TV - Radio/.test(res), "set watch_tv_layout to Radio: Watch TV - Radio is active (a layout without a condition): " + res);
  V().lastSwap = 0; await lyV.refresh();
  ok(V().current === "ly_radio", "it stays there while the conditions stay the same");
  E.avr.source = "Roku"; V().lastSwap = 0; await lyV.refresh();
  ok(V().current === "ly_roku" && !V().manual, "a condition changes (the receiver to Roku): that takes over");
  await eng.run("smart_z"); await lyV.busyP;
  ok(V().current === "ly_zidoo", "set it to \"Watch TV - Zidoo\" (the full name works too): Watch TV - Zidoo, while Roku still matches");
  await eng.run("smart_home"); await lyV.busyP;
  ok(V().current === "", "set it to Watch TV: its own layout");
  await eng.run("smart_auto"); await lyV.busyP;
  ok(V().current === "ly_roku", "set it to auto: the conditions decide again (Roku)");
  // the Smart Layout's option: a Memory value jump goes back to automatic after the start steps
  V().cfg.varAuto = true;
  await eng.run("smart_z"); await lyV.busyP;
  ok(V().current === "ly_zidoo" && V().manual?.auto && V().manual.release > 0, "with \"back to automatic\" on: set it to Zidoo, shown, then waiting for the conditions");
  V().manual.release = Date.now() - 1; V().lastSwap = 0; await lyV.refresh();
  ok(V().current === "ly_roku" && !V().manual, "…back to automatic after the start steps");
  V().cfg.varAuto = false;
  ok(validateLayouts({ sets: [{ id: "ls_a", name: "A", stage: "uc.main.living", var: "a_layout", varAuto: true, rules: [] }] }).cfg.sets[0].varAuto === true, "the option is kept when saved");
  res = await eng.run("smart_bad");
  ok(/has no layout "Netflix"/.test(res) && V().current === "ly_roku", "a value that isn't a layout says so and changes nothing: " + res);
  const before = V().current; await eng.run("smart_other"); await lyV.busyP;
  ok(V().current === before && eng.vars.night === "on", "other Memory values don't touch the layouts");
  ok(eng.vars.watch_tv_layout === "Netflix", "the value itself is kept as set (conditions can read it too)");
  stage().state = "OFF"; await lyV.refresh();
  res = await eng.run("smart_radio"); await lyV.busyP;
  ok(/when Watch TV is on/.test(res) && V().manual?.target === "ly_radio", "set while Watch TV is off: picked when it's on: " + res);
  stage().state = "ON"; E.avr.source = "TV"; V().lastSwap = 0;
}
// ---- dev21's layout buttons come off ----
{
  const P = "self_control.main.";
  stage().options.button_mapping.push({ button: "RED", long_press: { entity_id: P + "lyb_tv_next", cmd_id: "button.push" } });
  stage().pages[0].items.push({ type: "text", text: "Layout ▶", command: { entity_id: P + "lyb_tv_next", cmd_id: "button.push" } });
  const lyO = new SmartLayouts({ ...opts, file: path.join(dir, "old21.json") });
  await lyO.replace(validateLayouts({ sets: [{ id: "ls_tv", name: "Watch TV", stage: "uc.main.living", settle: 0, rules: [ROKU] }] }).cfg); await lyO.busyP;
  ok(!btn("RED").long_press && !stage().pages[0].items.some((it) => it.command?.entity_id?.includes("lyb_")), "saved again: dev21's layout buttons come off the activity");
}

console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
