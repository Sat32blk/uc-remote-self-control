// Smart Layouts: the default activity becomes another one-page activity when a rule matches, and back.
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { SmartLayouts, validateLayouts, seqEntities } from "../src/bin/layouts.js";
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
const vars = { src: "Shield" };
const test = async (c) => (c === true ? true : c.entity ? (E[c.entity]?.[c.attr || "state"] ?? "") === c.is : false);
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sc-ly-")), "layouts.json");
const ly = new SmartLayouts({ getCore: () => core, test, file, canBg: () => true, busy: (a) => (a === "uc.main.busy" ? "busy" : null) });
const stage = () => A["uc.main.living"];
const btn = (b) => stage().options.button_mapping.find((x) => x.button === b) || {};

// ---- validation ----
let v = validateLayouts({ stage: "uc.main.living", rules: [{ id: "ly_zidoo", name: "Zidoo", if: { entity: "avr", attr: "source", is: "Zidoo" }, from: "uc.main.zidoo", mode: "devices", turnOff: true }] });
ok(!v.errors.length && v.cfg.rules[0].ends === "back" && v.cfg.rename === true, "a good setup passes: " + v.errors.join("; "));
const bad = validateLayouts({ stage: "", rules: [{ id: "x", name: "", from: "" }, { id: "ly_a", name: "a", if: true, from: "" }] });
ok(bad.errors.length >= 4, "a bad setup is refused: " + bad.errors.join("; "));
ok(validateLayouts({ stage: "uc.main.living", rules: [{ id: "ly_a", name: "a", if: true, from: "uc.main.living" }] }).errors.some((e) => /another activity/.test(e)), "a layout can't borrow the default activity itself");
ok(seqEntities(A["uc.main.zidoo"].options.sequences.on).join() === "tv,zidoo,avr", "the devices a start sequence turns on");

// ---- save ----
let r = await ly.replace(validateLayouts({ stage: "uc.main.two", rules: [] }).cfg);
ok(r.errors.some((e) => /2 pages/.test(e)), "a default activity with several pages is refused");
r = await ly.replace(validateLayouts({ stage: "uc.main.living", rules: [{ id: "ly_two", name: "Two", if: true, from: "uc.main.two" }] }).cfg);
ok(r.errors.some((e) => /2 pages/.test(e)), "a layout borrowing an activity with several pages is refused");
r = await ly.replace(v.cfg);
await ly.busyP;
ok(!r.errors.length && ly.snap?.name === "Living room" && ly.snap.items[0].text === "DEFAULT" && ly.snap.buttons.length === 2, "saved: the default layout is kept: " + r.errors.join("; "));
ok(stage().options.included_entities.some((x) => x.entity_id === "zidoo") && r.notes.some((n) => /added to the default activity/.test(n)), "the layouts' devices are added to the default activity up front");
ok(ly.current === "", "nothing matches yet: the default layout stays");

// ---- a rule matches ----
E.avr.source = "Zidoo";
calls.length = 0;
await ly.refresh();
const pg = stage().pages[0];
ok(ly.current === "ly_zidoo" && pg.grid.width === 6 && pg.items[0].icon === "custom:z.png" && pg.background?.image === "custom:bg.jpg", "Zidoo matches: its page (grid, icons, background) is on the default activity");
ok(btn("DPAD_MIDDLE").short_press?.cmd_id === "media_player.cursor_enter" && btn("DPAD_MIDDLE").long_press?.cmd_id === "media_player.menu" && !btn("PLAY").short_press, "its buttons are mapped, keys it doesn't use are cleared");
ok(!calls.some((c) => c[0] === "PATCH" && /buttons\/VOLUME_UP/.test(c[1])), "a key that's the same in both layouts isn't written");
ok(stage().name.en === "Living room · Zidoo", "the name at the top says which layout it is");
ok(stage().options.sequences.off.map((s) => s.command.entity_id).join() === "zidoo,tv,avr" && stage().options.sequences.on.length === 2, "the off sequence turns off what this layout uses (the start sequence is kept)");
const puts = calls.filter((c) => c[0] === "PUT").map((c) => decodeURI(c[1].split("/")[2]) + " " + c[2].cmd_id);
ok(puts.join() === "zidoo media_player.on,avr media_player.select_source", "devices: only Zidoo is turned on (the TV was on with the default layout) and the input switched: " + puts.join());
ok(typeof ly.status.ms === "number" && ly.status.history[0].to === "Zidoo", "the swap and its time are reported");

