// The Forge's own sweep of the factory's work copies (the part Archon's own cleanup does not reach: a copy its records
// no longer list, or one it keeps for a reason that no longer holds). Plain code, no AI, and it removes nothing it
// cannot show is finished:
//   - a copy something is using (a process whose folder or open file is inside it) stays;
//   - a copy a running, waiting or paused run of Archon names stays;
//   - a copy touched in the last hour stays, whatever else is true;
//   - otherwise it goes when its pull request is merged or closed, or when nothing touched it for `idleDays`.
// It looks only below <archon home>/workspaces/<project>/worktrees/ (a project is owner/repo, _local/x, _folder/x
// or _cwd/x) and at <archon home>/temp/<name>. A work copy there is a folder that holds a `.git`, directly in
// worktrees/ or a few folders deeper (Archon names a copy after its branch, so `archon/task-x` is two folders). A
// folder without `.git` is only looked into. Never at <project>/source, which may be a link to a person's own
// folder, never at logs or state, and it never follows a link. The records of finished runs (artifacts/runs/<id>) are the
// one thing of artifacts it looks at, and only to thin them: records.mjs.
//   - a copy with changes that are in no commit, or whose git state cannot be read, is kept by the idle rule until it
//     has been idle for `unsavedDays` (commits are safe: a worktree's branch stays in the project's clone).
import fs from "node:fs";
import path from "node:path";

export const DAY = 86400000;
export const MINUTE = 60000;
// graceMinutes: nothing is removed within this time of its last change. prQuietMinutes: a merged or closed pull request
// removes a copy only after this much quiet (a follow-up commit or a revert may still come in the hour after a merge).
// unsavedDays: a copy with changes in no commit (or an unreadable git state) is not removed for being idle before this.
// recordsDays: a record of a finished run (artifacts/runs/<id>) nothing changed in for this long is thinned to its written
// reports (see records.mjs).
// maxDepth: how many folders below worktrees/ a copy may be.
export const DEFAULTS = { idleDays: 3, graceMinutes: 60, prQuietMinutes: 360, unsavedDays: 30, recordsDays: 14 };
export const MAX_DEPTH = 4;

// The decision for one copy. copy: { inUse, activeRun, idleMs, pr, unsaved }, pr: "MERGED" | "CLOSED" | "OPEN" | null (unknown),
// unsaved: true when the copy has changes in no commit or its git state could not be read (undefined: not asked).
// -> { remove: boolean, why: string }
export function decide(copy, rules = {}) {
  const idleDays = Number(rules.idleDays ?? DEFAULTS.idleDays);
  const grace = Number(rules.graceMinutes ?? DEFAULTS.graceMinutes) * MINUTE;
  if (copy.inUse) return { remove: false, why: "a process is using it" };
  if (copy.activeRun) return { remove: false, why: "a run of the factory still names it" };
  if (!(Number.isFinite(copy.idleMs))) return { remove: false, why: "when it was last touched is not known" };
  if (copy.idleMs < grace) return { remove: false, why: "touched within the last hour" };
  const quiet = Number(rules.prQuietMinutes ?? DEFAULTS.prQuietMinutes) * MINUTE;
  if (copy.pr === "MERGED" && copy.idleMs >= quiet) return { remove: true, why: "its pull request is merged" };
  if (copy.pr === "CLOSED" && copy.idleMs >= quiet) return { remove: true, why: "its pull request is closed" };
  const unsavedDays = Number(rules.unsavedDays ?? DEFAULTS.unsavedDays);
  if (copy.idleMs >= idleDays * DAY && copy.unsaved && copy.idleMs < unsavedDays * DAY) return { remove: false, why: `it has changes in no commit (or its git state cannot be read) and was touched within ${unsavedDays} days` };
  if (copy.idleMs >= idleDays * DAY) return { remove: true, why: `nothing touched it for ${idleDays} days` };
  return { remove: false, why: "touched recently and its pull request is open or unknown" };
}

const isDir = (p, fsx) => { try { const s = fsx.lstatSync(p); return s.isDirectory() && !s.isSymbolicLink(); } catch { return false; } };
// A `.git` entry, file or folder, but never a link.
export const hasGit = (dir, fsx = fs) => { try { const s = fsx.lstatSync(path.join(dir, ".git")); return !s.isSymbolicLink() && (s.isFile() || s.isDirectory()); } catch { return false; } };
const names = (p, fsx) => { try { return fsx.readdirSync(p); } catch { return []; } };

// Every copy the sweep may judge. -> [{ path, project, name, kind, source }]
export function findCopies(archonHome, fsx = fs) {
  const out = [];
  const workspaces = path.join(archonHome, "workspaces");
  for (const a of names(workspaces, fsx)) {
    const aDir = path.join(workspaces, a);
    if (!isDir(aDir, fsx)) continue;
    for (const b of names(aDir, fsx)) {
      const project = path.join(aDir, b);
      if (!isDir(project, fsx)) continue;
      const trees = path.join(project, "worktrees");
      if (!isDir(trees, fsx)) continue;
      const source = path.join(project, "source");
      // A folder holding `.git` is a copy and is never looked into. Any other folder is only looked into, up to MAX_DEPTH levels.
      const look = (dir, depth) => {
        for (const n of names(dir, fsx)) {
          const sub = path.join(dir, n);
          if (!isDir(sub, fsx)) continue;
          if (hasGit(sub, fsx)) out.push({ path: sub, project: `${a}/${b}`, name: path.relative(trees, sub).split(path.sep).join("/"), kind: "worktree", source });
          else if (depth < MAX_DEPTH) look(sub, depth + 1);
        }
      };
      look(trees, 1);
    }
  }
  const temp = path.join(archonHome, "temp");
  for (const n of names(temp, fsx)) {
    const dir = path.join(temp, n);
    if (isDir(dir, fsx)) out.push({ path: dir, project: "", name: n, kind: "scratch", source: "" });
  }
  return out;
}

