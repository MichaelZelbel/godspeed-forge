// `godspeed-forge driver install [--settings-dir <dir>]`: puts the factory driver on this server. Root on Linux with systemd
// only. In this order, and nothing is changed when the first step fails:
//   1. the settings are read and checked (a missing key is named);
//   2. what an older Forge (0.3 and before) left running is taken away: the dead-man, the keeper and its repair and
//      rollback units, the keeper's hook on the driver, any AI run they or the old round started (factory-helper-*,
//      factory-act-*, factory-repair-*) and the steps that are no longer part of the driver; the keeper's folder (its
//      programs, its saved copies and the HOLD note); and the outside watcher in notices.watch_repo. Nothing of the
//      owner's own is touched: legacy units an older switch turned off stay as they are, and state folders stay. Where
//      the older questions step answered the factory's questions, the owner-questions step is turned on in its place;
//   3. the driver (this add-on's driver/ without test/ and units/) is copied into server.driver_dir, files that are no
//      longer part of it are removed there;
//   4. the driver's two units (its service and its five-minute timer) are written and compared with the add-on's
//      (sha256; a difference puts the previous units back and fails), systemd reloads, the timer is turned on;
//   5. every project's .factory/schedule.json that still asks Cole Medin's factory for idle laps is set to none;
//   6. one plain line is printed for each thing done.
// All effects on the machine go through `deps`, so the tests run on any computer.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { discoverSteps } from "./steps.mjs";
import { loadSettings, defaultSettingsDir } from "./settings.mjs";
import { factoryAccount, inside } from "./checkout-guard.mjs";
import { gateTriggers } from "./factory-gate.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export class InstallStop extends Error {}
const sha = file => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const listFiles = (dir, rel = "") => {
  let out = [];
  for (const d of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${d.name}` : d.name;
    if (d.isDirectory()) out = out.concat(listFiles(dir, r));
    else if (d.isFile()) out.push(r);
  }
  return out.sort();
};
// The files of the driver as installed: everything in driver/ except its tests and the unit templates (those are rendered).
const shipped = rel => !(rel === "test" || rel.startsWith("test/") || rel.startsWith("units/"));
export const driverFiles = source => listFiles(source).filter(shipped);

// What an older Forge installed and the Forge 0.4.0 takes away (it has no AI outside a job and nothing that restarts
// another part, such as the hourly timer that re-enabled and restarted the watching page). Units: stopped, turned off
// and their files removed. Transient units: stopped when one runs.
export const RETIRED_UNITS = ["factory-deadman.timer", "factory-deadman.service", "factory-driver-keeper.service", "factory-driver-rollback.service", "factory-driver-repair.service", "godspeed-forge-watch-keep.timer", "godspeed-forge-watch-keep.service"];
export const RETIRED_DROP_IN = "factory-driver.service.d/keeper.conf";
export const RETIRED_RUNS = ["factory-helper-*", "factory-act-*", "factory-repair-*", "forge-step-plan.service", "forge-step-questions.service", "forge-step-question-check.service", "forge-step-test-machine.service"];
// A run of a step that stays, stopped on an upgrade because its older code could ask an AI (the owner-questions step of
// 0.3.x asked Claude or Codex); the next round starts it again with the new code, and it carries on where it stopped.
export const OLD_CODE_RUNS = ["forge-step-owner-questions.service"];
// Whether a driver was installed here before: its unit is there (read before the install writes the new one).
const hadDriver = D => fs.existsSync(path.join(D.unitsDir, "factory-driver.service"));
// The files of an older driver (0.3 and before) that start AI runs: such a driver is never started again by a failed install.
export const OLDER_AI_PARTS = ["ai.mjs", "onduty.mjs", "act.mjs", "release-driver/release-driver.mjs"];
// A program of the Forge's, known by its opening lines (unchanged in every version since 0.1.0): a file of the same name
// that the owner wrote is not.
const opens = (file, words) => { try { return fs.readFileSync(file, "utf8").split(String.fromCharCode(10)).slice(0, 5).join(" ").includes(words); } catch { return false; } };
export const isForgeDriver = dir => opens(path.join(dir, "driver.mjs"), "(factory-driver.timer, as");
export const isForgeKeeper = dir => opens(path.join(dir, "keeper.mjs"), "The factory driver's keeper") || opens(path.join(dir, "deadman.mjs"), "The factory dead-man");
// In server.keeper_dir: the keeper's and the dead-man's programs, the copies of earlier driver sets the keeper kept, the HOLD note.
export const RETIRED_KEEPER_FILES = ["keeper.mjs", "deadman.mjs", "HOLD", "last-good", "previous", "incoming-previous", "rolled-back"];
// In notices.watch_repo: the outside watcher's workflows and program, and its repository variables.
export const RETIRED_WATCHER = { workflows: ["factory-watch.yml", "factory-notify.yml"], files: [".github/workflows/factory-watch.yml", ".github/workflows/factory-notify.yml", "scripts/factory-watch.mjs"], variables: ["FACTORY_OWNER", "FACTORY_PLAN_PATTERN", "FACTORY_RECORDS_REPO"] };
// Each watcher file's opening words, the same in every Forge before 0.4.0: a file of the same name that says something
// else is the owner's and stays, and so do the workflow of that name and the variables.
export const WATCHER_OPENS = { ".github/workflows/factory-watch.yml": "# The outside watcher (architecture", ".github/workflows/factory-notify.yml": "# Transport B for the software factory's messages", "scripts/factory-watch.mjs": "// The outside watcher's whole program" };

const realDeps = {
  env: process.env,
  run: (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf8", timeout: 120000, ...opts }),
  isRoot: () => process.platform === "linux" && typeof process.getuid === "function" && process.getuid() === 0,
  hasSystemd: () => fs.existsSync("/run/systemd/system"),
  unitsDir: "/etc/systemd/system",
};

function fill(template, values) {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (all, k) => { if (!(k in values)) throw new InstallStop(`a unit template names ${k}, which the installer does not know`); return values[k]; });
}
const lastLine = t => String(t || "").trim().split(String.fromCharCode(10)).filter(Boolean).pop() || "";
const firstError = r => lastLine(r.stderr) || lastLine(r.stdout) || `exit ${r.status}`;
const gone = r => /not-found|does not exist|no such file|not loaded|could not be found|could not find|404|not found/i.test(`${r.stderr || ""}${r.stdout || ""}`);
const stateDirective = (dir, key = "StateDirectory") => {
  const rel = path.posix.relative("/var/lib", dir);
  return rel && !rel.startsWith("..") && !path.posix.isAbsolute(rel) ? `${key}=${rel}\n` : ""; // a state folder outside /var/lib is made by the installer instead
};

// The unit files, rendered from driver/units from the settings: { "<file>": text }.
export function renderUnits(source, loaded, driverDir = loaded.get("server.driver_dir")) {
  const g = loaded.get;
  // the records' pull runs as root, so records that live in the factory user's home are pulled as that user (issue #157)
  const rc = g("releases.records_checkout"), acct = factoryAccount({ server: { factory_user: g("server.factory_user"), factory_home: g("server.factory_home") } });
  const asFactory = rc && String(rc).startsWith("/") && acct.user && acct.user !== "root" && acct.home && inside(path.posix.normalize(String(rc)), acct.home);
  const pull = rc ? `ExecStartPre=-${asFactory ? `/usr/sbin/runuser -u ${acct.user} -- /usr/bin/env HOME=${acct.home} ` : ""}/usr/bin/git -C ${rc} pull --ff-only -q\n` : "";
  const values = { NODE: g("server.node"), DRIVER_DIR: driverDir, SETTINGS_DIR: loaded.dir, RECORDS_PULL: pull, STATE_DIRECTORY: stateDirective(g("server.state_dir")) };
  const dir = path.join(source, "units");
  return Object.fromEntries(["factory-driver.service", "factory-driver.timer"].map(f => [f, fill(fs.readFileSync(path.join(dir, f), "utf8"), values)]));
}

// Step 2: what an older Forge left. -> lines said, with .problems: what could not be taken away. Nothing here stops the
// install half way; the install fails at its end when anything is left (installDriver).
export function retireOld(loaded, D = realDeps) {
  const g = loaded.get, say = [], problems = [];
  say.problems = problems;
  // the transient AI runs first, so nothing of theirs goes on while the rest is taken away
  const names = [...RETIRED_RUNS, ...(hadDriver(D) ? OLD_CODE_RUNS : [])];
  const ls = D.run("systemctl", ["list-units", "--all", "--plain", "--no-legend", "--no-pager", ...names]);
  // only these names: a step that is still part of the driver and asks no AI (forge-step-stage, ...) is never stopped here
  const retired = n => /\.(service|scope)$/.test(n) && names.some(p => (p.endsWith("*") ? n.startsWith(p.slice(0, -1)) : n === p));
  const running = ls.status === 0 ? [...new Set(String(ls.stdout || "").split("\n").map(l => l.trim().split(/\s+/)[0]).filter(n => n && retired(n)))] : [];
  if (ls.status !== 0) { say.push(`The runs an older driver may have started could not be listed (${firstError(ls)}).`); problems.push(`the runs of an older driver, which could not be listed (${firstError(ls)})`); }
  const stopped = [], notStopped = [];
  for (const u of running) { const r = D.run("systemctl", ["stop", u]); (r.status === 0 ? stopped : notStopped).push(u); }
  if (stopped.length) say.push(`Stopped ${stopped.length} run(s) an older driver had started (${stopped.join(", ")}).`);
  if (notStopped.length) { say.push(`These runs of an older driver could not be stopped: ${notStopped.join(", ")}. Stop them by hand.`); problems.push(...notStopped.map(u => `the run ${u}`)); }
  // the dead-man, the keeper and its units, and the keeper's hook on the driver
  const removed = [], notRemoved = [];
  for (const u of RETIRED_UNITS) {
    const file = path.join(D.unitsDir, u);
    if (!fs.existsSync(file)) continue;
    const r = D.run("systemctl", ["disable", "--now", u]);
    if (r.status !== 0 && !gone(r)) { notRemoved.push(`${u} (${firstError(r)})`); continue; }
    try { fs.rmSync(file, { force: true }); removed.push(u); } catch (e) { notRemoved.push(`${u} (${String(e.message).slice(0, 120)})`); }
  }
  const dropIn = path.join(D.unitsDir, RETIRED_DROP_IN);
  if (fs.existsSync(dropIn)) {
    try { fs.rmSync(dropIn, { force: true }); removed.push(RETIRED_DROP_IN); try { fs.rmdirSync(path.dirname(dropIn)); } catch { /* not empty: another drop-in of the owner's */ } }
    catch (e) { notRemoved.push(`${RETIRED_DROP_IN} (${String(e.message).slice(0, 120)})`); }
  }
  if (removed.length) {
    const r = D.run("systemctl", ["daemon-reload"]);
    say.push(`Turned off and removed what an older Forge ran beside the driver: ${removed.join(", ")}${r.status === 0 ? "" : ` (systemd did not reload: ${firstError(r)})`}.`);
  }
  if (notRemoved.length) { say.push(`These parts of an older Forge could not be removed: ${notRemoved.join("; ")}. Turn them off by hand.`); problems.push(...notRemoved); }
  // the keeper's folder: only what the keeper put there, and only in a folder that holds the keeper's or the dead-man's
  // own program (their opening lines, the same in every Forge before 0.4.0); names like HOLD or previous in any other
  // folder are the owner's
  const keeperDir = g("server.keeper_dir");
  if (keeperDir && path.isAbsolute(keeperDir) && isForgeKeeper(keeperDir)) {
    const here = RETIRED_KEEPER_FILES.filter(n => fs.existsSync(path.join(keeperDir, n)));
    for (const n of here) fs.rmSync(path.join(keeperDir, n), { recursive: true, force: true });
    let empty = false;
    try { empty = fs.existsSync(keeperDir) && fs.readdirSync(keeperDir).length === 0; } catch { /* unreadable: left */ }
    if (empty) fs.rmdirSync(keeperDir);
    if (here.length) say.push(`Removed the keeper's and the dead-man's files from ${keeperDir} (${here.join(", ")})${empty ? " and the folder" : ""}.`);
  }
  // the outside watcher: its workflows turned off first, so it never runs again even when its files cannot be removed
  const repo = g("notices.watch_repo");
  // GitHub answers "not found" also for a private repository this login cannot read, so a missing workflow or file
  // counts as gone only once the repository itself was read
  const readable = repo ? D.run("gh", ["api", `repos/${repo}`, "--jq", ".full_name"]) : null;
  if (repo && readable.status !== 0) {
    const why = `${repo} could not be read (${firstError(readable)}), so an outside watcher an older Forge put there may still run`;
    say.push(`The outside watcher could not be checked: ${why}. If that repository no longer exists, remove notices.watch_repo from ${path.join(loaded.dir, "driver.json")} and run this install again.`);
    problems.push(why);
  }
  if (repo && readable.status === 0) {
    const gh = (...args) => D.run("gh", args);
    const off = [], left = [], ours = [], foreign = [];
    // each file is read first: only one that opens as the Forge's watcher file is the Forge's
    for (const file of RETIRED_WATCHER.files) {
      const cur = gh("api", `repos/${repo}/contents/${file}`);
      if (cur.status !== 0) { if (!gone(cur)) left.push(`${file} could not be read (${firstError(cur)})`); continue; }
      let blob = null, text = "";
      try { const j = JSON.parse(cur.stdout); blob = j.sha; text = Buffer.from(String(j.content || ""), "base64").toString("utf8"); } catch { /* unreadable answer */ }
      if (!blob) { left.push(`${file} could not be read`); continue; }
      if (!text.split(String.fromCharCode(10)).slice(0, 3).join(" ").includes(WATCHER_OPENS[file])) { foreign.push(file); continue; }
      ours.push({ file, blob });
    }
    // the workflows of those files turned off first, so the watcher never runs again even when its files cannot be removed
    for (const wf of RETIRED_WATCHER.workflows) {
      if (!ours.some(o => o.file === `.github/workflows/${wf}`)) continue;
      const r = gh("workflow", "disable", wf, "--repo", repo); if (r.status === 0) off.push(wf); else if (!gone(r)) left.push(`${wf} could not be turned off (${firstError(r)})`);
    }
    const deleted = [];
    for (const { file, blob } of ours) {
      const r = gh("api", "-X", "DELETE", `repos/${repo}/contents/${file}`, "-f", `message=Remove the Forge's outside watcher: ${file} (the Forge 0.4.0 has none)`, "-f", `sha=${blob}`);
      if (r.status === 0) deleted.push(file); else left.push(`${file} could not be removed (${firstError(r)})`);
    }
    // its variables only beside a watcher of the Forge's: without one, variables of these names are the owner's
    if (ours.length) for (const v of RETIRED_WATCHER.variables) { const r = gh("variable", "delete", v, "--repo", repo); if (r.status !== 0 && !gone(r)) left.push(`the variable ${v} could not be removed (${firstError(r)})`); }
    if (off.length || deleted.length) say.push(`Took the outside watcher out of ${repo}${off.length ? `: turned off ${off.join(", ")}` : ""}${deleted.length ? `${off.length ? ";" : ":"} removed ${deleted.join(", ")}` : ""}.`);
    if (foreign.length) say.push(`Left ${foreign.join(", ")} in ${repo} as ${foreign.length > 1 ? "they are" : "it is"}: not the Forge's outside watcher.`);
    if (left.length) { say.push(`Not everything of the outside watcher could be taken out of ${repo}: ${left.join("; ")}.`); problems.push(...left.map(l => `in ${repo}: ${l}`)); }
  }
  // the old environment file the keeper's and the dead-man's units read
  const envFile = path.join(loaded.dir, "driver.env");
  if (fs.existsSync(envFile)) { fs.rmSync(envFile, { force: true }); say.push(`Removed ${envFile}, which only the keeper and the dead-man read.`); }
  return say;
}

