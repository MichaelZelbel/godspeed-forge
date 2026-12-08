// The Forge's own sweep of the factory's work copies (the part Archon's own cleanup does not reach: a copy its records
// no longer list, or one it keeps for a reason that no longer holds). Plain code, no AI, and it removes nothing it
// cannot show is finished:
//   - a copy something is using (a process whose folder or open file is inside it) stays;
//   - a copy a running, waiting or paused run of Archon names stays;
//   - a copy touched in the last hour stays, whatever else is true;
//   - otherwise it goes when its pull request is merged or closed, or when nothing touched it for `idleDays`.
// It looks only at <archon home>/workspaces/<project>/worktrees/<name> (a project is owner/repo, _local/x, _folder/x
// or _cwd/x) and at <archon home>/temp/<name>. Never at <project>/source, which may be a link to a person's own
// folder, never at artifacts, logs or state, and it never follows a link.
import fs from "node:fs";
import path from "node:path";

export const DAY = 86400000;
export const MINUTE = 60000;
export const DEFAULTS = { idleDays: 3, graceMinutes: 60 };

// The decision for one copy. copy: { inUse, activeRun, idleMs, pr }, pr: "MERGED" | "CLOSED" | "OPEN" | null (unknown).
// -> { remove: boolean, why: string }
export function decide(copy, rules = {}) {
  const idleDays = Number(rules.idleDays ?? DEFAULTS.idleDays);
  const grace = Number(rules.graceMinutes ?? DEFAULTS.graceMinutes) * MINUTE;
  if (copy.inUse) return { remove: false, why: "a process is using it" };
  if (copy.activeRun) return { remove: false, why: "a run of the factory still names it" };
  if (!(Number.isFinite(copy.idleMs))) return { remove: false, why: "when it was last touched is not known" };
  if (copy.idleMs < grace) return { remove: false, why: "touched within the last hour" };
  if (copy.pr === "MERGED") return { remove: true, why: "its pull request is merged" };
  if (copy.pr === "CLOSED") return { remove: true, why: "its pull request is closed" };
  if (copy.idleMs >= idleDays * DAY) return { remove: true, why: `nothing touched it for ${idleDays} days` };
  return { remove: false, why: "touched recently and its pull request is open or unknown" };
}

const isDir = (p, fsx) => { try { const s = fsx.lstatSync(p); return s.isDirectory() && !s.isSymbolicLink(); } catch { return false; } };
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
      for (const n of names(trees, fsx)) {
        const dir = path.join(trees, n);
        if (isDir(dir, fsx)) out.push({ path: dir, project: `${a}/${b}`, name: n, kind: "worktree", source: path.join(project, "source") });
      }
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
// folder and what is in it to four levels, skipping node_modules and .git (git's own files are read separately), plus
// the files git changes when someone commits or switches branch there. -> ms, or NaN when nothing could be read.
export function newestTouch(dir, fsx = fs, { depth = 4, limit = 20000 } = {}) {
  let newest = NaN, seen = 0;
  const note = t => { if (Number.isFinite(t) && !(t <= newest)) newest = t; };
  const walk = (p, d) => {
    let st; try { st = fsx.lstatSync(p); } catch { return; }
    note(st.mtimeMs);
    if (!st.isDirectory() || st.isSymbolicLink() || d >= depth) return;
    for (const n of names(p, fsx)) {
      if (n === "node_modules" || n === ".git") continue;
      if (++seen > limit) return;
      walk(path.join(p, n), d + 1);
    }
  };
  walk(dir, 0);
  // a worktree's .git is a file naming its git folder: that folder's HEAD and index change with every commit and checkout
  try {
    const dot = path.join(dir, ".git");
    const st = fsx.lstatSync(dot);
    note(st.mtimeMs);
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fsx.readFileSync(dot, "utf8"));
      if (m) for (const f of ["HEAD", "index", "logs/HEAD"]) { try { note(fsx.statSync(path.join(m[1].trim(), f)).mtimeMs); } catch { /* not there */ } }
    }
  } catch { /* no .git */ }
  return newest;
}

// Every path some process on this machine has as its working folder, its root, or an open file. Read from /proc, which
// a process of the same account can read for its own processes and root for all. -> string[] (empty where /proc is not)
export function processPaths(proc = "/proc", fsx = fs) {
  const out = [];
  for (const pid of names(proc, fsx)) {
    if (!/^\d+$/.test(pid)) continue;
    const base = path.join(proc, pid);
    for (const link of ["cwd", "root"]) { try { out.push(fsx.readlinkSync(path.join(base, link))); } catch { /* gone or not ours */ } }
    for (const fd of names(path.join(base, "fd"), fsx)) { try { out.push(fsx.readlinkSync(path.join(base, "fd", fd))); } catch { /* closed */ } }
  }
  return out;
}

export const inside = (parent, p) => p === parent || p.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
// Whether any of `used` is the copy or in it.
export const isUsed = (copyPath, used) => used.some(u => typeof u === "string" && inside(copyPath, u.replace(/ \(deleted\)$/, "")));

// Whether a run listing names the copy: every run that is pending, running or paused, searched as text, so a field
// name the listing uses today or later does not matter. -> boolean
export const ACTIVE_STATUS = new Set(["pending", "running", "paused", "waiting", "awaiting_input", "awaiting_approval"]);
export function namedByActiveRun(runs, copyPath) {
  const escaped = JSON.stringify(copyPath).slice(1, -1); // how a path with backslashes reads inside JSON
  return (runs || []).some(r => { if (!r || !ACTIVE_STATUS.has(String(r.status || "").toLowerCase())) return false; const t = JSON.stringify(r); return t.includes(copyPath) || t.includes(escaped); });
}

// Archon's listing of runs may be preceded by log lines: the JSON is the last line that starts a document, or the whole text.
export function parseRuns(text) {
  const tries = [String(text || "").trim(), ...String(text || "").split("\n").map(l => l.trim()).filter(l => l.startsWith("{")).reverse()];
  for (const t of tries) {
    try { const j = JSON.parse(t); if (j && Array.isArray(j.runs)) return j.runs; } catch { /* the next try */ }
  }
  return null;
}
