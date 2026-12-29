// node driver/test/steps/test-workspace-cleanup.mjs   (no network, no AI, no real git or gh)
// test cases: 31
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { testCase } from "../../../test/cases.mjs";
import { STEP, SETTINGS, run, pullRequestState, removeCopy } from "../../steps/workspace-cleanup.mjs";
import { findRecords } from "../../steps/workspaces/records.mjs";
import { decide, findCopies, hasGit, newestTouch, isUsed, namedByActiveRun, parseRuns, processPaths, DAY } from "../../steps/workspaces/sweep.mjs";
import { runCodex } from "../../../lib/holdout.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ws-clean-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));
const NOW = Date.parse("2026-12-08T12:00:00Z");

// A copy of the factory's: workspaces/<owner>/<repo>/worktrees/<name> with a file in it, last touched `days` ago.
// (a name may hold a slash: Archon names a copy after its branch). Its .git is a file, as in a real worktree.
function copy(home, project, name, days) {
  const dir = path.join(home, "workspaces", project, "worktrees", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "file.txt"), "work");
  fs.writeFileSync(path.join(dir, ".git"), `gitdir: ${path.join(home, "no-such-git-folder")}\n`);
  const t = new Date(NOW - days * DAY);
  for (const f of ["file.txt", ".git"]) fs.utimesSync(path.join(dir, f), t, t);
  fs.utimesSync(dir, t, t);
  return dir;
}
function home(name) {
  const h = path.join(tmp, name);
  fs.mkdirSync(path.join(h, "workspaces", "acme", "app", "source"), { recursive: true });
  fs.writeFileSync(path.join(h, "workspaces", "acme", "app", "source", "README.md"), "the project's own clone");
  return h;
}

testCase("the decision: a merged or closed pull request, or three idle days, removes a copy; use, a run, or a fresh touch keeps it");
{
  const rules = { idleDays: 3, graceMinutes: 60 };
  const d = (c) => decide({ idleMs: 10 * DAY, ...c }, rules);
  assert.equal(d({ pr: "MERGED" }).remove, true, "merged");
  assert.equal(d({ pr: "CLOSED" }).remove, true, "closed");
  assert.equal(d({ pr: "OPEN" }).remove, true, "idle for ten days, even with its pull request open");
  assert.equal(d({}).remove, true, "idle, no pull request known");
  assert.equal(decide({ idleMs: 2 * DAY, pr: "OPEN" }, rules).remove, false, "open and touched two days ago");
  assert.equal(decide({ idleMs: 2 * DAY }, rules).remove, false, "unknown pull request, two days");
  assert.equal(decide({ idleMs: 3 * DAY }, rules).remove, true, "exactly three days");
  assert.equal(d({ pr: "MERGED", inUse: true }).remove, false, "merged but a process is using it");
  assert.equal(d({ pr: "CLOSED", activeRun: true }).remove, false, "closed but a run still names it");
  assert.equal(d({ inUse: true }).remove, false, "idle but in use");
  assert.equal(decide({ idleMs: 10 * 60000, pr: "MERGED" }, rules).remove, false, "merged but touched ten minutes ago");
  assert.equal(decide({ idleMs: 2 * 3600000, pr: "MERGED" }, rules).remove, false, "merged, but a follow-up may still come in the first hours");
  assert.equal(decide({ idleMs: 7 * 3600000, pr: "CLOSED" }, rules).remove, true, "closed and quiet for seven hours");
  assert.equal(decide({ idleMs: NaN, pr: "MERGED" }, rules).remove, false, "when it was touched is not known");
}

testCase("use is found by a process's folder or open file inside the copy, and a run by the copy's path in an active run");
{
  const c = path.join(tmp, "x", "worktrees", "feature");
  assert.equal(isUsed(c, [path.join(c, "src")]), true, "a process's folder inside");
  assert.equal(isUsed(c, [c]), true, "its folder is the copy");
  assert.equal(isUsed(c, [c + " (deleted)"]), true, "a deleted open file");
  assert.equal(isUsed(c, [c + "-other", path.join(tmp, "x")]), false, "a neighbour and a parent are not the copy");
  const runs = [{ id: "1", status: "paused", working_path: c }, { id: "2", status: "completed", working_path: path.join(tmp, "y") }];
  assert.equal(namedByActiveRun(runs, c), true, "a paused run names it");
  assert.equal(namedByActiveRun([{ id: "3", state: "in_progress", working_path: c }], c), true, "a run whose status is not where or what was expected counts as going");
  assert.equal(namedByActiveRun([{ id: "4", status: "queued", working_path: c }], c), true, "a status that is new counts as going");
  assert.equal(namedByActiveRun(runs, path.join(tmp, "y")), false, "a finished run does not count");
  assert.deepEqual(parseRuns('log line\n{"runs":[{"id":"1"}]}\n'), [{ id: "1" }], "log lines before the JSON are skipped");
  assert.equal(parseRuns("not json"), null);
}

testCase("the sweep looks only at work copies: never the project's clone, its logs, a link, or a file");
{
  const h = home("only-copies");
  copy(h, "acme/app", "old", 9);
  fs.mkdirSync(path.join(h, "workspaces", "acme", "app", "logs"), { recursive: true });
  fs.mkdirSync(path.join(h, "workspaces", "acme", "app", "artifacts", "runs", "r1"), { recursive: true });
  fs.writeFileSync(path.join(h, "workspaces", "acme", "app", "worktrees", "a-file"), "x");
  fs.mkdirSync(path.join(h, "temp", "scratch-1"), { recursive: true });
  try { fs.symlinkSync(os.tmpdir(), path.join(h, "workspaces", "acme", "app", "worktrees", "a-link")); } catch { /* no links on this machine */ }
  const found = findCopies(h).map(c => path.relative(h, c.path).split(path.sep).join("/")).sort();
  assert.deepEqual(found, ["temp/scratch-1", "workspaces/acme/app/worktrees/old"]);
  assert.ok(newestTouch(path.join(h, "workspaces", "acme", "app", "worktrees", "old")) <= NOW - 9 * DAY + 1000, "the copy's age is that of what is in it");
}