// Step 2, too: on a server where the questions step of the Forge 0.3 answered the factory's questions (steps.questions with a
// godspeed_dir, not turned off), the owner-questions step stood aside, and some such settings turned it off. That step does
// the job now, so it is turned on there; otherwise nobody would answer the factory's questions. The file is written whole
// or not at all (aside, then moved over it, with its mode and owner). -> lines said, with .problems: a settings file that
// could not be written (the install fails at its end, after the driver runs, naming it)
export function questionsMoveOver(loaded, deps = {}) {
  const file = path.join(loaded.dir, "driver.json");
  const say = [];
  Object.defineProperty(say, "problems", { value: [] });
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return say; }
  const steps = raw && typeof raw === "object" ? raw.steps || {} : {};
  const old = steps.questions, own = steps["owner-questions"];
  if (!old || !old.godspeed_dir || old.enabled === false || !own || own.enabled !== false) return say;
  steps["owner-questions"] = { ...own, enabled: true };
  try { (deps.writeWhole || writeWhole)(file, `${JSON.stringify(raw, null, 2)}\n`); }
  catch (e) {
    const why = String(e && e.message || e).slice(0, 120);
    say.problems.push(`the owner-questions step, which could not be turned on in ${file} (${why}), so nobody answers the factory's questions until steps.owner-questions.enabled is true there`);
    say.push(`The factory's questions are answered by the owner-questions step now, but it could not be turned on in ${file} (${why}). Set steps.owner-questions.enabled to true there.`);
    return say;
  }
  say.push(`The factory's questions are answered by the owner-questions step now (the older questions step is gone), so it was turned on in ${file}.`);
  return say;
}

