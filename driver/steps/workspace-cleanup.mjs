// The workspace-cleanup step: the factory's finished work copies are removed, so the server's disk never fills with them.
// Archon (Cole Medin's factory runs on it) makes a work copy of the repository for every lap and never removes one on
// its own schedule. One run of this step, plain code with no AI, every three hours:
//   1. Archon's own cleanup of copies whose pull request is merged or closed, which is the one that knows its records:
//      `isolation cleanup --merged --include-closed`. Archon itself leaves a copy alone that a run can still claim, and
//      skips one with changes in no commit (`skip_merged_uncommitted_changes`, packages/core/src/services/cleanup-service.ts
//      in the pinned Archon). Its idle cleanup, `isolation cleanup <days>`, is NOT called: it removes the copy and then
//      deletes its branch with `git branch -D` (packages/isolation/src/providers/worktree.ts, destroy), so commits that
//      were never pushed would be lost. Idle copies are the sweep's job, which keeps the branch in the project's clone.
//   2. The Forge's sweep (workspaces/sweep.mjs) of what that left: a copy Archon's records do not list, or keep for a
//      reason that no longer holds. It removes a copy only when nothing uses it and no run of the factory names it,
//      and a run it cannot read stops the sweep (it never guesses). A copy is a folder holding `.git`, directly in
//      worktrees/ or up to four folders deeper (`archon/task-x`); other folders are only looked into. A copy with
//      changes in no commit, or whose git state cannot be read, is not removed for being idle before unsaved_days.
//   3. The records of finished runs (workspaces/<a>/<b>/artifacts/runs/<run id>, workspaces/records.mjs): once nothing in a
//      record changed for records_days and its run is finished, everything in it goes except the written reports (.md and
//      .txt files outside node_modules and .git). A record of a run that is not finished, or one something is using, stays
//      whole, and so does one whose age cannot be told. The step stops cleanly when its time is up and carries on in the
//      next round.
//   4. `isolation list`, which makes Archon forget the copies that are gone.
// Beyond the work copies and the records, nothing of Archon's is touched: the project's own clone (`source`), the rest of
// its artifacts, its logs and its state stay.
import fs from "node:fs";
import path from "node:path";
import { runAs, shellAs } from "./owner/run.mjs";
import { findRecords, scanRecord, planThinning, recordHasActiveRun } from "./workspaces/records.mjs";
import { DEFAULTS, MAX_DEPTH, MINUTE, DAY, decide, findCopies, hasGit, newestTouch, processPaths, isUsed, namedByActiveRun, parseRuns, inside } from "./workspaces/sweep.mjs";

export const STEP = { name: "workspace-cleanup", everyMinutes: 180, maxMinutes: 40, inRound: false, forOwner: "the clean-up of the factory's finished work copies" };
export const SETTINGS = [
  { key: "steps.workspace-cleanup.idle_days", required: false, default: DEFAULTS.idleDays, meaning: "a work copy nothing touched for this many days is removed (one whose pull request is merged or closed goes sooner)" },
  { key: "steps.workspace-cleanup.unsaved_days", required: false, default: DEFAULTS.unsavedDays, meaning: "a work copy with changes that are in no commit, or whose git state cannot be read, is removed for being idle only after this many days (a merged or closed pull request still removes it sooner)" },
  { key: "steps.workspace-cleanup.records_days", required: false, default: DEFAULTS.recordsDays, meaning: "the record of a finished run (screenshots, logs, test copies) that nothing changed in for this many days is thinned to its written reports (.md and .txt files)" },
  { key: "steps.workspace-cleanup.archon_home", required: false, default: "<server.factory_home>/.archon", meaning: "Archon's own folder of the factory's account, where its work copies are" },
  { key: "steps.workspace-cleanup.archon_cli", required: false, default: "the newest <server.factory_home>/.cache/factory/archon/*/packages/cli/src/cli.ts", meaning: "the Archon command the factory runs on, used to ask it which runs are active and to run its own cleanup" },
  { key: "steps.workspace-cleanup.bun", required: false, default: "bun", meaning: "the program that runs that command, as the factory's account" },
];

const dig = (o, key) => key.split(".").reduce((a, k) => (a == null ? undefined : a[k]), o);
const sq = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
const gb = bytes => (bytes / 1e9).toFixed(1);