// The system as the step sees it, standing in for Archon, git and gh. `commands` records what ran.
function system(h, { runs = [], used = [], pr = {}, commands = [] } = {}) {
  const real = (cmd, args) => {
    commands.push([cmd, ...args].join(" "));
    if (cmd === "rm") { for (const t of args.slice(args.indexOf("--") + 1)) fs.rmSync(t, { recursive: true, force: true }); return { status: 0, stdout: "", stderr: "" }; }
    if (cmd === "rmdir") { try { fs.rmdirSync(args[args.length - 1]); return { status: 0, stdout: "", stderr: "" }; } catch { return { status: 1, stdout: "", stderr: "not empty" }; } }
    if (cmd === "git" && args.includes("--abbrev-ref")) return { status: 0, stdout: `${path.basename(args[1])}\n`, stderr: "" };
    if (cmd === "git" && args.includes("rev-parse")) return { status: 0, stdout: "abc123\n", stderr: "" };
    if (cmd === "gh") { const branch = args[args.indexOf("--head") + 1]; return pr[branch] ? { status: 0, stdout: JSON.stringify([{ state: pr[branch], headRefOid: "abc123" }]), stderr: "" } : { status: 0, stdout: "[]", stderr: "" }; }
    return { status: 0, stdout: "", stderr: "" };
  };
  return {
    run: real,
    sh: line => {
      commands.push(`archon ${line.replace(/'/g, "").replace(/^.*?cli\.ts --cwd \S+ /, "")}`);
      if (line.includes("workflow")) return runs === null ? { status: 1, stdout: "", stderr: "boom" } : { status: 0, stdout: JSON.stringify({ runs }), stderr: "" };
      return { status: 0, stdout: "Cleanup complete: 2 cleaned, 1 skipped, 0 failed\n", stderr: "" };
    },
    procPaths: () => used, now: () => NOW, fs, size: () => 1e9,
  };
}
const settingsFor = h => {
  const cli = path.join(path.dirname(h), `${path.basename(h)}-archon`, "packages", "cli", "src", "cli.ts");
  fs.mkdirSync(path.dirname(cli), { recursive: true }); fs.writeFileSync(cli, "");
  return { server: { factory_user: "factory", factory_home: path.dirname(h) }, steps: { "workspace-cleanup": { archon_home: h, archon_cli: cli, idle_days: 3 } } };
};

testCase("a run removes what is finished and keeps what is in use, named by a run, fresh or its pull request open");
{
  const h = home("run-all"), commands = [];
  const idle = copy(h, "acme/app", "idle-5-days", 5);
  const merged = copy(h, "acme/app", "merged-1-day", 1);
  const closed = copy(h, "acme/app", "closed-1-day", 1);
  const open = copy(h, "acme/app", "open-1-day", 1);
  const fresh = copy(h, "acme/app", "fresh", 0);
  const inUse = copy(h, "acme/app", "in-use", 8);
  const waiting = copy(h, "acme/app", "waiting-run", 8);
  const sys = system(h, { commands, used: [path.join(inUse, "src")], runs: [{ id: "r", status: "paused", working_path: waiting }], pr: { "merged-1-day": "MERGED", "closed-1-day": "CLOSED", "open-1-day": "OPEN" } });
  const r = await run({ settings: settingsFor(h), deps: sys });
  assert.equal(r.ok, true, r.summary);
  const left = fs.readdirSync(path.join(h, "workspaces", "acme", "app", "worktrees")).sort();
  assert.deepEqual(left, ["fresh", "in-use", "open-1-day", "waiting-run"]);
  assert.ok(!fs.existsSync(idle) && !fs.existsSync(merged) && !fs.existsSync(closed));
  assert.ok(fs.existsSync(path.join(h, "workspaces", "acme", "app", "source", "README.md")), "the project's clone stays");
  assert.match(r.summary, /removed 3 leftover work copies \(3\.0 GB\), kept 4/);
  assert.match(r.summary, /Archon: Cleanup complete: 2 cleaned/);
  const archon = commands.filter(c => c.startsWith("archon"));
  assert.match(archon[0], /isolation cleanup --merged --include-closed/);
  assert.ok(!archon.some(c => /isolation cleanup \d/.test(c)), "Archon's idle cleanup (which deletes the branch) is not called");
  assert.equal(archon.filter(c => /isolation cleanup/.test(c)).length, 1, "only the merged cleanup");
  assert.ok(archon.some(c => /workflow status --all --json/.test(c)), "the runs were read before anything was swept");
  assert.ok(archon[archon.length - 1].includes("isolation list"), "Archon forgets the removed copies last");
}

testCase("when the factory's runs cannot be read, the sweep removes nothing and says so");
{
  const h = home("no-runs"), old = copy(h, "acme/app", "old", 20);
  const r = await run({ settings: settingsFor(h), deps: system(h, { runs: null }) });
  assert.equal(r.ok, false);
  assert.ok(fs.existsSync(old), "an old copy stays when a waiting run could own it");
  assert.match(r.summary, /runs could not be read/);
}

testCase("a dry run changes nothing and says what it would remove");
{
  const h = home("dry"), old = copy(h, "acme/app", "old", 20), commands = [];
  const r = await run({ settings: settingsFor(h), dry: true, deps: system(h, { commands }) });
  assert.equal(r.ok, true, r.summary);
  assert.ok(fs.existsSync(old));
  assert.match(r.summary, /would remove .*old \(nothing touched it for 3 days\)/);
  assert.ok(!commands.some(c => /cleanup|rm /.test(c)), "no cleanup and no removal ran");
}

testCase("the step declares itself, names no one, and a folder that is not there is nothing to clean");
{
  assert.equal(STEP.name, "workspace-cleanup"); assert.equal(STEP.inRound, false);
  assert.ok(SETTINGS.every(s => s.key && s.meaning && "required" in s && (s.required || "default" in s)));
  const r = await run({ settings: { server: { factory_home: path.join(tmp, "nobody") }, steps: {} }, deps: {} });
  assert.deepEqual([r.ok, /nothing to clean/.test(r.summary)], [true, true]);
  const bad = await run({ settings: { server: { factory_home: tmp }, steps: { "workspace-cleanup": { idle_days: 0 } } }, deps: {} });
  assert.equal(bad.ok, false, "zero idle days would remove a copy in use a moment ago");
  assert.ok(!/MichaelZelbel|\/home\/godspeed-forge|mc-vps|AX41/.test(fs.readFileSync(path.join(here, "../../steps/workspace-cleanup.mjs"), "utf8")));
}

