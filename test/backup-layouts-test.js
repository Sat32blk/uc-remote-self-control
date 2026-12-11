// Backups carry Smart Layouts: made with them, and restored through Smart Layouts' own save.
import { makeBackup, restoreBackup, checkBackup } from "../src/bin/backup.js";

let failed = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) failed++; };
const sets = [{ id: "ls_tv", name: "Watch TV", stage: "uc.main.tv", var: "watch_tv_layout", rules: [{ id: "ly_roku", name: "Roku", if: true, from: "uc.main.roku", mode: "steps", ends: "back", start: [], stop: [] }] }];
const b = await makeBackup({ version: "1.6.2", layouts: sets, downloadIcon: async () => null });
ok(b.parts.layouts?.sets?.length === 1 && b.parts.layouts.sets[0].stage === "uc.main.tv" && !checkBackup(b), "a backup holds the Smart Layouts");
let got = null;
const r = await restoreBackup(JSON.parse(JSON.stringify(b)), { uploadIcon: async () => ({}), applyLayouts: async (x) => { got = x; } }, ["layouts"]);
ok(r.done.includes("layouts") && got?.sets?.[0]?.rules?.[0]?.from === "uc.main.roku", "restoring gives them back to Smart Layouts");
const r2 = await restoreBackup(JSON.parse(JSON.stringify(b)), { uploadIcon: async () => ({}), applyLayouts: async () => { throw new Error("Smart Layouts: no such activity"); } }, ["layouts"]);
ok(r2.errors.some((e) => /no such activity/.test(e)) && !r2.done.includes("layouts"), "a Smart Layouts problem is reported");
const old = await makeBackup({ version: "1.6.1", downloadIcon: async () => null });
ok(old.parts.layouts === null && (await restoreBackup(old, { uploadIcon: async () => ({}), applyLayouts: async () => { throw new Error("should not run"); } }, ["layouts"])).errors.length === 0, "a backup without Smart Layouts leaves them alone");
// IR devices ride along the same way
const irDevs = [{ id: "tv", name: "TV", kind: "tv", added: true, emitter: { id: "UCD3", port: "3" }, ranges: {}, opts: {}, cmds: [{ key: "POWER ON", name: "Power On", sc: "POWER_ON", code: "0000 006D 0001 0000 0010 0020", g: "Power", m: { v: "power", to: "On" }, on: true }] }];
const bi = await makeBackup({ version: "1.6.3", ir: irDevs, downloadIcon: async () => null });
let gotIr = null;
const ri = await restoreBackup(JSON.parse(JSON.stringify(bi)), { uploadIcon: async () => ({}), applyIr: async (x) => { gotIr = x; } }, ["ir"]);
ok(bi.parts.ir?.devices?.[0]?.cmds?.[0]?.code && ri.done.includes("ir") && gotIr?.devices?.[0]?.emitter?.port === "3", "a backup holds the IR devices and gives them back");
console.log(failed ? `${failed} FAILED` : "ALL PASSED");
process.exit(failed ? 1 : 0);