// a file written whole or not at all: written aside, given the old file's mode and owner, then moved over it
export function writeWhole(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    const st = fs.statSync(file);
    fs.writeFileSync(tmp, text, { mode: st.mode & 0o7777 });
    try { fs.chownSync(tmp, st.uid, st.gid); } catch { /* not root (a test): the file is ours anyway */ }
    fs.renameSync(tmp, file);
  } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* nothing aside */ } throw e; }
}

// Step 5: Cole Medin's factory starts a lap on its own after an hour with nothing to do unless the schedule says otherwise
// (idle_pick_minutes, 60 when it is missing). A lap is an AI run, so each project's schedule is set to none. The file is
// written in place, so it keeps its owner. -> lines said, with .problems: the schedules that could not be read or changed (the install fails at its end)
export function noIdleLaps(loaded) {
  const changed = [], failed = [];
  for (const p of loaded.projects || []) {
    if (typeof p.checkout !== "string" || !p.checkout) continue;
    const file = path.join(p.checkout, ".factory", "schedule.json");
    let text;
    // no schedule, or no project folder (a factory set up later gets the Forge's own schedule, with no idle laps): never
    // turned on; any other reason it cannot be read is a part left
    try { text = fs.readFileSync(file, "utf8"); } catch (e) { if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) continue; failed.push(`${file} (${String(e && e.message || e).slice(0, 120)})`); continue; }
    let s;
    try { s = JSON.parse(text); } catch { failed.push(`${file} (not valid JSON)`); continue; }
    if (!s || typeof s !== "object" || Array.isArray(s) || s.idle_pick_minutes === 0) continue;
    try { fs.writeFileSync(file, `${JSON.stringify({ ...s, idle_pick_minutes: 0 }, null, 2)}\n`); changed.push(p.repository || p.checkout); }
    catch (e) { failed.push(`${file} (${String(e.message).slice(0, 120)})`); }
  }
  const say = [];
  Object.defineProperty(say, "problems", { value: failed.map(f => `the schedule ${f}, which could not be changed, so its factory may still start a lap when idle`) });
  if (changed.length) say.push(`The factory no longer starts laps on its own when there is nothing to build: ${changed.join(", ")}.`);
  if (failed.length) say.push(`These schedules could not be changed, so their factory may still start a lap when idle: ${failed.join("; ")}.`);
  return say;
}

