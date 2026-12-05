#!/usr/bin/env node
// The factory driver (the Forge 0.4.0): a plain timer job with no AI in it. Every five minutes (factory-driver.timer, as
// root) one round runs the steps (steps.mjs): it collects what each step's last run said, starts the steps that are due,
// each in its own short-lived unit, and tells the owner once when a step stopped itself (a halt) or keeps failing. That
// is all. It reads nothing about the factory's laps (the factory's own five-minute look starts a lap only for an
// approved item that is ready to build), starts no AI, repairs nothing and restarts nothing.
//
//   node driver.mjs [--settings-dir <dir>]             one round
//   node driver.mjs --dry-run                          say what the round would do; start, send and write nothing
//   node driver.mjs --step <name> [--settings-dir <dir>]
//                                                      run one step now (the round's own units add --scheduled)
//   node driver.mjs --step <name> --clear-halt [<key>] end a step's halt (the step's own clearHalt)
//
// State in server.state_dir: state.json (each step's last runs, what the owner was told), status.json (the end of the
// last round, for `godspeed-forge driver status`), decisions.jsonl (one line per thing a round did), round.lock.
import "./readonly.mjs"; // first: a --dry-run changes nothing
import { enforceCheckoutGuard, factoryAccount } from "./checkout-guard.mjs"; // root never runs git in the factory user's folders
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stepRound, stepStatus, discoverSteps, runStep, stepContext, stepUnit, stepIsActive, stepConfig, ownerPhrase, godspeedBridge } from "./steps.mjs";
import { loadSettings, defaultSettingsDir } from "./settings.mjs";

const iso = ms => new Date(ms).toISOString();
// A step that failed this many runs in a row is said to the owner once (it is said again only after a good run).
export const FAILURES_TO_TELL = 3;

// ---------------------------------------------------------------- files
const readJson = (f, d) => {
  let text;
  try { text = fs.readFileSync(f, "utf8"); } catch { return d; }
  try { return JSON.parse(text); } catch {
    try { fs.renameSync(f, `${f}.corrupt-${Date.now()}`); } catch {} // kept for a look; the next round starts afresh
    return d;
  }
};
function writeJson(f, data) { fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o755 }); const t = `${f}.${process.pid}.tmp`; fs.writeFileSync(t, JSON.stringify(data, null, 2) + "\n"); fs.renameSync(t, f); }
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
// A round takes seconds (each step runs in its own unit), so a lock this old was left by a round that died (a crash, a
// reboot) and its pid may now belong to another process: it is taken over, as the 0.3 driver's housekeeping did.
export const LOCK_STALE_MINUTES = 20;
// -> a release function, or null while another round (a live pid, a lock younger than LOCK_STALE_MINUTES) holds the
// lock; a dead pid's, an old or an unreadable lock is taken over
export function takeLock(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  const f = path.join(dir, "round.lock");
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(f, "wx");
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: iso(Date.now()) })); fs.closeSync(fd);
      return () => { try { if ((readJson(f, {}) || {}).pid === process.pid) fs.rmSync(f, { force: true }); } catch {} };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const held = readJson(f, null);
      const age = held ? Date.now() - Date.parse(held.at) : NaN;
      if (held && Number.isInteger(held.pid) && held.pid !== process.pid && alive(held.pid) && age >= -60000 && age < LOCK_STALE_MINUTES * 60000) return null;
      fs.rmSync(f, { force: true }); // stale (dead pid, too old, or unreadable): taken over
    }
  }
  return null;
}

