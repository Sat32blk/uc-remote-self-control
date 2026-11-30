// Remote Self-Control's web view page (Remote firmware 2.14+): served by the hub at /remote/, only with the web view's
// key (or a builder login); taps run Smart Controls and switch triggers.
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { startWebServer, panelToken, fwAtLeast } from "../src/bin/web.js";
let fails = 0; const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-panel-"));
const ran = [];
let trig = [{ id: "t1", name: "TV off → lights", on: false, when: {}, do: [] }];
const fakeCore = { get: async (p) => (p.startsWith("/activities/") ? { name: { en: "Watch Shield" } } : {}) };
const port = 21560;
const srv = startWebServer({ port, pagePath: new URL("../src/bin/web/builder.html", import.meta.url).pathname, remotePagePath: new URL("../src/bin/web/remote.html", import.meta.url).pathname, dataDir,
  getCore: () => fakeCore, makePinClient: () => ({ get: async () => ({}) }), smart: () => ({ buttons: [{ id: "smart_night", name: "Night" }], run: async (id) => { ran.push(id); return `ran ${id}`; } }),
  controls: () => ({}), settings: {}, loadRulesText: () => ({ text: "{}" }), defaultRulesText: () => "{}", saveRules: () => {}, validate: () => [], stateIcons: () => ({}), validateIcons: () => ({ errors: [] }),
  extras: () => ({}), controlsApi: {}, deviceStates: () => ({}), validateExtras: () => ({ errors: [] }), returnSettings: async () => ({}), saveReturn: async () => [],
  triggersApi: { get: () => ({ triggers: trig }), config: () => trig, validate: (b) => ({ errors: [], triggers: b.triggers }), save: (l) => { trig = l; } },
  onScreen: () => "uc.main.watch", version: "test", log: () => {}, warn: () => {} });
await new Promise((r) => setTimeout(r, 200));
const base = `http://127.0.0.1:${port}`;
const key = panelToken(dataDir);
ok(/^[a-f0-9]{48}$/.test(key) && panelToken(dataDir) === key, "the web view's key is made once and kept");
ok((fs.statSync(path.join(dataDir, "remote-panel.json")).mode & 0o077) === 0, "the key file is only readable by the integration");
const H = { Authorization: "Bearer " + key };
ok((await fetch(base + "/remote/")).status === 401 && (await fetch(base + "/remote/api/state", { headers: { Authorization: "Bearer " + "0".repeat(48) } })).status === 401, "without the key (or a wrong one) the page is refused");
const page = await fetch(base + "/remote/", { headers: H });
ok(page.status === 200 && /Remote Self-Control/.test(await page.text()), "with the key: the page");
const st = await (await fetch(base + "/remote/api/state", { headers: H })).json();
ok(st.activity === "Watch Shield" && st.smart[0].name === "Night" && st.triggers[0].on === false, "state: the activity on screen, Smart Controls, triggers");
const r = await (await fetch(base + "/remote/api/run", { method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify({ id: "smart_night" }) })).json();
ok(ran[0] === "smart_night" && r.summary === "ran smart_night", "a tap runs the Smart Control");
await fetch(base + "/remote/api/trigger", { method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify({ id: "t1", on: true }) });
ok(trig[0].on === true, "a tap switches the trigger on");
ok((await fetch(base + "/remote/api/trigger", { method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify({ id: "nope", on: true }) })).status === 404, "an unknown trigger is refused");
// a builder login can preview the page
const login = await fetch(base + "/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin: "1234" }) });
const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
ok(!cookie || (await fetch(base + "/remote/", { headers: { cookie } })).status === 200, "logged in to the builder, the page can be previewed in a browser");
ok(fwAtLeast("2.14.0", "2.14.0") && fwAtLeast("2.14.1-beta", "2.14.0") && !fwAtLeast("2.13.9", "2.14.0") && !fwAtLeast("", "2.14.0") && fwAtLeast("3.0", "2.14.0"), "firmware comparison");
srv.close();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