// Step 6: every project's factory timer runs the Forge's plain check first (factory-gate.py in the driver's folder), with
// Cole Medin's unit and consumer.py untouched. -> lines said, with .problems: what could not be done (the install fails at its end)
export function gateFactoryTimers(loaded, driverDir, D) {
  const say = [], failed = [];
  let user = "";
  try { user = String(loaded.get("server.factory_user") || "").trim(); } catch { /* none */ }
  const entry = user ? D.run("getent", ["passwd", user]) : null;
  const home = entry && entry.status === 0 ? String(entry.stdout || "").trim().split(":")[5] || "" : "";
  const units = home ? path.join(home, ".config", "systemd", "user") : "";
  let written = [];
  try { written = units ? gateTriggers(units, path.join(driverDir, "factory-gate.py")) : []; }
  catch (e) { failed.push(`the factory's timers in ${units} (${String(e.message).slice(0, 120)})`); }
  if (written.length) {
    let uid = 0;
    try { uid = fs.statSync(units).uid; } catch { /* root's */ }
    const reload = uid === 0 ? D.run("systemctl", ["--user", "daemon-reload"])
      : D.run("runuser", ["-u", user, "--", "env", `XDG_RUNTIME_DIR=/run/user/${uid}`, "systemctl", "--user", "daemon-reload"]);
    if (reload.status !== 0) failed.push(`the reload of the factory account's timers (${firstError(reload)})`);
    say.push(`Every project's factory timer now checks GitHub with the Forge's plain script before Cole Medin's factory may start a lap (${written.length}).`);
  }
  Object.defineProperty(say, "problems", { value: failed.map(f => `${f}, so a factory timer may still start a lap without the Forge's check`) });
  return say;
}