testCase("a temporary folder is removed when its process fails or is killed, and when the hidden tests' coding agent cannot start");
{
  // a process that makes a temporary folder through mkdtemp and then throws leaves nothing behind (test/offline/temp-cleanup.mjs)
  const hook = path.join(here, "../../../test/offline/temp-cleanup.mjs");
  const out = path.join(tmp, "made.txt");
  const code = `const fs=require("fs");const d=fs.mkdtempSync(require("path").join(require("os").tmpdir(),"leak-probe-"));fs.writeFileSync(${JSON.stringify(out)},d);throw new Error("a failing test")`;
  const p = spawnSync(process.execPath, ["--import", pathToFileURL(hook).href, "-e", code], { encoding: "utf8" });
  assert.notEqual(p.status, 0);
  assert.equal(fs.existsSync(fs.readFileSync(out, "utf8")), false, "the folder of a failed process is gone");
  // the holdout run's folder is removed when the agent cannot be started, by a thrown error or by an error event
  const folders = () => fs.readdirSync(os.tmpdir()).filter(n => n.startsWith("forge-holdout-"));
  const before = folders();
  const thrown = await runCodex({ bin: "x", cwd: tmp, prompt: "p", timeoutMs: 1000, spawnFn: () => { throw new Error("no such program"); } });
  assert.equal(thrown.code, 127);
  const { EventEmitter } = await import("node:events");
  const failing = await runCodex({ bin: "x", cwd: tmp, prompt: "p", timeoutMs: 1000, spawnFn: () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.stdin = { end() { setImmediate(() => c.emit("error", new Error("spawn x ENOENT"))); } }; c.kill = () => {}; return c; } });
  assert.equal(failing.code, 127);
  assert.deepEqual(folders(), before, "no forge-holdout folder is left");
}

testCase("the sweep refuses where it cannot see: unreadable running programs, a copy too big to look at whole, a pull request that is not the copy's");
{
  const h = home("fail-closed"), old = copy(h, "acme/app", "old", 20);
  const blind = system(h, {}); blind.procPaths = () => { throw new Error("the list of running programs (/proc) cannot be read here"); };
  const r = await run({ settings: settingsFor(h), deps: blind });
  assert.equal(r.ok, false); assert.ok(fs.existsSync(old), "nothing is removed when the running programs cannot be looked at");
  assert.throws(() => processPaths(path.join(tmp, "no-proc")), /cannot be read/, "no /proc at all is a refusal, not an empty list");
  // a copy with more entries than may be looked at is "not known", which is always kept
  const big = copy(h, "acme/app", "big", 20);
  for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(big, `f${i}`), "x");
  const unknown = newestTouch(big, fs, { limit: 3 });
  assert.ok(Number.isNaN(unknown), "a truncated look says nothing is known");
  assert.equal(decide({ idleMs: NOW - unknown }, {}).remove, false);
  // a pull request counts only when it is the copy's own, and an open one beats a merged one of the same branch name
  const D = list => ({ run: (cmd, args) => cmd === "gh" ? { status: 0, stdout: JSON.stringify(list), stderr: "" } : { status: 0, stdout: args.includes("--abbrev-ref") ? "feature\n" : "abc123\n", stderr: "" } });
  const c = { kind: "worktree", project: "acme/app", path: big };
  assert.equal(pullRequestState(D([{ state: "MERGED", headRefOid: "abc123" }, { state: "OPEN", headRefOid: "zzz" }]), c), "OPEN");
  assert.equal(pullRequestState(D([{ state: "MERGED", headRefOid: "older" }]), c), null, "a merged pull request of another commit says nothing about this copy");
  assert.equal(pullRequestState(D([{ state: "CLOSED", headRefOid: "abc123" }]), c), "CLOSED");
  // removal refuses what is not a work copy of Archon's, whatever it is called
  const stray = path.join(h, "workspaces", "acme", "app", "source");
  assert.equal(removeCopy({ fs, run: () => ({ status: 0 }) }, h, { kind: "worktree", path: stray, source: "" }).ok, false);
  assert.ok(fs.existsSync(stray), "the project's own clone is still there");
}

testCase("the factory's work copies are there but Archon's command is not: said, never a quiet success; and a relative folder is never swept");
{
  const h = home("no-cli");
  copy(h, "acme/app", "old", 20);
  const r = await run({ settings: { server: { factory_user: "factory", factory_home: path.dirname(h) }, steps: { "workspace-cleanup": { archon_home: h } } }, deps: system(h, {}) });
  assert.equal(r.ok, false); assert.match(r.summary, /Archon's command was not found/);
  const relative = await run({ settings: { steps: { "workspace-cleanup": { archon_home: "relative/.archon" } } }, deps: {} });
  assert.equal(relative.ok, false, "a relative folder is never swept");
}

// ---- real git: a project's clone with real worktrees, the way Archon makes them ----
const gitIn = (cwd, ...args) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "commit.gpgsign=false", "-C", cwd, ...args], { encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
function realHome(name) {
  const h = path.join(tmp, name), source = path.join(h, "workspaces", "acme", "app", "source");
  fs.mkdirSync(source, { recursive: true });
  gitIn(source, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(source, "README.md"), "the project\n");
  gitIn(source, "add", "."); gitIn(source, "commit", "-q", "-m", "first");
  return h;
}
const ageAll = (p, t) => { if (fs.lstatSync(p).isDirectory()) for (const n of fs.readdirSync(p)) ageAll(path.join(p, n), t); fs.utimesSync(p, t, t); };
// A real worktree at worktrees/<rel> on a branch of the same name, last touched `days` ago. what: "changed" (a tracked file
// differs), "untracked" (a new file), "committed" (a commit, nothing else), "unreadable" (its git folder is gone).
function wt(h, rel, days, what) {
  const source = path.join(h, "workspaces", "acme", "app", "source"), dir = path.join(h, "workspaces", "acme", "app", "worktrees", rel);
  gitIn(source, "worktree", "add", "-q", "-b", rel, dir);
  if (what === "changed") fs.writeFileSync(path.join(dir, "README.md"), "changed\n");
  if (what === "untracked") fs.writeFileSync(path.join(dir, "new.txt"), "new\n");
  if (what === "committed") { fs.writeFileSync(path.join(dir, "done.txt"), "done\n"); gitIn(dir, "add", "."); gitIn(dir, "commit", "-q", "-m", "work"); }
  const gitdir = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(path.join(dir, ".git"), "utf8"))[1].trim();
  const t = new Date(NOW - days * DAY);
  ageAll(dir, t); ageAll(gitdir, t);
  if (what === "unreadable") fs.rmSync(gitdir, { recursive: true, force: true });
  return dir;
}
// the stand-in system, but git is the real one (and a pull request's head is the branch's real commit)
function realSystem(h, o = {}) {
  const source = path.join(h, "workspaces", "acme", "app", "source"), sys = system(h, o);
  const mock = sys.run;
  sys.run = (cmd, args, opts) => {
    if (cmd === "gh" && args.includes("--head")) {
      const branch = args[args.indexOf("--head") + 1], state = (o.pr || {})[branch];
      o.commands?.push(["gh", ...args].join(" "));
      return { status: 0, stdout: state ? JSON.stringify([{ state, headRefOid: gitIn(source, "rev-parse", branch) }]) : "[]", stderr: "" };
    }
    if (cmd !== "git") return mock(cmd, args, opts);
    o.commands?.push(["git", ...args].join(" "));
    const r = spawnSync("git", args, { encoding: "utf8" });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  return sys;
}
const trees = h => path.join(h, "workspaces", "acme", "app", "worktrees");
const listing = (h) => { const out = []; const walk = (d, rel) => { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); if (fs.lstatSync(p).isDirectory() && !fs.lstatSync(p).isSymbolicLink()) { if (fs.existsSync(path.join(p, ".git"))) out.push(`${rel}${n}`); else { out.push(`${rel}${n}/`); walk(p, `${rel}${n}/`); } } else out.push(`${rel}${n}`); } }; walk(trees(h), ""); return out.sort(); };