// ---------------------------------------------------------------- what the owner is told
const sentence = t => { const s = String(t || "").replace(/\s+/g, " ").trim(); return s && !/[.!?]$/.test(s) ? `${s}.` : s; };
const upper = t => String(t).replace(/^./, c => c.toUpperCase());
// What the owner reads about the steps now: one note per halt, one per step that failed FAILURES_TO_TELL runs in a row.
// -> [{ key, text }]; a key stays the same while the condition holds, so it is told once.
export function ownerNotes(state, steps, settings) {
  const out = [];
  for (const mod of steps || []) {
    const name = mod.STEP.name, s = (state.steps || {})[name];
    if (!s || !stepConfig(settings, mod).enabled) continue;
    const phrase = ownerPhrase(mod);
    for (const [key, h] of Object.entries(s.halts || {})) {
      out.push({ key: `halt:${name}:${key}:${h.since || ""}`, text: `${upper(phrase)} stopped: ${sentence(h.words) || "it did not say why."}` });
    }
    if ((s.failuresInRow || 0) >= FAILURES_TO_TELL) {
      out.push({ key: `failing:${name}:${s.failingSince || s.lastSuccessAt || s.firstSeenAt || ""}`, text: `${upper(phrase)} has failed ${s.failuresInRow} times in a row. The last error: ${sentence(s.lastError) || "none recorded."}` });
    }
  }
  return out;
}

// ---------------------------------------------------------------- one round
// ctx: { settings, settingsDir, steps, main, projects, env, dry, argv, log }. deps: now, stepDeps (the runner's stand-ins),
// godspeed (the bridge, a function returning a promise of { sendToOwner }).
export async function round(ctx, deps = {}) {
  const now = deps.now ? deps.now() : Date.now();
  const log = ctx.log || (s => console.log(s));
  const dry = !!ctx.dry;
  const stateDir = (ctx.settings.server || {}).state_dir;
  if (!stateDir) throw new Error("the settings name no state folder (server.state_dir)");
  const unlock = dry ? () => {} : takeLock(stateDir);
  if (!unlock) { log("another round is still going; this one stops"); return { busy: true }; }
  const decisions = path.join(stateDir, "decisions.jsonl");
  const record = e => { if (!dry) { try { fs.appendFileSync(decisions, JSON.stringify({ at: iso(now), ...e }) + "\n"); } catch { /* the log is a record, never a reason to stop */ } } };
  try {
    const state = readJson(path.join(stateDir, "state.json"), {}) || {};
    state.told ||= {};
    // the steps: collect what their last runs wrote, start the ones that are due
    const res = await stepRound({ ...ctx, state, now, dry, log, node: (ctx.settings.server || {}).node }, deps.stepDeps || {});
    for (const x of res.collected) record({ kind: "step finished", step: x.name, ok: x.ok, summary: x.summary });
    for (const n of res.launched) record({ kind: "step started", step: n });
    for (const e of res.errors) record({ kind: "step runner failed", why: e });
    for (const s of Object.values(state.steps || {})) { if (s.failuresInRow) s.failingSince ||= s.lastRunAt || now; else delete s.failingSince; }
    // the owner hears each halt and each failing step once; one that ended is forgotten, so a new one is told again
    const notes = ownerNotes(state, ctx.steps, ctx.settings);
    const told = [];
    let gs = null, bridgeError = null;
    for (const n of notes) {
      if (state.told[n.key]) continue;
      if (dry) { log(`  would tell the owner: ${n.text}`); continue; }
      try {
        gs ||= await (deps.godspeed || godspeedBridge)();
        await gs.sendToOwner(n.text, { id: `forge-driver-${n.key.replace(/[^A-Za-z0-9-]+/g, "-").slice(0, 80)}` });
        state.told[n.key] = { at: iso(now), text: n.text };
        told.push(n.text);
        record({ kind: "told the owner", key: n.key, text: n.text });
      } catch (e) { bridgeError = String(e && e.message || e).slice(0, 300); record({ kind: "could not tell the owner", key: n.key, why: bridgeError }); break; } // tried again next round
    }
    const current = new Set(notes.map(n => n.key));
    for (const k of Object.keys(state.told)) if (!current.has(k)) delete state.told[k];
    const out = { launched: res.launched, collected: res.collected, running: res.running, errors: res.errors, plan: res.plan, told, notes, ...(bridgeError ? { bridgeError } : {}) };
    if (!dry) {
      writeJson(path.join(stateDir, "state.json"), state);
      writeJson(path.join(stateDir, "status.json"), { at: iso(Date.now()), steps: stepStatus(state, ctx.steps, ctx.settings, res.running), told: Object.values(state.told).map(t => t.text) });
    }
    return out;
  } finally { unlock(); }
}