// When anything in a copy was last changed, in ms. A bounded look (a copy holds a whole repository): the copy's own
// folder and everything in it, skipping node_modules and .git (git's own files are read separately), plus the files git
// changes when someone commits or switches branch there. A copy too big to look at whole (more than `limit` entries or
// deeper than `depth`) is "not known" (NaN), which decide() always keeps. -> ms, or NaN when it could not be told.
export function newestTouch(dir, fsx = fs, { depth = 12, limit = 60000 } = {}) {
  let newest = NaN, seen = 0, whole = true;
  const note = t => { if (Number.isFinite(t) && !(t <= newest)) newest = t; };
  const walk = (p, d) => {
    if (!whole) return;
    let st; try { st = fsx.lstatSync(p); } catch { return; }
    note(st.mtimeMs);
    if (!st.isDirectory() || st.isSymbolicLink()) return;
    if (d >= depth) { whole = false; return; }
    for (const n of names(p, fsx)) {
      if (n === "node_modules" || n === ".git") continue;
      if (++seen > limit) { whole = false; return; }
      walk(path.join(p, n), d + 1);
    }
  };
  walk(dir, 0);
  if (!whole) return NaN;
  // a worktree's .git is a file naming its git folder: that folder's HEAD and index change with every commit and checkout
  try {
    const dot = path.join(dir, ".git");
    const st = fsx.lstatSync(dot);
    note(st.mtimeMs);
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fsx.readFileSync(dot, "utf8"));
      if (m) for (const f of ["HEAD", "index", "logs/HEAD"]) { try { note(fsx.statSync(path.resolve(dir, m[1].trim(), f)).mtimeMs); } catch { /* not there */ } }
    }
  } catch { /* no .git */ }
  return newest;
}

// Every path some process on this machine has as its working folder, its root, an open file, or an argument of its command
// (a `git -C <copy> ...` has its folder elsewhere). Read from /proc. It refuses (throws) when it cannot see the processes
// it is meant to see: no /proc at all, or a process of this very account that cannot be read. A process that is gone is
// no reason to refuse; one of another account is unreadable for a non-root driver by design, and that driver only ever
// has its own account's copies. -> string[]
export function processPaths(proc = "/proc", fsx = fs, uid = typeof process.getuid === "function" ? process.getuid() : null) {
  const out = [];
  const pids = names(proc, fsx).filter(n => /^\d+$/.test(n));
  if (!pids.length) throw new Error("the list of running programs (/proc) cannot be read here");
  for (const pid of pids) {
    const base = path.join(proc, pid);
    let mine = true;
    try { mine = uid === null || uid === 0 || fsx.statSync(base).uid === uid; } catch { continue; } // gone
    const read = fn => { try { return fn(); } catch (e) { if (e && (e.code === "EACCES" || e.code === "EPERM") && mine) throw new Error(`a running program of this account (${pid}) cannot be looked at`); return null; } };
    for (const link of ["cwd", "root"]) { const v = read(() => fsx.readlinkSync(path.join(base, link))); if (v) out.push(v); }
    for (const fd of read(() => fsx.readdirSync(path.join(base, "fd"))) || []) { const v = read(() => fsx.readlinkSync(path.join(base, "fd", fd))); if (v) out.push(v); }
    const cmd = read(() => fsx.readFileSync(path.join(base, "cmdline"), "utf8"));
    if (cmd) out.push(...cmd.split("\0").filter(Boolean));
  }
  return out;
}

export const inside = (parent, p) => p === parent || p.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
// Whether any of `used` is the copy or in it.
export const isUsed = (copyPath, used) => used.some(u => typeof u === "string" && inside(copyPath, u.replace(/ \(deleted\)$/, "")));

// Whether a run listing names the copy: every run that has not ended, searched as text, so a field name the listing uses
// today or later does not matter. Only a status known to be final lets a run go; a status that is new, nested or missing
// counts as a run that is still going. -> boolean
export const FINAL_STATUS = new Set(["completed", "failed", "cancelled", "canceled", "abandoned"]);
export const stillGoing = r => !FINAL_STATUS.has(String(r && r.status).toLowerCase());
export function namedByActiveRun(runs, copyPath) {
  const escaped = JSON.stringify(copyPath).slice(1, -1); // how a path with backslashes reads inside JSON
  return (runs || []).some(r => { if (!stillGoing(r)) return false; const t = JSON.stringify(r); return t.includes(copyPath) || t.includes(escaped); });
}

// Archon's listing of runs may be preceded by log lines: the JSON is the last line that starts a document, or the whole text.
export function parseRuns(text) {
  const tries = [String(text || "").trim(), ...String(text || "").split("\n").map(l => l.trim()).filter(l => l.startsWith("{")).reverse()];
  for (const t of tries) {
    try { const j = JSON.parse(t); if (j && Array.isArray(j.runs)) return j.runs; } catch { /* the next try */ }
  }
  return null;
}