// The newest pinned Archon the Forge installed for the factory's account.
export function findArchonCli(settings, fsx = fs) {
  const set = dig(settings, "steps.workspace-cleanup.archon_cli");
  if (set) return fsx.existsSync(set) ? set : null;
  const home = dig(settings, "server.factory_home") || (dig(settings, "server.factory_user") ? `/home/${dig(settings, "server.factory_user")}` : "");
  const cache = path.join(home, ".cache", "factory", "archon");
  let found = [];
  try {
    found = fsx.readdirSync(cache).map(n => path.join(cache, n, "packages", "cli", "src", "cli.ts")).filter(f => fsx.existsSync(f))
      .map(f => ({ f, t: fsx.statSync(f).mtimeMs })).sort((a, b) => b.t - a.t);
  } catch { /* no cache */ }
  return found.length ? found[0].f : null;
}

// Archon's folder of sources is three folders above its command: <root>/packages/cli/src/cli.ts. null when the path is another shape.
export const archonRoot = cli => (/[\\/]packages[\\/]cli[\\/]src[\\/]cli\.ts$/.test(cli) ? path.dirname(path.dirname(path.dirname(path.dirname(cli)))) : null);

// The ways a copy goes, kept apart so a test can stand in for the system.
export function systemDeps(settings) {
  return {
    sh: (line, o = {}) => shellAs(settings, line, { timeoutMs: 20 * 60000, ...o }),
    run: (cmd, args, o = {}) => runAs(settings, cmd, args, { timeoutMs: 10 * 60000, ...o }),
    procPaths: () => processPaths(),
    size: p => { const r = runAs(settings, "du", ["-sb", "--", p], { timeoutMs: 120000 }); return r.status === 0 ? Number(r.stdout.split(/\s/)[0]) || 0 : 0; },
    now: () => Date.now(),
    fs,
  };
}

