// The Forge's thinning of the factory's records of finished runs: <archon home>/workspaces/<a>/<b>/artifacts/runs/<run id>.
// A record holds what a run made (screenshots, logs, copies of its tests) and a busy factory piles thousands of them up.
// Plain code, no AI. Once nothing in a record changed for `recordsDays`, and its run is finished, everything in it goes
// except the written reports (regular files ending in .md or .txt, outside any node_modules or .git folder). This file only
// looks and plans; the step deletes. It never follows a link and never leaves the record's file system.
import fs from "node:fs";
import path from "node:path";
import { stillGoing } from "./sweep.mjs";

export const REPORT = /\.(md|txt)$/i;
const SKIPPED_FOLDERS = new Set(["node_modules", ".git"]);

const isDir = (p, fsx) => { try { const s = fsx.lstatSync(p); return s.isDirectory() && !s.isSymbolicLink(); } catch { return false; } };
const names = (p, fsx) => { try { return fsx.readdirSync(p); } catch { return []; } };

// Every record: a real folder (never a link) at workspaces/<a>/<b>/artifacts/runs/<id>. -> [{ path, project, name }]
export function findRecords(archonHome, fsx = fs) {
  const out = [];
  const workspaces = path.join(archonHome, "workspaces");
  for (const a of names(workspaces, fsx).sort()) {
    const aDir = path.join(workspaces, a);
    if (!isDir(aDir, fsx)) continue;
    for (const b of names(aDir, fsx).sort()) {
      const runs = path.join(aDir, b, "artifacts", "runs");
      if (!isDir(path.join(aDir, b), fsx) || !isDir(path.join(aDir, b, "artifacts"), fsx) || !isDir(runs, fsx)) continue;
      for (const n of names(runs, fsx).sort()) {
        const dir = path.join(runs, n);
        if (isDir(dir, fsx)) out.push({ path: dir, project: `${a}/${b}`, name: n });
      }
    }
  }
  return out;
}

// Whether a run that is not finished is this record's: its id is the record's name, or it names the record's folder.
export function recordHasActiveRun(runs, rec, namedBy) {
  if (namedBy(runs, rec.path)) return true;
  return (runs || []).some(r => stillGoing(r) && (String(r && r.id) === rec.name || (rec.name.length >= 8 && JSON.stringify(r).includes(rec.name))));
}

// Looks at a record without loading it: stops at the first file younger than the limit. Never follows a link, and a
// folder on another file system or one that cannot be read or does not finish before `deadline` means "unknown".
// Folder times are not counted as long as the record holds any file (taking files away changes them, which must not make a
// thinned record look fresh). A record with no file at all has only its folders to go by: the newest of the record's own
// folder and the folders in it, so a run that has just begun and made nothing yet is fresh.
// -> { state: "old" | "fresh" | "unknown", keepers: string[] }
export function scanRecord(dir, fsx, { cutoffMs, deadline = Infinity, now = () => Date.now() }) {
  let dev, newestDir;
  try { const st = fsx.lstatSync(dir); dev = st.dev; newestDir = st.mtimeMs; } catch { return { state: "unknown", keepers: [] }; }
  let files = 0;
  const keepers = [];
  const stack = [{ p: dir, skip: false }];
  let n = 0;
  while (stack.length) {
    const { p, skip } = stack.pop();
    let ents;
    try { ents = fsx.readdirSync(p, { withFileTypes: true }); } catch { return { state: "unknown", keepers: [] }; }
    for (const e of ents) {
      if (++n % 500 === 0 && now() > deadline) return { state: "unknown", keepers: [] };
      const q = path.join(p, e.name);
      let st;
      try { st = fsx.lstatSync(q); } catch { return { state: "unknown", keepers: [] }; }
      if (st.isDirectory() && !st.isSymbolicLink()) {
        if (st.dev !== dev) return { state: "unknown", keepers: [] };
        if (st.mtimeMs > newestDir) newestDir = st.mtimeMs;
        stack.push({ p: q, skip: skip || SKIPPED_FOLDERS.has(e.name) });
        continue;
      }
      files++;
      if (st.mtimeMs > cutoffMs) return { state: "fresh", keepers: [] };
      if (!skip && st.isFile() && REPORT.test(e.name)) keepers.push(q);
    }
  }
  if (!files && newestDir > cutoffMs) return { state: "fresh", keepers: [] };
  return { state: "old", keepers };
}

// What goes: the paths to delete (each a whole subtree or a single file or link) so that only the keepers and the folders
// leading to them stay. -> string[]
export function planThinning(dir, keepers, fsx = fs) {
  const keep = new Set(keepers), ancestors = new Set([dir]);
  for (const k of keepers) for (let d = path.dirname(k); d.length >= dir.length && !ancestors.has(d); d = path.dirname(d)) ancestors.add(d);
  const doomed = [];
  const walk = p => {
    for (const e of fsx.readdirSync(p, { withFileTypes: true })) {
      const q = path.join(p, e.name);
      if (e.isDirectory()) { if (ancestors.has(q)) walk(q); else doomed.push(q); }
      else if (!keep.has(q)) doomed.push(q);
    }
  };
  walk(dir);
  return doomed;
}
