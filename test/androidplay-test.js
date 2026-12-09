// Android apps: what's playing (dumpsys media_session), screen (dumpsys power) and volume, read over adb.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AndroidApps, parseSessions, pickSession, parseMediaButton, parseWake, parseVolume, parseMuted } from "../src/bin/androidapps.js";
import { startMockAdbd } from "./mock-adbd.js";

let failed = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) failed++; };

// Android 11 (SHIELD) style
const ms = (state, pkg = "com.plexapp.android", extra = "") => `MEDIA SESSION SERVICE (dumpsys media_session)

Media button session is com.plexapp.android/ExoPlayer (userId=0)
Sessions Stack - have 2 sessions:
  ExoPlayer com.plexapp.android/ExoPlayer (userId=0)
    ownerPid=4321, ownerUid=10087, userId=0
    package=${pkg}
    launchIntent=null
    mediaButtonReceiver=null
    active=true
    flags=3
    rating type=0
    controller=android.media.session.ISessionController$Stub$Proxy@1
    state=PlaybackState {state=${state}, position=60000, buffered position=0, speed=1.0, updated=1000000, actions=1847, custom actions=[], active item id=-1, error=null}
    audioAttrs=AudioAttributes: usage=USAGE_MEDIA content=CONTENT_TYPE_MOVIE flags=0x800 tags= bundle=null
    volumeType=1, controlType=2, max=100, current=50
    metadata: size=8, description=The Expanse, S2 · E4, null${extra}
    queueTitle=null, size=0
  MediaSessionService com.spotify.tv.android/spotify (userId=0)
    ownerPid=999, ownerUid=10090, userId=0
    package=com.spotify.tv.android
    active=false
    state=PlaybackState {state=2, position=1000, buffered position=0, speed=0.0, updated=5, actions=0, custom actions=[], active item id=-1, error=null}
    metadata: size=0, description=null
`;
let s = parseSessions(ms(3));
ok(s.length === 2 && s[0].pkg === "com.plexapp.android" && s[0].state === "playing" && s[0].position === 60000 && s[0].updated === 1000000, "sessions parsed: package, state, position");
ok(s[0].title === "The Expanse" && s[0].artist === "S2 · E4" && s[0].album === "", "metadata: title, subtitle, null album");
ok(s[1].state === "paused" && s[1].title === "" && !s[1].active, "second session: paused, no metadata");
ok(pickSession(s).pkg === "com.plexapp.android", "a playing session wins over a paused one");
ok(pickSession(parseSessions(ms(1)), "com.plexapp.android") === null, "Plex in front and stopped, Spotify paused behind it: nothing playing");
ok(pickSession(parseSessions(ms(1)), "com.spotify.tv.android")?.pkg === "com.spotify.tv.android", "Spotify in front and paused: paused");
const stale = parseSessions(ms(3, "com.disney.disneyplus"));
ok(pickSession(stale, "com.silicondust.view", "com.silicondust.view") === null, "an app behind still saying playing, but another app played last: ignored");
ok(pickSession(stale, "com.google.android.tvlauncher", "com.disney.disneyplus")?.pkg === "com.disney.disneyplus", "music behind the home screen, the app that played last: playing");
ok(parseMediaButton(ms(3)) === "com.plexapp.android", "the app that played last read");
ok(pickSession(parseSessions(ms(1).replace("state=2,", "state=1,"))) === null, "nothing playing or paused: no session");
// Android 14 style toString and a title with commas
const a14 = `Sessions Stack - have 1 sessions:\n  x com.netflix.ninja/n (userId=0)\n    ownerPid=1, ownerUid=2, userId=0\n    package=com.netflix.ninja\n    active=true\n    state=PlaybackState {mState=PAUSED(2), mPosition=5000, mBufferedPosition=0, mSpeed=0.0, mUpdateTime=10, mActions=0}\n    metadata: size=3, description=Love, Death & Robots, Netflix, Season 1\n`;
s = parseSessions(a14);
ok(s[0].state === "paused" && s[0].position === 5000 && s[0].updated === 10, "Android 14 PlaybackState format");
ok(s[0].title === "Love, Death & Robots" && s[0].artist === "Netflix" && s[0].album === "Season 1", "commas in a title stay in the title");
ok(parseWake("  mWakefulness=Dreaming\n") === "Dreaming" && parseWake("") === "", "screen state");
ok(JSON.stringify(parseVolume("volume is 7 in range [0..15]")) === '{"volume":7,"min":0,"max":15}' && parseVolume("Error") === null, "music volume");
ok(parseMuted("- STREAM_MUSIC:\n   Muted: true\n   Min: 0\n") === true && parseMuted("") === null, "music muted");