testCase("a copy one folder deeper, a copy directly in worktrees, and a folder that is no copy: both copies go, the empty holding folder goes, the other folder stays");
{
  const h = realHome("deeper"), commands = [];
  wt(h, "archon/task-a", 5); wt(h, "archon/task-b", 5); wt(h, "archon-manager-1796161812329", 5);
  fs.mkdirSync(path.join(trees(h), "artifacts", "runs", "r1"), { recursive: true });
  fs.writeFileSync(path.join(trees(h), "artifacts", "runs", "r1", "log.txt"), "an old log");
  ageAll(path.join(trees(h), "artifacts"), new Date(NOW - 20 * DAY));
  const found = findCopies(h).map(c => c.name).sort();
  assert.deepEqual(found, ["archon-manager-1796161812329", "archon/task-a", "archon/task-b"], "copies at either depth are found; artifacts is not one");
  assert.ok(findCopies(h).every(c => c.project === "acme/app" && c.source.endsWith(path.join("app", "source"))));
  const r = await run({ settings: settingsFor(h), deps: realSystem(h, { commands }) });
  assert.equal(r.ok, true, r.summary);
  assert.match(r.summary, /removed 3 leftover work copies/);
  assert.deepEqual(listing(h), ["artifacts/", "artifacts/runs/", "artifacts/runs/r1/", "artifacts/runs/r1/log.txt"], "only the folder that is no copy is left, the empty `archon` folder went");
  assert.ok(!gitIn(path.join(h, "workspaces", "acme", "app", "source"), "worktree", "list").includes("task-a"), "git forgot the copy");
  assert.ok(commands.some(c => /^git -C .*worktree remove --force/.test(c)));
  assert.ok(!commands.some(c => /^rm .*artifacts/.test(c)));
  // the branches stay in the project's clone
  assert.ok(gitIn(path.join(h, "workspaces", "acme", "app", "source"), "branch", "--list", "archon/task-a").includes("archon/task-a"));
}

testCase("a copy in use or named by a run stays beside idle ones in the same holding folder; only the idle ones go");
{
  const h = realHome("shared-holder");
  const idle1 = wt(h, "archon/idle-1", 5), idle2 = wt(h, "archon/idle-2", 9), busy = wt(h, "archon/in-use", 8), named = wt(h, "archon/in-a-run", 8);
  const r = await run({ settings: settingsFor(h), deps: realSystem(h, { used: [path.join(busy, "src")], runs: [{ id: "r", status: "paused", working_path: named }] }) });
  assert.equal(r.ok, true, r.summary);
  assert.ok(!fs.existsSync(idle1) && !fs.existsSync(idle2));
  assert.deepEqual(listing(h), ["archon/", "archon/in-a-run", "archon/in-use"], "the holding folder is not empty, so it stays");
}

testCase("a copy with changes in no commit (changed or new file) is kept at 5 days and removed at 31; commits alone and a merged pull request do not keep it");
{
  const h = realHome("unsaved"), commands = [];
  wt(h, "archon/changed-5", 5, "changed"); wt(h, "archon/changed-31", 31, "changed");
  wt(h, "archon/untracked-5", 5, "untracked"); wt(h, "archon/untracked-31", 31, "untracked");
  wt(h, "archon/committed-5", 5, "committed"); wt(h, "archon/clean-5", 5);
  wt(h, "archon/changed-merged", 5, "changed"); wt(h, "archon/changed-open", 5, "changed");
  wt(h, "archon/changed-fresh", 0, "changed"); wt(h, "archon/clean-fresh", 0);
  const r = await run({ settings: settingsFor(h), deps: realSystem(h, { commands, pr: { "archon/changed-merged": "MERGED", "archon/changed-open": "OPEN" } }) });
  assert.equal(r.ok, true, r.summary);
  assert.deepEqual(listing(h), ["archon/", "archon/changed-5", "archon/changed-fresh", "archon/changed-open", "archon/clean-fresh", "archon/untracked-5"]);
  // git is asked about unsaved changes only where the answer could change the decision: not for a fresh copy, nor one idle for 31 days
  const asked = commands.filter(c => /--porcelain/.test(c)).map(c => c.split(" ")[2]);
  const names = asked.map(a => path.basename(a)).sort();
  assert.deepEqual(names, ["changed-5", "changed-merged", "changed-open", "clean-5", "committed-5", "untracked-5"], "git status ran for the copies idle between 3 and 30 days only");
}

testCase("a copy whose git state cannot be read is kept at 5 days and removed at 31");
{
  const h = realHome("unreadable");
  const five = wt(h, "archon/broken-5", 5, "unreadable"), thirtyOne = wt(h, "archon/broken-31", 31, "unreadable");
  const r = await run({ settings: settingsFor(h), deps: realSystem(h) });
  assert.equal(r.ok, true, r.summary);
  assert.ok(fs.existsSync(five), "kept: nobody can say whether it holds unsaved work");
  assert.ok(!fs.existsSync(thirtyOne), "gone after 30 days");
}

testCase("a link inside worktrees is never followed or removed, also a link to a folder that holds a copy");
{
  const h = realHome("links"), outside = path.join(tmp, "outside-of-archon");
  fs.mkdirSync(path.join(outside, "someones-project"), { recursive: true });
  fs.writeFileSync(path.join(outside, "someones-project", ".git"), "gitdir: x\n");
  fs.writeFileSync(path.join(outside, "someones-project", "file.txt"), "mine");
  ageAll(outside, new Date(NOW - 40 * DAY));
  const old = wt(h, "archon/old", 5);
  let linked = false;
  try { fs.symlinkSync(outside, path.join(trees(h), "a-link"), "junction"); fs.symlinkSync(path.join(outside, "someones-project"), path.join(trees(h), "archon", "a-copy-link"), "junction"); linked = true; } catch { /* no links on this machine */ }
  const found = findCopies(h).map(c => c.name);
  assert.deepEqual(found, ["archon/old"], "a link is not looked into and not a copy");
  const r = await run({ settings: settingsFor(h), deps: realSystem(h) });
  assert.equal(r.ok, true, r.summary);
  assert.ok(!fs.existsSync(old));
  assert.ok(fs.existsSync(path.join(outside, "someones-project", "file.txt")), "what the link points to is untouched");
  if (linked) assert.ok(fs.lstatSync(path.join(trees(h), "a-link")).isSymbolicLink(), "the link itself stays");
}