// The pull request of a copy's branch, as a careful reader would say it: "OPEN" when any pull request of that branch
// is open; "MERGED" or "CLOSED" only for one whose last commit is the copy's own; otherwise null (not known).
export function pullRequestState(D, copy) {
  if (copy.kind !== "worktree" || !/^[^_/-][^/]*\/[^/]+$/.test(copy.project)) return null;
  const head = D.run("git", ["-C", copy.path, "rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = head.status === 0 ? head.stdout.trim() : "";
  const sha = D.run("git", ["-C", copy.path, "rev-parse", "HEAD"]);
  const commit = sha.status === 0 ? sha.stdout.trim() : "";
  if (!branch || branch === "HEAD" || !commit) return null;
  const r = D.run("gh", ["pr", "list", "--repo", copy.project, "--head", branch, "--state", "all", "--json", "state,headRefOid", "--limit", "30"], { timeoutMs: 60000 });
  if (r.status !== 0) return null;
  let list; try { list = JSON.parse(r.stdout); } catch { return null; }
  if (!Array.isArray(list)) return null;
  if (list.some(p => p && p.state === "OPEN")) return "OPEN";
  const own = list.find(p => p && p.headRefOid === commit && (p.state === "MERGED" || p.state === "CLOSED"));
  return own ? own.state : null;
}

// Whether a copy has changes that are in no commit (a changed or new file), asked of git as the factory's account.
// "clean", "unsaved", or "unknown" when git cannot say. --no-optional-locks keeps git from rewriting the index, which
// would make the copy look touched just now.
export function unsavedState(D, copy) {
  const r = D.run("git", ["-C", copy.path, "--no-optional-locks", "status", "--porcelain"], { timeoutMs: 120000 });
  if (r.status !== 0) return "unknown";
  return String(r.stdout).trim() ? "unsaved" : "clean";
}

// Takes one copy away. The copy must be a folder of the one shape findCopies makes inside Archon's own folder (a folder
// holding `.git` one to MAX_DEPTH folders below worktrees/); a git worktree is removed through git (its clone forgets
// it), and what is left is deleted by the factory's account. A folder that only held copies is then removed if it is
// empty (rmdir, never a recursive delete).
export function removeCopy(D, archonHome, copy) {
  const home = D.fs.realpathSync(archonHome);
  const real = D.fs.realpathSync(copy.path);
  const parts = path.relative(home, real).split(path.sep);
  const fits = copy.kind === "worktree" ? parts[0] === "workspaces" && parts[3] === "worktrees" && parts.length >= 5 && parts.length <= 4 + MAX_DEPTH && hasGit(real, D.fs)
    : copy.kind === "scratch" ? parts[0] === "temp" && parts.length === 2 : false;
  if (!fits || parts.some(x => !x || x === "..")) return { ok: false, error: "it is not a work copy of Archon's" };
  if (copy.kind === "worktree" && D.fs.existsSync(copy.source)) D.run("git", ["-C", copy.source, "worktree", "remove", "--force", copy.path], { timeoutMs: 300000 });
  if (D.fs.existsSync(copy.path)) D.run("rm", ["-rf", "--one-file-system", "--", copy.path], { timeoutMs: 600000 });
  if (copy.kind === "worktree" && D.fs.existsSync(copy.source)) D.run("git", ["-C", copy.source, "worktree", "prune"], { timeoutMs: 120000 });
  if (D.fs.existsSync(copy.path)) return { ok: false, error: "it could not be removed" };
  if (copy.kind === "worktree") {
    // the folders between the copy and worktrees/ (the `archon` of `archon/task-x`) go when nothing is left in them
    const trees = path.join(home, ...parts.slice(0, 4));
    for (let dir = path.dirname(real); dir !== trees && inside(trees, dir); dir = path.dirname(dir)) {
      try { D.fs.rmdirSync(dir); } catch { break; }
    }
  }
  return { ok: true };
}

// Time the records get: the step may run maxMinutes, and Archon's own list afterwards needs a few.
export const RECORDS_BUDGET_MS = (STEP.maxMinutes - 10) * MINUTE;
const RM_CHUNK = 100;

// Thins one record: deletes what planThinning names, as the factory's account. The record must be a real folder of the one
// shape findRecords makes inside Archon's own folder. Read-only folders are made writable only when a first try failed.
// -> { ok, error? }
export function thinRecord(D, archonHome, rec, doomed, deadline) {
  const home = D.fs.realpathSync(archonHome);
  const real = D.fs.realpathSync(rec.path);
  const parts = path.relative(home, real).split(path.sep);
  if (real !== rec.path) return { ok: false, error: "it is not a record of Archon's" };
  if (!(parts.length === 6 && parts[0] === "workspaces" && parts[3] === "artifacts" && parts[4] === "runs") || parts.some(x => !x || x === "..")) return { ok: false, error: "it is not a record of Archon's" };
  if (doomed.some(d => d === real || !inside(real, d))) return { ok: false, error: "a path outside the record was named" };
  const left = list => list.filter(d => { try { D.fs.lstatSync(d); return true; } catch { return false; } });
  for (let i = 0; i < doomed.length; i += RM_CHUNK) {
    if (D.now() > deadline) return { ok: false, timeUp: true };
    const chunk = doomed.slice(i, i + RM_CHUNK);
    D.run("rm", ["-rf", "--one-file-system", "--", ...chunk], { cwd: home, timeoutMs: 120000 });
    let stuck = left(chunk);
    if (stuck.length) {
      // a read-only folder (or a folder with a read-only one in it) refuses: make the folders writable and try once more.
      // Only real folders: find does not follow links, and a file's mode is never changed (a node_modules file may be a hard
      // link into a cache shared with other projects). Never a folder outside the record.
      D.run("find", [...stuck, "-xdev", "-type", "d", "-exec", "chmod", "u+rwx", "{}", "+"], { cwd: home, timeoutMs: 120000 });
      const parents = [...new Set(stuck.map(d => path.dirname(d)))].filter(d => inside(real, d));
      if (parents.length) D.run("chmod", ["u+rwx", "--", ...parents], { cwd: home, timeoutMs: 60000 });
      D.run("rm", ["-rf", "--one-file-system", "--", ...stuck], { cwd: home, timeoutMs: 120000 });
      stuck = left(stuck);
      if (stuck.length) return { ok: false, error: `${stuck.length} file${stuck.length === 1 ? "" : "s"} could not be removed` };
    }
  }
  D.run("rmdir", ["--", real], { cwd: home, timeoutMs: 60000 }); // as the factory's account; a refusal (reports left) is no error
  return { ok: true };
}

// The pass over all records. Every record is looked at as cheaply as it can be: one with a young file is left after that
// file is found, one already thinned holds only reports and has nothing to take away. -> { said, failed, failures }
export function thinRecords(D, archonHome, { runs, recordsDays, dry, started, log }) {
  const stopAt = started + RECORDS_BUDGET_MS;
  const cutoffMs = D.now() - recordsDays * DAY;
  let thinned = 0, freed = 0, kept = 0, failed = 0, waiting = 0;
  const failures = [], would = [];
  const all = findRecords(archonHome, D.fs);
  // one look at the running programs for the cheap skip of a record in use; a fresh look comes only right before one is thinned
  let used = [];
  if (all.length) {
    try { used = D.procPaths(); } catch (e) { return { said: "the running programs could not be looked at, so the old run records waited", failed: 1, failures: [String(e && e.message).slice(0, 200)] }; }
  }
  for (let i = 0; i < all.length; i++) {
    const rec = all[i];
    if (D.now() > stopAt) { waiting = all.length - i; break; }
    try {
      if (recordHasActiveRun(runs, rec, namedByActiveRun) || isUsed(rec.path, used)) { kept++; continue; }
      const seen = scanRecord(rec.path, D.fs, { cutoffMs, deadline: stopAt, now: D.now });
      if (seen.state !== "old") { kept++; continue; }
      const doomed = planThinning(rec.path, seen.keepers, D.fs);
      if (!doomed.length) continue; // thinned before: nothing left to take, nothing to say
      const before = D.size ? D.size(rec.path) : 0;
      if (dry) { thinned++; freed += before; would.push(rec.path); continue; }
      // a run may have claimed it since the programs were last looked at: they are looked at again just before it goes
      if (isUsed(rec.path, D.procPaths())) { kept++; continue; }
      const r = thinRecord(D, archonHome, rec, doomed, stopAt);
      if (r.timeUp) { waiting = all.length - i; break; }
      if (!r.ok) { failed++; failures.push(`${rec.project}/${rec.name}: ${r.error}`); continue; }
      const after = D.size ? D.size(rec.path) : 0;
      thinned++; freed += Math.max(0, before - after);
      if (log) log(`thinned ${rec.path}`);
    } catch (e) { failed++; failures.push(`${rec.project}/${rec.name}: ${String(e && e.message).slice(0, 100)}`); }
  }
  if (!all.length) return { said: "", failed, failures };
  const list = dry && would.length ? ` (${would.slice(0, 5).map(p => path.relative(archonHome, p)).join(", ")}${would.length > 5 ? `, and ${would.length - 5} more` : ""})` : "";
  const said = `${dry ? "would thin" : "thinned"} ${thinned} old run record${thinned === 1 ? "" : "s"} (${gb(freed)} GB)${list}, kept ${kept}${waiting ? `; time was up, ${waiting} more wait for the next round` : ""}${failed ? `, ${failed} could not be thinned` : ""}`;
  return { said, failed, failures };
}

export async function run(ctx) {
  const settings = ctx.settings || {};
  const D = { ...systemDeps(settings), ...(ctx.deps || {}) };
  const setDays = dig(settings, "steps.workspace-cleanup.idle_days");
  const idleDays = setDays === undefined || setDays === null || setDays === "" ? DEFAULTS.idleDays : Number(setDays);
  if (!Number.isFinite(idleDays) || idleDays < 1) return { ok: false, summary: "the setting steps.workspace-cleanup.idle_days is not a number of days", error: "idle_days must be 1 or more" };
  const setUnsaved = dig(settings, "steps.workspace-cleanup.unsaved_days");
  const unsavedDays = setUnsaved === undefined || setUnsaved === null || setUnsaved === "" ? DEFAULTS.unsavedDays : Number(setUnsaved);
  if (!Number.isFinite(unsavedDays) || unsavedDays < 1) return { ok: false, summary: "the setting steps.workspace-cleanup.unsaved_days is not a number of days", error: "unsaved_days must be 1 or more" };
  const setRecords = dig(settings, "steps.workspace-cleanup.records_days");
  const recordsDays = setRecords === undefined || setRecords === null || setRecords === "" ? DEFAULTS.recordsDays : Number(setRecords);
  if (!Number.isFinite(recordsDays) || recordsDays < 1) return { ok: false, summary: "the setting steps.workspace-cleanup.records_days is not a number of days", error: "records_days must be 1 or more" };
  const factoryHome = dig(settings, "server.factory_home") || (dig(settings, "server.factory_user") ? `/home/${dig(settings, "server.factory_user")}` : "");
  const setHome = dig(settings, "steps.workspace-cleanup.archon_home") || (factoryHome ? path.join(factoryHome, ".archon") : "");
  if (!setHome || !path.isAbsolute(setHome)) return { ok: false, summary: "the factory's home folder is not known, so its work copies cannot be found", error: "server.factory_home is not set" };
  if (!D.fs.existsSync(path.join(setHome, "workspaces"))) return { ok: true, summary: "the factory has made no work copies here, so there is nothing to clean" };
  // the real folder: /proc names real paths, so every comparison below is made against the real one
  const archonHome = D.fs.realpathSync(setHome);
  const cli = findArchonCli(settings, D.fs);
  const root = cli ? archonRoot(cli) : null;
  if (!cli || !root) return { ok: false, summary: `the factory has work copies here, but Archon's command ${cli ? "is not where the Forge puts it" : "was not found"}, so nothing was cleaned`, error: "Archon's command was not found" };
  const bun = dig(settings, "steps.workspace-cleanup.bun") || "bun";
  const archon = (...args) => D.sh(`${sq(bun)} ${sq(cli)} --cwd ${sq(root)} ${args.map(sq).join(" ")}`);
  const said = [];
  const started = D.now();

  // 1. Archon's own cleanup
  if (!ctx.dry) {
    // never `isolation cleanup <days>`: it deletes the branch of the copy it removes (see the top of this file)
    for (const args of [["isolation", "cleanup", "--merged", "--include-closed"]]) {
      const r = archon(...args);
      const line = `${r.stdout}\n${r.stderr}`.split("\n").map(l => l.trim()).filter(l => /complete:/i.test(l)).pop();
      said.push(line ? `Archon: ${line}` : `Archon's ${args.slice(1).join(" ")} said nothing useful (exit ${r.status}${r.timedOut ? ", timed out" : ""})`);
    }
  }

  // 2. the sweep of what is left. Without Archon's list of runs, or a look at the running programs, it does nothing:
  //    it cannot tell a copy in use from one that is not.
  const status = archon("workflow", "status", "--all", "--json");
  const runs = status.status === 0 ? parseRuns(status.stdout) : null;
  if (!runs) { said.push("the factory's runs could not be read, so the sweep of leftover copies waited"); return { ok: false, summary: said.join("; "), error: "the factory's runs could not be read" }; }
  let used;
  try { used = D.procPaths(); } catch (e) { said.push("the running programs could not be looked at, so the sweep of leftover copies waited"); return { ok: false, summary: said.join("; "), error: String(e.message).slice(0, 200) }; }
  const rules = { idleDays, unsavedDays, graceMinutes: DEFAULTS.graceMinutes, prQuietMinutes: DEFAULTS.prQuietMinutes };
  const now = D.now();
  let removed = 0, freed = 0, kept = 0, failed = 0;
  const failures = [];
  for (const copy of findCopies(archonHome, D.fs)) {
    try {
      const touched = newestTouch(copy.path, D.fs);
      const base = { inUse: isUsed(copy.path, used), activeRun: namedByActiveRun(runs, copy.path), idleMs: now - touched };
      let verdict = decide(base, rules);
      const askable = !base.inUse && !base.activeRun && base.idleMs >= rules.graceMinutes * MINUTE;
      // git is asked about unsaved changes only when the idle rule alone would remove the copy before unsaved_days
      if (askable && verdict.remove && base.idleMs < unsavedDays * DAY) { base.unsaved = unsavedState(D, copy) !== "clean"; verdict = decide(base, rules); }
      // its pull request is asked only when that could change the answer (a copy that is in use or too fresh stays anyway)
      if (!verdict.remove && askable) verdict = decide({ ...base, pr: pullRequestState(D, copy) }, rules);
      if (!verdict.remove) { kept++; continue; }
      if (ctx.dry) { removed++; said.push(`would remove ${copy.path} (${verdict.why})`); continue; }
      // a run may have claimed it since the programs were last looked at: they are looked at again just before it goes
      if (isUsed(copy.path, D.procPaths())) { kept++; continue; }
      const size = D.size ? D.size(copy.path) : 0;
      const r = removeCopy(D, archonHome, copy);
      if (r.ok) { removed++; freed += size; if (ctx.log) ctx.log(`removed ${copy.path}: ${verdict.why}`); } else { failed++; failures.push(`${copy.name}: ${r.error}`); }
    } catch (e) { failed++; failures.push(`${copy.name}: ${String(e && e.message).slice(0, 100)}`); }
  }
  said.push(`${ctx.dry ? "would remove" : "removed"} ${removed} leftover work cop${removed === 1 ? "y" : "ies"}${freed ? ` (${gb(freed)} GB)` : ""}, kept ${kept}${failed ? `, ${failed} could not be removed` : ""}`);

  // 3. the records of finished runs
  const thin = thinRecords(D, archonHome, { runs, recordsDays, dry: !!ctx.dry, started, log: ctx.log });
  if (thin.said) said.push(thin.said);
  failed += thin.failed; failures.push(...thin.failures);

  // 4. Archon forgets the copies that are gone (its listing reconciles the ones missing from the disk)
  if (!ctx.dry && removed) archon("isolation", "list");
  return failed ? { ok: false, summary: said.join("; "), error: failures.slice(0, 3).join("; ") } : { ok: true, summary: said.join("; ") };
}
