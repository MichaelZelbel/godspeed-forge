// The workspace-cleanup step: the factory's finished work copies are removed, so the server's disk never fills with them.
// Archon (Cole Medin's factory runs on it) makes a work copy of the repository for every lap and never removes one on
// its own schedule. One run of this step, plain code with no AI, every three hours:
//   1. Archon's own cleanup, which is the one that knows its records: `isolation cleanup --merged --include-closed`
//      (copies whose pull request is merged or closed) and then `isolation cleanup <idle_days>` (copies nothing
//      touched for that long). Archon itself leaves a copy alone that a run can still claim.
//   2. The Forge's sweep (workspaces/sweep.mjs) of what that left: a copy Archon's records do not list, or keep for a
//      reason that no longer holds. It removes a copy only when nothing uses it and no run of the factory names it,
//      and a run it cannot read stops the sweep (it never guesses).
//   3. `isolation list`, which makes Archon forget the copies that are gone.
// A copy is only ever a work copy: the project's own clone (`source`), its artifacts, logs and state stay.
import fs from "node:fs";
import path from "node:path";
import { runAs, shellAs } from "./owner/run.mjs";
import { DEFAULTS, decide, findCopies, newestTouch, processPaths, isUsed, namedByActiveRun, parseRuns, inside } from "./workspaces/sweep.mjs";