testCase("a dry run removes nothing and names each copy it would remove, at its real depth");
{
  const h = realHome("dry-deep"), commands = [];
  const a = wt(h, "archon/task-a", 5), b = wt(h, "archon-manager-1", 5), c = wt(h, "archon/changed", 5, "changed");
  const r = await run({ settings: settingsFor(h), dry: true, deps: realSystem(h, { commands }) });
  assert.equal(r.ok, true, r.summary);
  assert.ok([a, b, c].every(p => fs.existsSync(p)));
  assert.match(r.summary, /would remove .*task-a \(nothing touched it for 3 days\)/);
  assert.match(r.summary, /would remove .*archon-manager-1 /);
  assert.ok(!r.summary.includes("archon/changed (") && !/would remove .*changed/.test(r.summary), "the unsaved copy is not on the list");
  assert.match(r.summary, /would remove 2 leftover/);
  assert.ok(!commands.some(c => /cleanup|worktree remove|^rm /.test(c)));
}

testCase("the shape check: only a folder holding .git, 1 to 4 folders below worktrees, inside Archon's folder, can be removed");
{
  const h = home("shape");
  const D = { fs, run: (cmd, args) => { if (cmd === "rm") fs.rmSync(args[args.length - 1], { recursive: true, force: true }); return { status: 0 }; } };
  const deep = copy(h, "acme/app", "a/b/c/d", 9), tooDeep = copy(h, "acme/app", "x/b/c/d/e", 9);
  assert.deepEqual(findCopies(h).map(c => c.name), ["a/b/c/d"], "four folders deep is found, five is not");
  fs.mkdirSync(path.join(trees(h), "holder", "plain"), { recursive: true });
  const refuse = p => removeCopy(D, h, { kind: "worktree", path: p, source: "" });
  assert.equal(refuse(path.join(trees(h), "holder")).ok, false, "a holding folder");
  assert.equal(refuse(path.join(trees(h), "holder", "plain")).ok, false, "a folder without .git");
  assert.equal(refuse(trees(h)).ok, false, "worktrees itself");
  assert.equal(refuse(path.join(trees(h), "a", "b")).ok, false, "a folder above a copy");
  assert.equal(refuse(tooDeep).ok, false, "five folders deep");
  assert.equal(refuse(path.join(h, "workspaces", "acme", "app", "source")).ok, false, "the project's clone");
  const elsewhere = path.join(tmp, "elsewhere-copy"); fs.mkdirSync(elsewhere); fs.writeFileSync(path.join(elsewhere, ".git"), "x");
  assert.equal(refuse(elsewhere).ok, false, "a folder with .git outside Archon's folder");
  assert.ok(hasGit(deep) && fs.existsSync(tooDeep) && fs.existsSync(elsewhere) && fs.existsSync(path.join(trees(h), "holder", "plain")), "all of them still there");
  assert.equal(refuse(deep).ok, true, "a copy four folders deep");
  assert.ok(!fs.existsSync(path.join(trees(h), "a")), "its empty holding folders went with it");
  assert.ok(fs.existsSync(path.join(trees(h), "holder", "plain")), "a folder with no copy stays");
  // the unsaved days: the same kind of number as idle_days
  const bad = await run({ settings: { server: { factory_home: tmp }, steps: { "workspace-cleanup": { unsaved_days: 0 } } }, deps: {} });
  assert.equal(bad.ok, false);
  assert.ok(SETTINGS.some(s => s.key === "steps.workspace-cleanup.unsaved_days" && s.default === 30));
  assert.equal(decide({ idleMs: 10 * DAY, unsaved: true }, { idleDays: 3 }).remove, false);
  assert.equal(decide({ idleMs: 31 * DAY, unsaved: true }, { idleDays: 3 }).remove, true);
  assert.equal(decide({ idleMs: 10 * DAY, unsaved: true, pr: "MERGED" }, { idleDays: 3 }).remove, true);
}

testCase("an idle clean copy with a commit that was never pushed goes, and its branch with that commit stays in the project's clone; no branch is ever deleted");
{
  const h = realHome("keeps-branch"), commands = [], source = path.join(h, "workspaces", "acme", "app", "source");
  const dir = wt(h, "archon/unpushed", 5, "committed");
  const commit = gitIn(dir, "rev-parse", "HEAD");
  const r = await run({ settings: settingsFor(h), deps: realSystem(h, { commands }) });
  assert.equal(r.ok, true, r.summary);
  assert.ok(!fs.existsSync(dir), "the copy went");
  assert.equal(gitIn(source, "rev-parse", "archon/unpushed"), commit, "the branch is still there, at the commit that was never pushed");
  assert.equal(gitIn(source, "log", "-1", "--format=%s", "archon/unpushed"), "work");
  assert.ok(!commands.some(c => / branch /.test(c)), "no command deleted a branch");
  assert.ok(!commands.some(c => /isolation cleanup \d/.test(c)), "and the step no longer calls Archon's idle cleanup");
}

// ---- the records of finished runs: workspaces/<a>/<b>/artifacts/runs/<run id> ----
const runsDir = h => path.join(h, "workspaces", "acme", "app", "artifacts", "runs");
// A record last touched `days` ago, holding the files named (a path inside it -> its text).
function record(h, id, days, files) {
  const dir = path.join(runsDir(h), id);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); }
  ageAll(dir, new Date(NOW - days * DAY));
  return dir;
}
const filesOf = dir => { const out = []; const walk = (d, rel) => { for (const n of fs.readdirSync(d)) { const p = path.join(d, n), s = fs.lstatSync(p); if (s.isDirectory() && !s.isSymbolicLink()) { out.push(`${rel}${n}/`); walk(p, `${rel}${n}/`); } else out.push(`${rel}${n}`); } }; walk(dir, ""); return out.sort(); };
const treeSize = p => { let s; try { s = fs.lstatSync(p); } catch { return 0; } return s.isDirectory() && !s.isSymbolicLink() ? fs.readdirSync(p).reduce((a, n) => a + treeSize(path.join(p, n)), 0) : s.size; };
const recSystem = (h, o = {}) => { const sys = system(h, o); sys.size = treeSize; return sys; };
const bulky = { "report.md": "# what the run found\n", "notes/summary.txt": "short", "shot1.png": "x".repeat(5000), "shots/deep/shot2.png": "y".repeat(5000), "node_modules/pkg/README.md": "not a report", ".git/COMMIT_EDITMSG.txt": "not a report", "empty/inner/": null };
const make = (h, id, days, files = bulky) => { const f = { ...files }; const dirs = Object.keys(f).filter(k => f[k] === null); for (const d of dirs) delete f[d]; const dir = record(h, id, days, f); for (const d of dirs) { fs.mkdirSync(path.join(dir, d), { recursive: true }); ageAll(dir, new Date(NOW - days * DAY)); } return dir; };