// ---- it stays while the rule matches ----
calls.length = 0;
await ly.refresh();
ok(!calls.length, "nothing is written while the same layout is shown");

// ---- the rule stops matching: back ----
E.avr.source = "Shield";
ly.lastSwap = 0; calls.length = 0;
await ly.refresh();
ok(ly.current === "" && stage().pages[0].items[0].text === "DEFAULT" && stage().pages[0].grid.width === 4 && !stage().pages[0].background, "Zidoo stops matching: the default layout is back (and the background removed)");
ok(btn("PLAY").short_press?.cmd_id === "media_player.play_pause" && !btn("DPAD_MIDDLE").short_press && stage().name.en === "Living room", "default buttons and name are back");
ok(calls.some((c) => c[0] === "PUT" && /zidoo/.test(c[1]) && c[2].cmd_id === "media_player.off"), "with \"turn off\", the Zidoo (only the Zidoo layout used it) is turned off");

// ---- edits to the default activity made between swaps are kept ----
stage().pages[0].items.push({ type: "text", text: "NEW", location: { x: 0, y: 2 }, size: { width: 1, height: 1 } });
E.avr.source = "Zidoo"; ly.lastSwap = 0;
await ly.refresh();
E.avr.source = "Shield"; ly.lastSwap = 0;
await ly.refresh();
ok(stage().pages[0].items.some((it) => it.text === "NEW"), "an icon added to the default layout meanwhile is kept");

// ---- turned off while swapped: put back ----
E.avr.source = "Zidoo"; ly.lastSwap = 0;
await ly.refresh();
stage().state = "OFF";
ly.activityOff("uc.main.living");
await ly.busyP;
ok(ly.current === "" && stage().pages[0].items[0].text === "DEFAULT", "the default activity turned off: the default layout is put back");
await ly.refresh();
ok(ly.current === "", "no swap while the default activity is off");

// ---- a swap cut off halfway is finished after a restart ----
stage().state = "ON"; ly.lastSwap = 0;
await ly.refresh();
ly.swapping = "ly_zidoo"; ly.current = ""; ly.save();
const ly2 = new SmartLayouts({ getCore: () => core, test, file, canBg: () => true });
ok(ly2.swapping === "ly_zidoo", "a swap that didn't finish is remembered");
await ly2.refresh();
ok(ly2.swapping === null && ly2.current === "ly_zidoo" && stage().pages[0].grid.width === 6, "after a restart it's finished");

// ---- "stay" and "Put the default back" ----
ly2.cfg.rules[0].ends = "stay";
E.avr.source = "Shield"; ly2.lastSwap = 0;
await ly2.refresh();
ok(ly2.current === "ly_zidoo", "a layout set to stay stays when its condition ends");
await ly2.restore();
ly2.lastSwap = 0; E.avr.source = "Zidoo";
await ly2.refresh();
ok(ly2.current === "" && ly2.paused, "Put the default back: the default layout, and no swaps until the activity is turned off");

// ---- a borrowed activity that gained a page ----
A["uc.main.zidoo"].pages.push({ page_id: "z2" });
const ly3 = new SmartLayouts({ getCore: () => core, test, file: file + "3", canBg: () => true });
ly3.cfg = { ...v.cfg }; ly3.snap = ly2.snap;
await ly3.refresh();
ok(ly3.current === "" && /2 pages/.test(ly3.status.error || ""), "a layout whose activity now has two pages isn't used, with a message");

// ---- the controls-only mode never touches devices ----
A["uc.main.zidoo"].pages.pop();
ly3.cfg = { ...v.cfg, rules: [{ ...v.cfg.rules[0], mode: "controls", turnOff: false }] }; ly3.failed = null;
calls.length = 0;
await ly3.refresh();
ok(ly3.current === "ly_zidoo" && !calls.some((c) => c[0] === "PUT"), "\"Just the screen and buttons\": no device commands");

console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