export const STEP = { name: "workspace-cleanup", everyMinutes: 180, maxMinutes: 40, inRound: false, forOwner: "the clean-up of the factory's finished work copies" };
export const SETTINGS = [
  { key: "steps.workspace-cleanup.idle_days", required: false, default: DEFAULTS.idleDays, meaning: "a work copy nothing touched for this many days is removed (one whose pull request is merged or closed goes sooner)" },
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

// The pull request of a copy's branch: "MERGED" | "CLOSED" | "OPEN" | null when it cannot be told.
function pullRequestState(D, copy) {
  if (copy.kind !== "worktree" || !/^[^_/][^/]*\/[^/]+$/.test(copy.project)) return null;
  const head = D.run("git", ["-C", copy.path, "rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = head.status === 0 ? head.stdout.trim() : "";
  if (!branch || branch === "HEAD") return null;
  const r = D.run("gh", ["pr", "list", "--repo", copy.project, "--head", branch, "--state", "all", "--json", "state", "--limit", "1"], { timeoutMs: 60000 });
  if (r.status !== 0) return null;
  try { const s = JSON.parse(r.stdout)[0]; return s && ["MERGED", "CLOSED", "OPEN"].includes(s.state) ? s.state : null; } catch { return null; }
}

// Takes one copy away. The copy must be a folder inside Archon's own workspaces or temp folder; a git worktree is
// removed through git (its clone forgets it), and what is left is deleted by the factory's account.
export function removeCopy(D, archonHome, copy) {
  const real = D.fs.realpathSync(copy.path);
  if (!(inside(D.fs.realpathSync(archonHome), real) && real !== D.fs.realpathSync(archonHome))) return { ok: false, error: "outside Archon's folder" };
  if (copy.kind === "worktree" && D.fs.existsSync(copy.source)) D.run("git", ["-C", copy.source, "worktree", "remove", "--force", copy.path], { timeoutMs: 300000 });
  if (D.fs.existsSync(copy.path)) D.run("rm", ["-rf", "--one-file-system", "--", copy.path], { timeoutMs: 600000 });
  if (copy.kind === "worktree" && D.fs.existsSync(copy.source)) D.run("git", ["-C", copy.source, "worktree", "prune"], { timeoutMs: 120000 });
  return D.fs.existsSync(copy.path) ? { ok: false, error: "it could not be removed" } : { ok: true };
}

export async function run(ctx) {
  const settings = ctx.settings || {};
  const D = { ...systemDeps(settings), ...(ctx.deps || {}) };
  const idleDays = Number(dig(settings, "steps.workspace-cleanup.idle_days") ?? DEFAULTS.idleDays);
  const factoryHome = dig(settings, "server.factory_home") || (dig(settings, "server.factory_user") ? `/home/${dig(settings, "server.factory_user")}` : "");
  const archonHome = dig(settings, "steps.workspace-cleanup.archon_home") || path.join(factoryHome, ".archon");
  if (!idleDays || idleDays < 1 || !Number.isFinite(idleDays)) return { ok: false, summary: "the setting steps.workspace-cleanup.idle_days is not a number of days", error: "idle_days must be 1 or more" };
  if (!D.fs.existsSync(path.join(archonHome, "workspaces"))) return { ok: true, summary: "the factory has made no work copies here, so there is nothing to clean" };
  const cli = findArchonCli(settings, D.fs);
  const bun = dig(settings, "steps.workspace-cleanup.bun") || "bun";
  const archon = (...args) => D.sh(`${sq(bun)} ${sq(cli)} --cwd ${sq(path.dirname(path.dirname(path.dirname(path.dirname(cli)))))} ${args.map(sq).join(" ")}`);
  const said = [];

  // 1. Archon's own cleanup
  if (cli && !ctx.dry) {
    for (const args of [["isolation", "cleanup", "--merged", "--include-closed"], ["isolation", "cleanup", String(idleDays)]]) {
      const r = archon(...args);
      const line = `${r.stdout}\n${r.stderr}`.split("\n").map(l => l.trim()).filter(l => /complete:/i.test(l)).pop();
      said.push(line ? `Archon: ${line}` : `Archon's ${args.slice(1).join(" ")} said nothing useful (exit ${r.status}${r.timedOut ? ", timed out" : ""})`);
    }
  }

  // 2. the sweep of what is left. Without Archon's list of runs it does nothing: it cannot tell a waiting run from a dead one.
  let runs = null;
  if (cli) {
    const r = archon("workflow", "status", "--all", "--json");
    runs = r.status === 0 ? parseRuns(r.stdout) : null;
  }
  if (!runs) {
    said.push(cli ? "the factory's runs could not be read, so the sweep of leftover copies waited" : "Archon is not installed for the factory here, so the sweep of leftover copies waited");
    return { ok: !cli, summary: said.join("; "), ...(cli ? { error: "the factory's runs could not be read" } : {}) };
  }
  const used = D.procPaths();
  const now = D.now();
  let removed = 0, freed = 0, kept = 0, failed = 0;
  const failures = [];
  for (const copy of findCopies(archonHome, D.fs)) {
    const touched = newestTouch(copy.path, D.fs);
    const base = { inUse: isUsed(copy.path, used), activeRun: namedByActiveRun(runs, copy.path), idleMs: now - touched };
    let verdict = decide(base, { idleDays });
    // its pull request is asked only when that could change the answer (a copy that is in use or too fresh stays anyway)
    if (!verdict.remove && !base.inUse && !base.activeRun && base.idleMs >= 60 * 60000) verdict = decide({ ...base, pr: pullRequestState(D, copy) }, { idleDays });
    if (!verdict.remove) { kept++; continue; }
    if (ctx.dry) { removed++; said.push(`would remove ${copy.path} (${verdict.why})`); continue; }
    const size = D.size ? D.size(copy.path) : 0;
    const r = removeCopy(D, archonHome, copy);
    if (r.ok) { removed++; freed += size; if (ctx.log) ctx.log(`removed ${copy.path}: ${verdict.why}`); } else { failed++; failures.push(`${copy.name}: ${r.error}`); }
  }
  said.push(`${ctx.dry ? "would remove" : "removed"} ${removed} leftover work cop${removed === 1 ? "y" : "ies"}${freed ? ` (${gb(freed)} GB)` : ""}, kept ${kept}${failed ? `, ${failed} could not be removed` : ""}`);

  // 3. Archon forgets the copies that are gone
  if (cli && !ctx.dry && removed) archon("isolation", "list");
  return failed ? { ok: false, summary: said.join("; "), error: failures.slice(0, 3).join("; ") } : { ok: true, summary: said.join("; ") };
}