testCase("an old finished record keeps only its reports; a .md in node_modules or .git, other files and empty folders go; the rest of artifacts, source and logs stay");
{
  const h = home("rec-thin"), commands = [];
  const old = make(h, "11111111-aaaa", 20);
  const other = path.join(h, "workspaces", "acme", "app", "artifacts", "keep-me.png"); fs.writeFileSync(other, "not a run record"); ageAll(path.dirname(other), new Date(NOW - 99 * DAY));
  const logs = path.join(h, "workspaces", "acme", "app", "logs"); fs.mkdirSync(logs, { recursive: true }); fs.writeFileSync(path.join(logs, "a.log"), "log");
  const sizeBefore = treeSize(old);
  const r = await run({ settings: settingsFor(h), deps: recSystem(h, { runs: [{ id: "11111111-aaaa", status: "completed" }], commands }) });
  assert.equal(r.ok, true, r.summary + " / " + r.error);
  assert.deepEqual(filesOf(old), ["notes/", "notes/summary.txt", "report.md"], "the reports stay with the folders leading to them, nothing else");
  assert.equal(fs.readFileSync(path.join(old, "report.md"), "utf8"), "# what the run found\n");
  assert.match(r.summary, /thinned 1 old run record \(0\.0 GB\)/);
  assert.ok(sizeBefore > 10000 && treeSize(old) < 100);
  assert.ok(fs.existsSync(other) && fs.existsSync(path.join(logs, "a.log")) && fs.existsSync(path.join(h, "workspaces", "acme", "app", "source", "README.md")), "nothing outside the record is touched");
  assert.ok(commands.filter(c => c.startsWith("rm ")).every(c => c.includes("--one-file-system")), "deletes never leave the file system");
  // a record without any report goes empty and its folder with it
  const bare = make(h, "22222222-bbbb", 20, { "a.png": "x", "b/c.log": "y" });
  const r2 = await run({ settings: settingsFor(h), deps: recSystem(h, { runs: [{ id: "22222222-bbbb", status: "failed" }, { id: "11111111-aaaa", status: "completed" }] }) });
  assert.equal(r2.ok, true, r2.summary + " | " + r2.error);
  assert.ok(!fs.existsSync(bare), "no report: the whole folder went");
  assert.match(r2.summary, /thinned 1 old run record/);
}

testCase("a thinned record is skipped cheaply and not reported again");
{
  const h = home("rec-twice"), sys = () => recSystem(h, { runs: [{ id: "33333333-cccc", status: "completed" }] });
  make(h, "33333333-cccc", 20);
  const first = await run({ settings: settingsFor(h), deps: sys() });
  assert.match(first.summary, /thinned 1 old run record/);
  const second = await run({ settings: settingsFor(h), deps: sys() });
  assert.equal(second.ok, true, second.summary);
  assert.match(second.summary, /thinned 0 old run records \(0\.0 GB\)/, "nothing to thin the second time");
  assert.deepEqual(filesOf(path.join(runsDir(h), "33333333-cccc")), ["notes/", "notes/summary.txt", "report.md"]);
}

testCase("a fresh record stays whole, and so does an old one with one single fresh file deep inside; a 14 day limit is the default and records_days changes it");
{
  const h = home("rec-fresh");
  const finished = ["fresh-0001", "deep-fresh-1", "thirteen-day", "fifteen-day"].map(id => ({ id, status: "completed" }));
  const fresh = make(h, "fresh-0001", 1);
  const deep = make(h, "deep-fresh-1", 40);
  fs.writeFileSync(path.join(deep, "shots", "deep", "late.png"), "z"); fs.utimesSync(path.join(deep, "shots", "deep", "late.png"), new Date(NOW - DAY), new Date(NOW - DAY));
  const thirteen = make(h, "thirteen-day", 13), fifteen = make(h, "fifteen-day", 15);
  const before = [fresh, deep, thirteen].map(filesOf);
  const r = await run({ settings: settingsFor(h), deps: recSystem(h, { runs: finished }) });
  assert.equal(r.ok, true, r.summary);
  assert.deepEqual([fresh, deep, thirteen].map(filesOf), before, "nothing in a record that has a young file is taken");
  assert.deepEqual(filesOf(fifteen), ["notes/", "notes/summary.txt", "report.md"], "fifteen days is old");
  assert.ok(SETTINGS.some(s => s.key === "steps.workspace-cleanup.records_days" && s.default === 14));
  const s7 = settingsFor(h); s7.steps["workspace-cleanup"].records_days = 7;
  await run({ settings: s7, deps: recSystem(h, { runs: finished }) });
  assert.deepEqual(filesOf(thirteen), ["notes/", "notes/summary.txt", "report.md"], "with 7 days, thirteen days is old");
  assert.deepEqual(filesOf(fresh), before[0], "one day still is not");
}

testCase("a record of an unfinished run, or one a running program uses, stays whole; a status nobody knows counts as unfinished");
{
  const h = home("rec-active");
  const running = make(h, "run-running-1", 40), paused = make(h, "run-paused-01", 40), named = make(h, "run-named-001", 40), used = make(h, "run-used-0001", 40), odd = make(h, "run-weird-001", 40);
  const before = filesOf(running);
  const runs = [
    { id: "run-running-1", status: "running" }, { id: "run-paused-01", status: "paused" },
    { id: "x", status: "queued", working_path: named }, { id: "run-used-0001", status: "completed" }, { id: "run-weird-001", state: "nobody-knows" },
  ];
  const r = await run({ settings: settingsFor(h), deps: recSystem(h, { runs, used: [path.join(used, "shots")] }) });
  assert.equal(r.ok, true, r.summary);
  for (const d of [running, paused, named, used, odd]) assert.deepEqual(filesOf(d), before, `${path.basename(d)} stays whole`);
  assert.match(r.summary, /thinned 0 old run records/);
}

testCase("without Archon's list of runs nothing is thinned");
{
  const h = home("rec-no-list"), dir = make(h, "44444444-dddd", 40), before = filesOf(dir);
  const r = await run({ settings: settingsFor(h), deps: recSystem(h, { runs: null }) });
  assert.equal(r.ok, false);
  assert.deepEqual(filesOf(dir), before);
  const blind = recSystem(h, { runs: [] }); blind.procPaths = () => { throw new Error("cannot look"); };
  assert.equal((await run({ settings: settingsFor(h), deps: blind })).ok, false);
  assert.deepEqual(filesOf(dir), before, "and not when the running programs cannot be looked at either");
}

