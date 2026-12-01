// Remote pages (web views on firmware 2.14+): Now playing, Camera, Keyboard, Alerts and the "Show on the remote" step.
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { RemotePages, checkShowStep, adbText, REMOTE_PAGES, SHOW_TARGETS } from "../src/bin/remotepages.js";
import { vActions } from "../src/bin/smart.js";
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };

const calls = [];
const ENT = [
  { entity_id: "plex.main.shield", entity_type: "media_player", name: { en: "SHIELD (Plex)" }, features: ["play_pause", "next", "previous", "seek", "volume", "media_title"], attributes: { state: "PLAYING", media_title: "Dune", media_artist: "Hans Zimmer", media_image_url: "http://plex.lan/art.jpg", media_position: 60, media_duration: 9000, volume: 30 } },
  { entity_id: "jelly.main.tv", entity_type: "media_player", name: { en: "Jellyfin TV" }, features: ["play_pause"], attributes: { state: "PAUSED", media_title: "Other" } },
  { entity_id: "tv.main.samsung", entity_type: "media_player", name: { en: "Samsung" }, features: ["on_off", "volume_up_down"], attributes: { state: "ON" } }
];
let fail404 = false;
const core = {
  get: async (p) => {
    calls.push(["GET", p]);
    if (p.startsWith("/entities?")) return /page=1\b/.test(p) ? ENT : [];
    if (p.startsWith("/activities/")) return { name: { en: "Watch Shield" }, options: { included_entities: [{ entity_id: "plex.main.shield" }, { entity_id: "tv.main.samsung" }], button_mapping: [{ button: "VOLUME_UP", short_press: { entity_id: "ir.main.marantz", command: "VOLUME_UP" } }, { button: "VOLUME_DOWN", short_press: { entity_id: "ir.main.marantz", command: "VOLUME_DOWN" } }] } };
    return {};
  },
  request: async (m, p, b) => { calls.push([m, p, b]); if (fail404 && /webview/.test(p)) throw new Error(`PUT ${p}: HTTP 404`); return {}; }
};
const shell = [];
const android = { devices: [{ id: "tv1", name: "Shield", host: "x" }], dev: (id) => android.devices.find((d) => d.id === id), shell: async (d, cmd) => { shell.push([d.id, cmd]); return ""; }, view: () => ({ devices: android.devices.map((d) => ({ ...d, status: { state: "connected" } })) }) };
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-rp-"));
const ha = [];
const fetcher = async (url, o) => { ha.push([url, o.headers.Authorization]); if (/\/api\/states$/.test(url)) return { status: 200, type: "application/json", body: Buffer.from(JSON.stringify([{ entity_id: "camera.front_door", state: "idle", attributes: { friendly_name: "Front door" } }, { entity_id: "light.x", state: "on", attributes: {} }])) }; if (/camera_proxy\/camera\.front_door$/.test(url)) return { status: 200, type: "image/jpeg", body: Buffer.from([0xff, 0xd8, 1]) }; return { status: 404, type: "", body: Buffer.from("") }; };
let t = 1000;
const rp = new RemotePages({ getCore: () => core, onScreen: () => "uc.main.watch", android, dataDir, entityPrefix: "self_control.main.", now: () => (t += 2000), fetcher });

// ---- the web views ----
ok(REMOTE_PAGES.length === 5 && REMOTE_PAGES.every((p) => /^webview_[a-z]+$/.test(p.id) && p.path.startsWith("/remote/")), "five web views: panel, now playing, camera, keyboard, alerts");
ok(REMOTE_PAGES.find((p) => p.id === "webview_now").buttons.VOLUME_UP.action === "pass", "Now playing keeps the activity's volume keys");

// ---- now playing ----
const v = await rp.nowView();
ok(v.player?.id === "plex.main.shield" && v.player.title === "Dune" && v.player.duration === 9000 && v.player.volume === 30 && v.activity === "Watch Shield", "Now playing: what's playing in the activity on screen");
ok(v.others.some((o) => o.id === "jelly.main.tv") && !v.others.some((o) => o.id === "tv.main.samsung") && v.volumeKeys, "other players with something on are offered; the activity's volume keys are known");
await rp.nowCommand({ cmd: "volume_up" });
let last = calls.filter((c) => c[0] === "PUT").at(-1);
ok(last[1] === "/entities/ir.main.marantz/command" && last[2].cmd_id === "VOLUME_UP", "volume + goes to the activity's own volume key (the IR receiver)");
await rp.nowCommand({ cmd: "play_pause" });
last = calls.filter((c) => c[0] === "PUT").at(-1);
ok(last[1] === "/entities/plex.main.shield/command" && last[2].cmd_id === "media_player.play_pause", "play / pause goes to the player");
await rp.nowCommand({ cmd: "seek", value: 120.4 });
last = calls.filter((c) => c[0] === "PUT").at(-1);
ok(last[2].cmd_id === "media_player.seek" && last[2].params.media_position === 120, "seek sends the position");
const v2 = await rp.nowView("jelly.main.tv");
ok(v2.player.id === "jelly.main.tv", "another player can be picked");