// -> the lines to print. Throws InstallStop (a plain sentence) when something stops it.
export async function installDriver({ source = HERE, settingsDir = defaultSettingsDir(), deps = {} } = {}) {
  const D = { ...realDeps, ...deps };
  const say = [];
  if (!D.isRoot() || !D.hasSystemd()) throw new InstallStop("The factory driver is installed by root on a Linux server that runs systemd. Run this as root on that server.");
  // 1. the settings
  const found = await discoverSteps(path.join(source, "steps"));
  let loaded;
  try { loaded = loadSettings(settingsDir, { steps: found.steps }); } catch (e) { throw new InstallStop(`${e.message} Nothing was changed.`); }
  const g = loaded.get;
  const driverDir = path.resolve(g("server.driver_dir")), src = path.resolve(source);
  const within = (a, b) => { const r = path.relative(a, b); return r === "" || (!r.startsWith("..") && !path.isAbsolute(r)); };
  if (within(src, driverDir) || within(driverDir, src)) throw new InstallStop(`server.driver_dir (${driverDir}) must not be the add-on's own folder or inside it, or the add-on inside it. Choose another folder in the settings. Nothing was changed.`);
  const keeperDir = g("server.keeper_dir");
  if (keeperDir && (within(path.resolve(keeperDir), driverDir) || within(path.resolve(keeperDir), src))) throw new InstallStop(`server.keeper_dir (${keeperDir}) holds the driver or the add-on; an older Forge's keeper never lived there. Correct the settings. Nothing was changed.`);
  // the install empties server.driver_dir of what is not the driver: only a folder that is empty, missing or holds a
  // driver already (the Forge's own driver.mjs, known by its opening lines), never a folder of the owner's own that a
  // wrong setting names, not even one with a driver.mjs of its own
  let inDir = [];
  try { inDir = fs.readdirSync(driverDir); } catch { /* missing: made below */ }
  if (inDir.length && !isForgeDriver(driverDir)) throw new InstallStop(`server.driver_dir (${driverDir}) holds files that are not the driver's, and the install would remove them. Choose an empty folder in the settings. Nothing was changed.`);
  // 2. what an older Forge left. On an upgrade the old driver stops first, its timer and a round under way, so no round
  // of it starts anything while the rest is taken away; its timer comes on again below, or as it was when the install
  // stops.
  let timerWasOn = false;
  const left = [];
  if (hadDriver(D)) {
    // install.sh stops the older driver before it replaces the add-on, and says here whether its timer was on
    timerWasOn = D.run("systemctl", ["is-active", "--quiet", "factory-driver.timer"]).status === 0 || (D.env || {}).FORGE_DRIVER_TIMER_WAS_ON === "1";
    const halted = D.run("systemctl", ["stop", "factory-driver.timer", "factory-driver.service"]);
    if (halted.status !== 0 && !gone(halted)) { say.push(`The older driver could not be stopped before its parts were taken away (${firstError(halted)}).`); left.push(`the older driver's round (${firstError(halted)})`); }
  }
  // no idle laps, before anything else changes: an older project's own copy of the factory's consumer still starts one
  // after an idle hour (install.sh has already done this before it replaced the add-on; here it is said or named)
  const idle = noIdleLaps(loaded);
  say.push(...idle);
  // Whatever stops the install from here on (a refusal below, or a folder or file that cannot be written), the previous
  // driver comes back whole: its files, its settings file and its units, never a mix of old and new. Its timer runs
  // again as it did, unless it is an older Forge's driver that can start AI runs (0.3 and before): that one stays off.
  const olderHasAi = inDir.length > 0 && OLDER_AI_PARTS.some(f => fs.existsSync(path.join(driverDir, f)));
  const settingsFile = path.join(loaded.dir, "driver.json");
  let settingsBefore = null;
  try { settingsBefore = fs.readFileSync(settingsFile, "utf8"); } catch { /* read by loadSettings above; never missing here */ }
  let previous = null, backup = null, retired = [], moved = [];
  const restore = () => {
    const failed = [];
    try { for (const [name, text] of Object.entries(previous || {})) { const to = path.join(D.unitsDir, name); if (text === null) fs.rmSync(to, { force: true }); else fs.writeFileSync(to, text); } } catch (e) { failed.push(`the units (${String(e.message).slice(0, 120)})`); }
    if (backup) {
      try { for (const f of fs.readdirSync(driverDir)) fs.rmSync(path.join(driverDir, f), { recursive: true, force: true }); fs.cpSync(backup, driverDir, { recursive: true }); }
      catch (e) { failed.push(`the driver's files (${String(e.message).slice(0, 120)})`); }
    }
    try { if (settingsBefore !== null && fs.readFileSync(settingsFile, "utf8") !== settingsBefore) fs.writeFileSync(settingsFile, settingsBefore); } catch (e) { failed.push(`${settingsFile} (${String(e.message).slice(0, 120)})`); }
    if (previous) D.run("systemctl", ["daemon-reload"]);
    let timer = "";
    if (timerWasOn && olderHasAi) timer = " The older driver stays off: it is an older Forge's, which can start AI runs this one removed. Run this install again.";
    else if (timerWasOn) {
      const started = D.run("systemctl", ["start", "factory-driver.timer"]);
      timer = started.status === 0 ? " Its timer runs again." : ` Its timer could not be started again (${firstError(started)}), so the driver is off: start it with systemctl start factory-driver.timer.`;
    }
    return `${failed.length ? ` These could not all be put back: ${failed.join("; ")}.` : " The previous driver is back as it was."}${timer}`;
  };
  try {
    retired = retireOld(loaded, D);
    say.push(...retired);
    moved = questionsMoveOver(loaded, D);
    say.push(...moved);
    // 3. the driver's files: the previous ones are copied aside first, so that the way back is always there
    const files = driverFiles(src);
    // The copy counts as the way back only once it is whole; a copy that fails half way is thrown away and the driver's
    // folder, not touched yet, stays as it was.
    if (inDir.length) {
      const aside = fs.mkdtempSync(path.join(os.tmpdir(), "forge-driver-before-"));
      try { fs.cpSync(driverDir, aside, { recursive: true }); } catch (e) { fs.rmSync(aside, { recursive: true, force: true }); throw e; }
      backup = aside;
    }
    fs.mkdirSync(driverDir, { recursive: true });
    const stale = listFiles(driverDir).filter(f => !files.includes(f));
    for (const f of stale) fs.rmSync(path.join(driverDir, f), { force: true });
    for (const f of files) { const to = path.join(driverDir, f); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(path.join(src, f), to); }
    say.push(`Copied the driver (${files.length} files) into ${driverDir}${stale.length ? ` and removed ${stale.length} that are no longer part of it` : ""}.`);
    fs.mkdirSync(g("server.state_dir"), { recursive: true });
    // 4. its units: the files they replace are remembered first, so that the way back is always there
    const units = renderUnits(src, loaded, driverDir);
    const before = {};
    for (const name of Object.keys(units)) { const to = path.join(D.unitsDir, name); before[name] = fs.existsSync(to) ? fs.readFileSync(to, "utf8") : null; }
    previous = before;
    fs.mkdirSync(D.unitsDir, { recursive: true });
    for (const [name, text] of Object.entries(units)) fs.writeFileSync(path.join(D.unitsDir, name), text);
    const wrong = [];
    for (const f of files) { try { if (sha(path.join(src, f)) !== sha(path.join(driverDir, f))) wrong.push(f); } catch { wrong.push(f); } }
    for (const [name, text] of Object.entries(units)) { if (fs.readFileSync(path.join(D.unitsDir, name), "utf8") !== text) wrong.push(name); }
    if (wrong.length) throw new InstallStop(`The installed files differ from the add-on's: ${wrong.slice(0, 5).join(", ")}${wrong.length > 5 ? ` and ${wrong.length - 5} more` : ""}`);
    say.push("Checked every installed file against the add-on's.");
    const reload = D.run("systemctl", ["daemon-reload"]);
    if (reload.status !== 0) throw new InstallStop(`systemd did not reload its units: ${firstError(reload)}`);
    const on = D.run("systemctl", ["enable", "--now", "factory-driver.timer"]);
    if (on.status !== 0) throw new InstallStop(`factory-driver.timer could not be turned on: ${firstError(on)}`);
    say.push("Wrote the driver's unit and turned on its timer: one plain round every five minutes.");
  } catch (e) {
    const why = e instanceof InstallStop ? e.message : String((e && e.message) || e).slice(0, 200);
    const back = restore();
    throw new InstallStop(`The install stopped before the new driver ran: ${why}.${back}`);
  } finally {
    if (backup) fs.rmSync(backup, { recursive: true, force: true });
  }
  // what an older Forge left and could not be taken away, and a settings file that could not be written, fail the install,
  // after the driver runs: said, never hidden
  const gated = gateFactoryTimers(loaded, driverDir, D);
  say.push(...gated);
  left.push(...retired.problems, ...idle.problems, ...gated.problems);
  const undone = [...moved.problems];
  if (left.length || undone.length) {
    const parts = [left.length ? `these parts of an older Forge are still there: ${left.join("; ")}` : "", undone.length ? `this could not be done: ${undone.join("; ")}` : ""].filter(Boolean).join(", and ");
    throw new InstallStop(`${say.join(String.fromCharCode(10))}${String.fromCharCode(10)}The driver is installed and runs, but ${parts}. Run this install again, or ${left.length ? "turn them off" : "do it"} by hand.`);
  }
  return say;
}