// end to end over adb
let state = 3, wake = "Awake";
const tv = await startMockAdbd({ approve: "auto", shell: (c) => {
  if (c.includes("@@sc@@")) return c.split("; echo @@sc@@; ").map((p) => {
    if (p.startsWith("dumpsys activity")) return "  mResumedActivity: ActivityRecord{abc u0 com.plexapp.android/.X t1}\n";
    if (p.startsWith("dumpsys media_session")) return ms(state).split("\n").filter((l) => /ownerPid=|package=|active=|state=PlaybackState|description=|volumeType=/.test(l)).join("\n") + "\n";
    if (p.startsWith("dumpsys power")) return `  mWakefulness=${wake}\n`;
    if (p === "cat /proc/uptime") return "1010.00 2000.00\n";
    if (p.startsWith("cmd media_session volume")) return "volume is 6 in range [0..15]\n";
    if (p.startsWith("dumpsys audio")) return "- STREAM_MUSIC:\n   Muted: false\n";
    return "";
  }).join("@@sc@@\n");
  return "";
} });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aap-"));
const changes = [];
const aa = new AndroidApps({ dir, onChange: (id, a) => changes.push(a) });
const d = aa.add({ name: "SHIELD", host: "127.0.0.1", port: tv.port });
d.apps = [{ pkg: "com.plexapp.android", name: "Plex", on: true }];
await aa.refresh(d.id);
let at = aa.attrs(d);
ok(at.state === "PLAYING" && at.media_title === "The Expanse" && at.media_artist === "S2 · E4" && at.source === "Plex", "playing: state, title, episode, app");
ok(at.media_position >= 70 && at.media_position <= 72, `position moved on while playing (${at.media_position} s)`);
ok(at.volume === 40 && at.muted === false, "volume 6 of 15 = 40 %, not muted");
const n = changes.length;
await aa.refresh(d.id);
ok(changes.length === n, "nothing changed: nothing sent (the moving position alone doesn't count)");
state = 2; await aa.refresh(d.id);
ok(aa.attrs(d).state === "PLAYING" && changes.length === n, "one odd reading: not sent yet");
state = 3; await aa.refresh(d.id); state = 2; await aa.refresh(d.id); state = 3; await aa.refresh(d.id);
ok(aa.attrs(d).state === "PLAYING" && changes.length === n, "flipping back and forth every check: stays as it was");
state = 2; await aa.refresh(d.id); await aa.refresh(d.id);
ok(aa.attrs(d).state === "PAUSED" && changes.length === n + 1 && aa.attrs(d).media_position === 60, "paused on two checks in a row: sent once, position held");
state = 3; await aa.command(d.id, "play_pause"); await aa.refresh(d.id);
ok(aa.attrs(d).state === "PLAYING", "after a key press from the remote: shown at once");
state = 1; await aa.refresh(d.id); await aa.refresh(d.id);
ok(aa.attrs(d).state === "ON" && aa.attrs(d).source === "Plex", "Plex stopped, Spotify paused behind it: just on");
wake = "Asleep";
await aa.refresh(d.id); await aa.refresh(d.id);
ok(aa.attrs(d).state === "OFF", "TV asleep: off");
wake = "Dreaming"; state = 3;
await aa.refresh(d.id); await aa.refresh(d.id);
ok(aa.attrs(d).state === "PLAYING", "music playing under the screen saver: playing");
ok((await aa.command(d.id, "volume", { volume: 100 })) === 200 && tv.state.commands.some((c) => c.includes("--set 15")), "set volume: 100 % = 15 of 15");
state = 2; await aa.refresh(d.id, { quick: true }); await aa.refresh(d.id, { quick: true });
ok(aa.attrs(d).state === "PAUSED" && aa.attrs(d).volume === 40 && aa.attrs(d).source === "Plex", "the quick check: play state changes, the volume and app in front are kept");
state = 3; await aa.refresh(d.id);
const ck = await aa.check(d.id);
ok(ck.attrs.state === "PLAYING" && ck.sessions.length === 2 && ck.picked === "com.plexapp.android" && ck.raw["media sessions"].includes("ownerPid") && ck.raw.screen.includes("Dreaming"), "the TV report: what the remote gets, the sessions and what the TV printed");
aa.closeAll(); tv.server.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `${failed} FAILED` : "ALL PASSED");
process.exit(failed ? 1 : 0);
