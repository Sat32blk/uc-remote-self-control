// IR devices: Global Caché files read, commands sent through an emitter, the guessed values, "used in".
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { csvRows, sendirToPronto, parseFile, draftFromFile, simpleName, meaning, group, commandMap, features, checkDevice, nameFromFile, IrDevices } from "../src/bin/irdevices.js";

let failed = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) failed++; };

// a made-up receiver file in the iR Database layout (header, quoted codes, blank lines)
const code = (n) => `sendir,1:1,1,38000,1,69,343,172,${Array.from({ length: 31 }, (_, i) => (i === n % 31 ? "21,65" : "21,22")).join(",")},21,1673,343,86,21,3732`;
const rows = [["POWER ON", 1], ["POWER OFF", 2], ["POWER TOGGLE", 3], ["INPUT GAME", 4], ["INPUT HDMI 2", 5], ["INPUT MODE AUTO", 6], ["MODE DOLBY ATMOS", 7], ["MODE STEREO", 8],
  ["VOLUME UP", 9], ["VOLUME DOWN", 10], ["DIRECT VOLUME -40DB", 11], ["DIRECT VOLUME -20DB", 12], ["DIRECT VOLUME 0 DB", 13], ["MUTE TOGGLE", 14], ["CURSOR UP", 15], ["CURSOR ENTER", 16],
  ["IPOD USB PLAY", 17], ["ALL ZONE STEREO POWER TOGGLE", 18], ["AUDYSSEY DYNAMIC EQ OFFSET -10DB", 19], ["EXIT", 15]];
const file = "key, code1, code, code2, hexcode2\n\n" + rows.map(([n, i]) => `"${n}","${code(i)}","${sendirToPronto(code(i))}",,`).join("\n\n") + "\n";

ok(csvRows('a,"b,c","d ""e"""\n\n1,2').length === 2 && csvRows('a,"b,c","d ""e"""')[0][2] === 'd "e"', "CSV: quotes, commas inside, doubled quotes, blank lines");
const pr = sendirToPronto("sendir,1:1,1,38000,1,9,343,172,21,22,21,65,21,1673,343,86,21,3732");
ok(pr.startsWith("0000 006D 0004 0002 0157 00AC") && sendirToPronto("sendir,1:1,1,38000,1,99,1,2").startsWith("0000 006D 0001 0000"), `sendir → Pronto (carrier word, once / repeat pairs): ${pr}`);
ok(sendirToPronto("sendir,1:1,1,38000,1,1,10,20,30,40").startsWith("0000 006D 0002 0000"), "repeat offset 1: all in the first burst, like the iR Database writes it");
ok(nameFromFile("7871af2c-Marantz_SR5011_Filtered.csv") === "Marantz SR5011" && nameFromFile("Samsung_QN90B_Filtered_Codes.csv") === "Samsung QN90B", "a name from the file name");
const p = parseFile(file, "Receiver.csv");
ok(p.cmds.length === rows.length && p.stats.sendir === rows.length && p.cmds[0].code.startsWith("0000 006D"), "file read: every command with its Pronto code");
ok(parseFile(`"ONLY SENDIR","${code(1)}"`).cmds[0].code === sendirToPronto(code(1)), "a file with sendir only: converted");
let threw = ""; try { parseFile("hello,world\nfoo,bar"); } catch (e) { threw = e.message; }
ok(/No IR codes/.test(threw), "a file without codes: says so");