// ---- keyboard ----
ok(adbText("dune 2") === "dune%s2" && adbText("a'b;c") === "a\\'b\\;c" && adbText("") === "", "typed text is escaped for the TV's shell (spaces as %s)");
let threw = false; try { adbText("café"); } catch { threw = true; }
ok(threw, "letters the TV can't type are refused with a message");
await rp.type({ device: "tv1", text: "dune" });
await rp.type({ device: "tv1", key: "enter" });
ok(shell[0][1] === "input text dune" && shell[1][1] === "input keyevent 66", "the keyboard types on the Shield and presses Enter");
ok(rp.keyDevices()[0].name === "Shield", "the TVs it can type on");

// ---- Home Assistant / camera ----
threw = false; try { await rp.cameras(); } catch (e) { threw = /set Home Assistant/.test(e.message); }
ok(threw, "without Home Assistant set up, the camera page says what to do");
threw = false; try { rp.haSave({ url: "homeassistant", token: "x" }); } catch { threw = true; }
ok(threw, "a wrong address is refused");
const view = rp.haSave({ url: "http://ha.local:8123/", token: "a".repeat(40) + ".b" });
ok(view.url === "http://ha.local:8123" && view.token === true && !JSON.stringify(view).includes("aaaa"), "Home Assistant saved: the token is kept but never sent back");
ok((fs.statSync(path.join(dataDir, "homeassistant.json")).mode & 0o077) === 0, "the token file is only readable by the integration");
const cams = await rp.cameras();
ok(cams.length === 1 && cams[0].id === "camera.front_door" && cams[0].name === "Front door" && ha[0][1] === "Bearer " + "a".repeat(40) + ".b", "cameras come from Home Assistant, with the token");
const snap = await rp.snapshot("camera.front_door");
ok(snap.type === "image/jpeg" && snap.body[0] === 0xff, "a camera picture");
threw = false; try { await rp.snapshot("../api/states"); } catch { threw = true; }
ok(threw, "only camera.<name> can be asked for");
ok(rp.haSave({ clearToken: true }).token === false, "the token can be removed");

// ---- "Show on the remote" ----
const errs = [];
checkShowStep({ show: "alert", title: "Washer", text: "is done", buttons: [{ label: "Lights", run: "smart_lights" }] }, "s", errs);
checkShowStep({ show: "now" }, "s", errs);
ok(!errs.length, "good steps pass: " + errs.join("; "));
const bad = [];
checkShowStep({ show: "tv" }, "a", bad); checkShowStep({ show: "alert" }, "b", bad); checkShowStep({ show: "camera", camera: "light.x" }, "c", bad); checkShowStep({ show: "alert", title: "x", buttons: [{ label: "", run: "Bad id" }] }, "d", bad);
ok(bad.length >= 5, "bad steps are refused: " + bad.join("; "));
const ve = []; vActions([{ show: "alert", title: "Door" }], "steps", ve, { resolvable: () => true, selfKnown: () => true });
ok(!ve.length, "Smart Controls and triggers accept the step");
const said = await rp.show({ show: "alert", title: "Washer", text: "is done", camera: "camera.front_door", buttons: [{ label: "OK", run: "smart_ok" }] });
last = calls.filter((c) => c[0] === "PUT").at(-1);
ok(last[1] === "/entities/self_control.main.webview_alert/command" && last[2].cmd_id === "webview.open" && /Washer/.test(said), "an alert opens the Alerts web view on the remote");
const al = rp.alertView();
ok(al.title === "Washer" && al.camera === "camera.front_door" && al.buttons[0].run === "smart_ok", "the Alerts page shows it, with its camera and buttons");
await rp.show({ show: "camera", camera: "camera.front_door" });
ok(calls.filter((c) => c[0] === "PUT").at(-1)[1] === "/entities/self_control.main." + SHOW_TARGETS.camera + "/command" && rp.camPick === "camera.front_door", "Show camera opens the Camera page on that camera");
fail404 = true;
threw = false; try { await rp.show({ show: "now" }); } catch (e) { threw = /add the web view "Now playing" to the remote first/.test(e.message); }
ok(threw, "if the web view isn't on the remote yet, the step says to add it");

console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