testCase("a link in place of a run folder is ignored, and a link inside a record is removed but never followed");
{
  const h = home("rec-links"), outside = path.join(tmp, "rec-outside");
  fs.mkdirSync(path.join(outside, "inner"), { recursive: true }); fs.writeFileSync(path.join(outside, "inner", "mine.png"), "mine"); fs.writeFileSync(path.join(outside, "mine.md"), "mine");
  ageAll(outside, new Date(NOW - 90 * DAY));
  fs.mkdirSync(runsDir(h), { recursive: true });
  let linked = false;
  try { fs.symlinkSync(outside, path.join(runsDir(h), "linked-0001"), "junction"); linked = true; } catch { /* no links on this machine */ }
  const dir = make(h, "55555555-eeee", 40, { "report.md": "r", "a.png": "x" });
  try { fs.symlinkSync(outside, path.join(dir, "link-inside"), "junction"); const old = new Date(NOW - 40 * DAY); fs.lutimesSync(path.join(dir, "link-inside"), old, old); } catch { /* no links */ }
  assert.deepEqual(findRecords(h).map(x => x.name), ["55555555-eeee"], "a link is no record");
  const r = await run({ settings: settingsFor(h), deps: recSystem(h, { runs: [] }) });
  assert.equal(r.ok, true, r.summary);
  assert.ok(fs.existsSync(path.join(outside, "inner", "mine.png")) && fs.existsSync(path.join(outside, "mine.md")), "what a link points to is untouched");
  if (linked) assert.ok(fs.lstatSync(path.join(runsDir(h), "linked-0001")).isSymbolicLink());
  assert.deepEqual(filesOf(dir), ["report.md"], "the link inside is gone and the report stays");
}