ok(meaning("POWER ON")?.to === "On" && meaning("POWER TOGGLE")?.flip && meaning("INPUT HDMI 2")?.to === "HDMI 2" && meaning("INPUT MODE AUTO") === null, "meanings: power, input (not input mode)");
ok(meaning("MODE DOLBY ATMOS", "receiver")?.to === "Dolby Atmos" && meaning("MODE DOLBY ATMOS", "tv") === null, "sound modes only on a receiver");
ok(meaning("DIRECT VOLUME -40DB")?.to === "-40 dB" && meaning("VOLUME UP")?.step === 1, "volume: exact and steps");
ok(group("IPOD USB PLAY", "receiver") === "Rarely used" && group("CURSOR UP") === "Navigation" && group("DIGIT 5") === "Digits", "groups");
const used = new Set();
const names = ["ALL ZONE STEREO POWER TOGGLE", "AUDYSSEY DYNAMIC EQ OFFSET -10DB", "AUDYSSEY DYNAMIC EQ OFFSET -15DB", "POWER ON", "POWER ON"].map((n) => simpleName(n, used));
ok(names.every((n) => /^[A-Z0-9/_.:+#*°@%()?-]{1,20}$/.test(n)) && new Set(names).size === names.length && names[3] === "POWER_ON", `names on the remote: ≤ 20, allowed signs, unique (${names.join(" ")})`);

const draft = draftFromFile(file, "Marantz_SR5011.csv");
ok(draft.kind === "receiver" && draft.name === "Marantz SR5011", "a receiver, named from the file");
ok(!draft.cmds.find((c) => c.key === "IPOD USB PLAY").on && draft.cmds.find((c) => c.key === "POWER ON").on, "rarely used commands start left out");
ok(draft.cmds.find((c) => c.key === "EXIT").same.includes("CURSOR UP"), "same code as another command: noted");
const map = commandMap(draft);
ok(map.std.on === "POWER ON" && map.std.toggle === "POWER TOGGLE" && map.std.cursor_enter === "CURSOR ENTER" && map.sources.join() === "Game,HDMI 2" && map.modes.length === 2 && map.abs.length === 3, "the remote's commands: standard ones, inputs, sound modes, exact volume");
const f = features(draft);
ok(["on_off", "toggle", "select_source", "select_sound_mode", "volume", "volume_up_down", "mute_toggle", "dpad"].every((x) => f.includes(x)), "features from what the file has");
ok(checkDevice({ ...draft, emitter: { id: "x" } }).length === 0, "a draft passes the check");
ok(checkDevice({ ...draft, cmds: [{ ...draft.cmds[0], sc: "lower case" }] }).some((e) => /1–20/.test(e)) && checkDevice({ ...draft, cmds: [draft.cmds[0], { ...draft.cmds[1], sc: draft.cmds[0].sc }] }).some((e) => /twice/.test(e)), "bad or doubled names on the remote: refused");

// a fake remote: records what's sent, has activities and a macro using the device
const sent = [], ENT = "self_control.main.ir_marantz_sr5011";
const acts = [{ entity_id: "uc.main.a1", name: { en: "Watch TV" } }, { entity_id: "uc.main.a2", name: { en: "Music" } }];
const full = {
  "uc.main.a1": { options: { entity_ids: [ENT], sequences: { on: [{ type: "command", command: { entity_id: ENT, cmd_id: "media_player.on" } }, { type: "command", command: { entity_id: ENT, cmd_id: "media_player.select_source", params: { source: "Game" } } }], off: [] },
    button_mapping: [{ button: "VOLUME_UP", short_press: { entity_id: ENT, cmd_id: "media_player.volume_up" } }] } },
  "uc.main.a2": { options: { entity_ids: ["x"], button_mapping: [{ button: "MUTE", short_press: { command: "MUTE_TOGGLE", entity_id: ENT } }] } }
};
const pages = { "uc.main.a1": [{ name: "main", items: [{ command: { entity_id: ENT, cmd_id: "MODE_STEREO" } }] }], "uc.main.a2": [{ page_id: "p2", name: "", items: [{ type: "text", command: { entity_id: ENT, cmd_id: "media_player.select_source", params: { source: "Game" } } }] }] };
const core = {
  async request(m, p, b) { sent.push({ m, p, b }); return {}; },
  async get(p) { const a = /^\/activities\/([^/]+)(\/ui\/pages)?$/.exec(p); if (a) return a[2] ? pages[a[1]] || [] : full[a[1]]; if (/^\/macros\//.test(p)) return { options: { sequence: [{ command: { entity_id: ENT, cmd_id: "media_player.off" } }] } }; throw Object.assign(new Error("404"), { status: 404 }); },
  async getPaged(p) { return p === "/activities" ? acts : p === "/macros" ? [{ entity_id: "uc.main.m1", name: { en: "All off" } }] : []; }
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ir-")), changes = [], vars = {};
const ir = new IrDevices({ file: path.join(dir, "ir.json"), getCore: () => core, prefix: "self_control.main.", onChange: (id, a) => changes.push([id, a]), setVar: (n, v) => (vars[n] = v) });
const d = ir.put({ ...draft, emitter: { id: "uc_gc_driver.main.GlobalCache_X:IR", port: "1:2" }, opts: { onWait: 0 } });
ok(d.id === "marantz_sr5011" && ir.entityId(d) === "ir_marantz_sr5011" && fs.existsSync(path.join(dir, "ir.json")), "saved with an id from its name");
ok(ir.attrs(d).state === "OFF" && ir.attrs(d).source_list.join() === "Game,HDMI 2", "starts off, with its input list");

ok((await ir.command(d.id, "media_player.select_source", { source: "HDMI 2" })) === 200, "pick an input from the remote");
ok(sent.length === 2 && sent[0].b.code === d.cmds.find((c) => c.key === "POWER ON").code && sent[1].b.code === d.cmds.find((c) => c.key === "INPUT HDMI 2").code, "off: Power on first, then the input");
ok(sent[0].m === "PUT" && sent[0].p === "/ir/emitters/uc_gc_driver.main.GlobalCache_X%3AIR/send" && sent[0].b.format === "PRONTO" && sent[0].b.port_id === "1:2", "sent as Pronto to the picked emitter and port");
ok(d.vals.power === "On" && d.vals.input === "HDMI 2" && ir.attrs(d).state === "ON" && ir.attrs(d).source === "HDMI 2", "values: on, HDMI 2");
ok(vars.marantz_sr5011_input === "HDMI 2" && vars.marantz_sr5011_power === "On" && changes.at(-1)[0] === "ir_marantz_sr5011", "memory values and the remote updated");
sent.length = 0;
await ir.command(d.id, "media_player.select_source", { source: "Game" });
ok(sent.length === 1, "already on: just the input");
await ir.command(d.id, "volume", { volume: 50 });
ok(sent.at(-1).b.code === d.cmds.find((c) => c.key === "DIRECT VOLUME -20DB").code && d.vals.volume === "-20 dB" && ir.attrs(d).volume === 50, "volume 50 % → the nearest direct volume code (−20 dB)");
await ir.command(d.id, "volume_up");
ok(d.vals.volume === "-19 dB", "volume up: one step on the exact value");
await ir.command(d.id, "mute_toggle");
ok(d.vals.mute === "On" && ir.attrs(d).muted === true, "mute toggle flips the guess");
await ir.command(d.id, "MODE_STEREO");
ok(d.vals.sound === "Stereo" && ir.attrs(d).sound_mode === "Stereo", "a simple command by its name on the remote");
await ir.command(d.id, "media_player.off");
ok(d.vals.power === "Off" && sent.at(-1).b.code === d.cmds.find((c) => c.key === "POWER OFF").code, "off: the discrete Power off");
ok((await ir.command(d.id, "media_player.select_source", { source: "Nope" })) === 400 && (await ir.command(d.id, "NOT_THERE")) === 400, "unknown input or command: refused");
ir.setValue(d.id, "power", "On");
ok(d.vals.power === "On" && ir.attrs(d).state === "ON", "correct it: set by hand, nothing sent");
const n = sent.length;
await ir.send(d.id, "POWER OFF", { test: true });
ok(sent.length === n + 1 && d.vals.power === "On", "a test send doesn't change the values");
d.opts.skipSame = true; sent.length = 0;
await ir.command(d.id, "media_player.select_source", { source: "Game" });
ok(sent.length === 0, "skip what's already set (when switched on)");
d.opts.skipSame = false;

const use = await ir.usage(d.id, [{ where: "Smart Control Game time", entity: ENT, cmd_id: "media_player.select_source", params: { source: "Game" } }]);
ok(use["POWER ON"]?.includes("Watch TV · start sequence") && use["INPUT GAME"]?.length === 3 && use["VOLUME UP"]?.[0] === "Watch TV · VOLUME_UP key", `used in: sequences, keys, Smart Controls (${JSON.stringify(use["INPUT GAME"])})`);
ok(use["MODE STEREO"]?.[0] === "Watch TV · page main" && use["POWER OFF"]?.[0] === "Macro All off" && !use["INPUT HDMI 2"], "used in: pages and macros; unused commands have nothing");
ok(use["MUTE TOGGLE"]?.[0] === "Music · MUTE key" && use["INPUT GAME"]?.includes("Music · page p2"), `the remote's own shapes: a key with "command", a page on an activity that doesn't list the device (${JSON.stringify([use["MUTE TOGGLE"], use["INPUT GAME"]])})`);

// a TV with volume up / down only: the count is set by hand, then presses count from it
const tvFile = "key,code\n" + ["POWER ON", "POWER OFF", "VOLUME UP", "VOLUME DOWN", "MUTE TOGGLE"].map((k, i) => `"${k}","${code(i + 20)}"`).join("\n");
const tv = ir.put({ ...draftFromFile(tvFile, "Samsung_QN90B.csv"), emitter: { id: "UCD3", port: "3" }, opts: { volMax: 100 } });
ok(features(tv).includes("volume") && ir.attrs(tv).volume === undefined, "counted volume: a slider, but no value until it's set");
ok((await ir.command(tv.id, "volume", { volume: 30 })) === 400, "slider before the count is known: refused");
ir.setValue(tv.id, "volume", "20");
sent.length = 0;
await ir.command(tv.id, "volume_up");
ok(tv.vals.volume === "21" && ir.attrs(tv).volume === 21, "volume up counts one (21 of 100)");
await ir.command(tv.id, "volume", { volume: 25 });
ok(tv.vals.volume === "25" && sent.length === 5 && sent.every((x) => x.b.code === tv.cmds.find((c) => c.key === "VOLUME UP").code), "slider to 25 %: four more presses up");
ir.setValue(tv.id, "volume", "0"); await ir.command(tv.id, "volume_down");
ok(tv.vals.volume === "0", "never below 0");
ir.setValue(tv.id, "volume", "3");
for (let i = 0; i < 6; i++) await ir.command(tv.id, "volume_down");
await ir.command(tv.id, "volume_up");
ok(tv.vals.volume === "1", "lowered past 0 (count was off), then up: counts from 1 again");
ir.setValue(tv.id, "volume", ""); await ir.command(tv.id, "volume_down");
ok(tv.vals.volume === "0", "unknown, then Volume down: the count starts at 0");
tv.ranges.volume.step = 2; await ir.command(tv.id, "volume_up");
ok(tv.vals.volume === "2", "each press can count more than one (2)");
tv.ranges.volume.step = 1;
ir.remove(tv.id);

// ranges from UP / DOWN pairs: bass, treble, a speaker level (not cursors, channels or presets)
const avr = draftFromFile("key,code\n" + ["BASS UP", "BASS DOWN", "TREBLE UP", "TREBLE DOWN", "LEVEL SUBWOOFER UP", "LEVEL SUBWOOFER DOWN", "CURSOR UP", "CURSOR DOWN", "CHANNEL UP", "CHANNEL DOWN", "TUNER PRESET UP", "TUNER PRESET DOWN", "BRIGHT UP"].map((k, i) => `"${k}","${code(i + 2)}"`).join("\n"), "Marantz_SR5011.csv");
ok(Object.keys(avr.ranges).join() === "bass,treble,level_subwoofer" && avr.ranges.bass.min === -6 && avr.ranges.level_subwoofer.step === 0.5, `ranges found: ${Object.keys(avr.ranges).join(", ")}`);
ok(avr.cmds.find((c) => c.key === "BASS UP").m.step === 1 && avr.cmds.find((c) => c.key === "TREBLE DOWN").m.v === "treble" && !avr.cmds.find((c) => c.key === "CHANNEL UP").m && !avr.cmds.find((c) => c.key === "BRIGHT UP").m, "UP / DOWN commands count their value; cursors, channels and lone commands don't");
const av = ir.put({ ...avr, emitter: { id: "UCD3" }, cmds: avr.cmds.map((c) => ({ ...c, on: true })) });
await ir.command(av.id, "BASS_DOWN");
ok(av.vals.bass === "-6", "bass unknown, lowered: starts at the bottom (−6)");
for (let i = 0; i < 3; i++) await ir.command(av.id, "BASS_DOWN");
await ir.command(av.id, "BASS_UP"); await ir.command(av.id, "BASS_UP");
ok(av.vals.bass === "-4" && vars[`${av.id}_bass`] === "-4", "stops at −6, then counts up again (−4); a memory value too");
await ir.command(av.id, "LEVEL_SUBWOOFER_DOWN"); await ir.command(av.id, "LEVEL_SUBWOOFER_UP");
ok(av.vals.level_subwoofer === "-11.5", "a level in 0.5 steps");
ir.setValue(av.id, "treble", "9");
ok(av.vals.treble === "6", "set by hand: kept inside the range");
ok(checkDevice({ ...avr, ranges: { bass: { name: "Bass", min: 6, max: -6, step: 1 } } }).some((e) => /lowest/.test(e)) && checkDevice({ ...avr, cmds: avr.cmds.map((c) => c.key === "BASS UP" ? { ...c, m: { v: "nope", step: 1 } } : c) }).some((e) => /understood/.test(e)), "bad ranges and unknown values refused");
ir.remove(av.id);

const ir2 = new IrDevices({ file: path.join(dir, "ir.json"), getCore: () => core, prefix: "self_control.main." });
ok(ir2.devices.length === 1 && ir2.devices[0].cmds.length === rows.length && ir2.devices[0].emitter.port === "1:2", "read back after a restart");
ir.remove(d.id);
ok(!ir.devices.length, "removed");
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `${failed} FAILED` : "ALL PASSED");
process.exit(failed ? 1 : 0);