export function describe(out) {
  const lines = ["The round would do this:"];
  for (const p of out.plan || []) lines.push(`  step ${p.name}: ${p.text}`);
  if (!(out.notes || []).length) lines.push("  nothing to tell the owner");
  return lines.join("\n");
}

// ---------------------------------------------------------------- the command
export async function cli(argv = process.argv.slice(2), io = {}) {
  const log = io.log || (s => console.log(s)), err = io.err || (s => console.error(s));
  const opt = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const dir = opt("--settings-dir") || process.env.FD_SETTINGS_DIR || defaultSettingsDir();
  const dry = argv.includes("--dry-run");
  let found, loaded;
  try {
    found = io.found || await discoverSteps();
    loaded = loadSettings(dir, { steps: found.steps });
  } catch (e) { err(e.message); return 1; }
  Object.assign(process.env, loaded.env);
  // a round and a step run as root: from here on no git of theirs runs as root in the factory user's home (issue #157)
  (io.guard || enforceCheckoutGuard)(factoryAccount(loaded.settings));
  const base = { settings: loaded.settings, main: loaded.main, projects: loaded.projects, env: loaded.env, settingsDir: dir, dry, argv, clearHalt: argv.includes("--clear-halt"), log };
  if (opt("--step")) {
    const mod = found.steps.find(s => s.name === opt("--step"));
    if (!mod) { err(`there is no step ${opt("--step")} (${found.steps.map(s => s.name).join(", ") || "none installed"})`); return 2; }
    // one run per step: the runner's own child (--scheduled) is the one that holds the unit; a person's run waits for it
    if (!argv.includes("--scheduled") && !dry && (io.isActive || stepIsActive)(stepUnit(mod.name))) { err(`the ${mod.name} step is running right now (${stepUnit(mod.name)}); a second run is not started. Try again when it has ended.`); return 3; }
    // --clear-halt <key> [--owner-said "<words>" --owner-ref "<ref>"]: the step's own clearHalt, never run()
    const ci = argv.indexOf("--clear-halt"), key = ci >= 0 && argv[ci + 1] && !argv[ci + 1].startsWith("--") ? argv[ci + 1] : undefined;
    if (ci >= 0 && typeof mod.module.clearHalt === "function") {
      let r;
      try { r = await mod.module.clearHalt(stepContext({ ...base, now: Date.now() }, mod), key, { ownerSaid: opt("--owner-said"), ownerRef: opt("--owner-ref") }); }
      catch (e) { r = { ok: false, summary: "the halt was not cleared", error: String(e && e.message).slice(0, 300) }; }
      log(JSON.stringify(r || { ok: false, summary: "the step answered nothing" }));
      return r && r.ok ? 0 : 1; // not written to last.json: the step's next run says what still holds
    }
    const r = await runStep(mod, base);
    log(JSON.stringify(r));
    return 0; // the result is in last.json; a failed step is the round's business, not a failed unit
  }
  const out = await round({ ...base, steps: found.steps }, io.deps || {});
  if (out.busy) return 0;
  if (dry) log(describe(out));
  else log(`round: ${out.collected.length} step run(s) collected, ${out.launched.length} started (${out.launched.join(", ") || "none"})${out.told.length ? `, told the owner ${out.told.length} thing(s)` : ""}${out.bridgeError ? `; could not reach the owner: ${out.bridgeError}` : ""}`);
  return 0;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  cli().then(code => { process.exitCode = code; }, e => { console.error(e.stack || e.message); process.exit(1); });
}