testCase("records_days must be a number of days, 1 or more; a dry run says what it would thin and deletes nothing");
{
  for (const bad of [0, -3, "soon", NaN]) {
    const r = await run({ settings: { server: { factory_home: tmp }, steps: { "workspace-cleanup": { records_days: bad } } }, deps: {} });
    assert.equal(r.ok, false, `records_days ${bad}`); assert.match(r.error, /records_days/);
  }
  const h = home("rec-dry"), commands = [];
  const dirs = ["66666666-aaaa", "77777777-bbbb"].map(id => make(h, id, 30)), before = dirs.map(filesOf);
  const r = await run({ settings: settingsFor(h), dry: true, deps: recSystem(h, { runs: [], commands }) });
  assert.equal(r.ok, true, r.summary);
  assert.deepEqual(dirs.map(filesOf), before, "nothing was deleted");
  assert.match(r.summary, /would thin 2 old run records \(0\.0 GB\) \(workspaces[\\/]acme[\\/]app[\\/]artifacts[\\/]runs[\\/]66666666-aaaa/);
  assert.ok(!commands.some(c => /^(rm|chmod) /.test(c)));
}

testCase("the summary counts the gigabytes freed; a slow round stops when its time is up and the next round finishes; a read-only folder is made writable and tried again");
{
  const h = home("rec-budget");
  const ids = ["88888888-0001", "88888888-0002", "88888888-0003"].map(id => ({ id, status: "completed" }));
  const dirs = ids.map(x => make(h, x.id, 30));
  let clock = NOW;
  const slow = recSystem(h, { runs: ids });
  slow.now = () => clock;
  slow.run = (cmd, args) => { if (cmd === "rm") { clock += 20 * 60000; for (const t of args.slice(args.indexOf("--") + 1)) fs.rmSync(t, { recursive: true, force: true }); } return { status: 0, stdout: "", stderr: "" }; };
  slow.size = p => (/rec-budget/.test(p) ? treeSize(p) * 1e5 : 0);
  const first = await run({ settings: settingsFor(h), deps: slow });
  assert.equal(first.ok, true, first.summary);
  assert.match(first.summary, /thinned \d old run records? \([1-9]\d*\.\d GB\)/, "gigabytes are said");
  assert.match(first.summary, /time was up, \d more wait for the next round/);
  const thin = d => filesOf(d).join() === "notes/,notes/summary.txt,report.md";
  const done1 = dirs.filter(thin).length;
  assert.ok(done1 >= 1 && done1 < 3, `some but not all thinned in the first round (${done1})`);
  clock = NOW;
  const second = await run({ settings: settingsFor(h), deps: recSystem(h, { runs: ids }) });
  assert.ok(dirs.every(thin), "the next round finishes the rest");
  assert.ok(!/time was up/.test(second.summary));
  // a read-only folder: the first delete leaves it, so chmod runs and delete runs again
  const h2 = home("rec-readonly"), calls = [];
  const dir = make(h2, "99999999-ro", 30);
  const sys = recSystem(h2, { runs: [{ id: "99999999-ro", status: "completed" }] });
  let tries = 0;
  sys.run = (cmd, args) => { calls.push(cmd); if (cmd === "rm") { tries++; if (tries > 1) for (const t of args.slice(args.indexOf("--") + 1)) fs.rmSync(t, { recursive: true, force: true }); } return { status: 0, stdout: "", stderr: "" }; };
  const stuckRun = await run({ settings: settingsFor(h2), deps: sys });
  assert.equal(stuckRun.ok, true, stuckRun.summary);
  assert.ok(calls.includes("chmod"), "the folders were made writable");
  assert.deepEqual(filesOf(dir), ["notes/", "notes/summary.txt", "report.md"], "and the second try took them");
  // one that can never be removed is reported, not hidden
  const h3 = home("rec-stuck"), stuck = make(h3, "aaaaaaaa-stuck", 30), sys3 = recSystem(h3, { runs: [{ id: "aaaaaaaa-stuck", status: "completed" }] });
  sys3.run = () => ({ status: 0, stdout: "", stderr: "" });
  const never = await run({ settings: settingsFor(h3), deps: sys3 });
  assert.equal(never.ok, false);
  assert.match(never.summary, /1 could not be thinned/);
  assert.ok(fs.existsSync(path.join(stuck, "report.md")));
}

testCase("a record with no file at all is as old as its folders: one made just now stays, the same one with 15 day old folders goes");
{
  const h = home("rec-empty");
  const mk = (id, days) => { const dir = path.join(runsDir(h), id); fs.mkdirSync(path.join(dir, "sub", "deeper"), { recursive: true }); fs.mkdirSync(path.join(dir, "other"), { recursive: true }); const t = new Date(days === 0 ? Date.now() : NOW - days * DAY); for (const d of [path.join(dir, "sub", "deeper"), path.join(dir, "sub"), path.join(dir, "other"), dir]) fs.utimesSync(d, t, t); return dir; };
  const justNow = mk("newrun-0001", 0), old = mk("oldrun-0002", 15);
  // the run list was read before these runs began: neither is in it
  const r = await run({ settings: settingsFor(h), deps: recSystem(h, { runs: [] }) });
  assert.equal(r.ok, true, r.summary);
  assert.ok(fs.existsSync(path.join(justNow, "sub", "deeper")) && fs.existsSync(path.join(justNow, "other")), "a new empty record stays whole");
  assert.ok(!fs.existsSync(old), "the same with old folders goes");
  // as soon as there is any file, folder times do not count
  const withFile = make(h, "files-00003", 30, { "a.png": "x" });
  fs.utimesSync(withFile, new Date(NOW), new Date(NOW));
  const r2 = await run({ settings: settingsFor(h), deps: recSystem(h, { runs: [] }) });
  assert.equal(r2.ok, true, r2.summary);
  assert.ok(!fs.existsSync(withFile), "a fresh folder time does not keep a record whose files are old");
}

testCase("the retry for a read-only folder changes only real folders: no file, no link, nothing outside the record");
{
  const h = home("rec-chmod"), commands = [], target = path.join(tmp, "rec-chmod-target");
  fs.mkdirSync(target, { recursive: true }); fs.writeFileSync(path.join(target, "clone.txt"), "the project's clone");
  const dir = make(h, "bbbbbbbb-links", 30, { "report.md": "r", "locked/a.png": "x" });
  let linked = false;
  try { fs.symlinkSync(target, path.join(dir, "locked", "to-clone"), "junction"); linked = true; const o = new Date(NOW - 30 * DAY); fs.lutimesSync(path.join(dir, "locked", "to-clone"), o, o); } catch { /* no links on this machine */ }
  const sys = recSystem(h, { runs: [] });
  sys.run = (cmd, args) => { commands.push([cmd, ...args].join(" ")); return { status: 0, stdout: "", stderr: "" }; }; // nothing can be removed
  const r = await run({ settings: settingsFor(h), deps: sys });
  assert.equal(r.ok, false);
  const changers = commands.filter(c => /^(find|chmod) /.test(c));
  assert.ok(changers.some(c => /^find .* -type d -exec chmod u\+rwx/.test(c)), "folders are made writable through find, which does not follow links");
  assert.ok(!commands.some(c => /chmod (-\S*R|.* -R)/.test(c)), "no recursive chmod");
  assert.ok(!commands.some(c => c.includes(target)), "nothing is ever given the link's target");
  for (const c of commands.filter(c => /^chmod /.test(c))) for (const a of c.split(" ").slice(3)) assert.ok(a === dir || a.startsWith(dir + path.sep) || a.startsWith(runsDir(h)), `${c}: a folder inside the record`);
  assert.ok(!commands.some(c => /^chmod .*(\.png|report\.md|to-clone)/.test(c)), "no file and no link gets a new mode");
  assert.equal(fs.readFileSync(path.join(target, "clone.txt"), "utf8"), "the project's clone");
  if (linked) assert.ok(fs.existsSync(path.join(dir, "locked", "to-clone")));
}

testCase("the running programs are read once for a pass over many thinned records, and once more right before a record is thinned");
{
  const h = home("rec-procs");
  const ids = Array.from({ length: 30 }, (_, i) => `thin-${String(i).padStart(4, "0")}-id`);
  for (const id of ids) make(h, id, 30, { "report.md": "r" });
  let calls = 0;
  const sys = recSystem(h, { runs: ids.map(id => ({ id, status: "completed" })) });
  sys.procPaths = () => { calls++; return []; };
  const r = await run({ settings: settingsFor(h), deps: sys });
  assert.equal(r.ok, true, r.summary);
  // one look before the copies, one at the start of the records
  const base = calls;
  calls = 0;
  const again = await run({ settings: settingsFor(h), deps: sys });
  assert.equal(again.ok, true, again.summary);
  assert.equal(calls, base, "thirty thinned records add no look at all");
  assert.equal(base, 2, "one for the copies, one for the records");
  // a record that is really thinned gets its own fresh look
  const h2 = home("rec-procs-2"); make(h2, "needs-thin-01", 30); calls = 0;
  const sys2 = recSystem(h2, { runs: [{ id: "needs-thin-01", status: "completed" }] }); sys2.procPaths = () => { calls++; return []; };
  await run({ settings: settingsFor(h2), deps: sys2 });
  assert.equal(calls, 3, "and one more right before it is thinned");
}

testCase("every command that thins a record runs from Archon's folder, which the factory's account can enter, not from wherever the driver was started");
{
  const h = home("rec-cwd"), seen = [];
  make(h, "cccccccc-cwd", 30);
  const sys = recSystem(h, { runs: [] });
  sys.run = (cmd, args, o = {}) => { if (cmd === "rm" || cmd === "find" || cmd === "chmod") seen.push({ cmd, cwd: o.cwd }); return { status: 0, stdout: "", stderr: "" }; }; // nothing can be removed, so the retry runs too
  await run({ settings: settingsFor(h), deps: sys });
  assert.deepEqual([...new Set(seen.map(s => s.cmd))].sort(), ["chmod", "find", "rm"], "the delete and the whole retry ran");
  assert.ok(seen.every(s => s.cwd === fs.realpathSync(h)), "each was given Archon's folder as its working folder");
  // and the emptied record folder is removed by a command too, from the same folder
  const h2 = home("rec-cwd-2"), rmdirs = [], base = recSystem(h2, { runs: [] });
  make(h2, "eeeeeeee-cwd", 30, { "a.png": "x" });
  const inner = base.run;
  base.run = (cmd, args, o = {}) => { if (cmd === "rmdir") rmdirs.push(o.cwd); return inner(cmd, args, o); };
  await run({ settings: settingsFor(h2), deps: base });
  assert.deepEqual(rmdirs, [fs.realpathSync(h2)], "rmdir ran once, from Archon's folder");
  assert.ok(!fs.existsSync(path.join(runsDir(h2), "eeeeeeee-cwd")));
}

testCase("the slowest chunk of one record fits in the ten minutes kept for it: rm and find get 2 minutes each, chmod 1");
{
  const h = home("rec-times"), seen = [];
  make(h, "dddddddd-time", 30);
  const sys = recSystem(h, { runs: [] });
  sys.run = (cmd, args, o = {}) => { seen.push({ cmd, ms: o.timeoutMs }); return { status: 0, stdout: "", stderr: "" }; };
  await run({ settings: settingsFor(h), deps: sys });
  const worst = ["rm", "find", "chmod", "rm"].reduce((a, c, i) => a + seen.filter(s => s.cmd === c)[i === 3 ? 1 : 0].ms, 0);
  assert.ok(worst <= 7 * 60000, `the worst chunk takes ${worst / 60000} minutes`);
}
