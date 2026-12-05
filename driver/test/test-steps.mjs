import { test } from "./harness.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverSteps, stepRound, stepStatus, runStep, stepUnit, lastFile, stepConfig } from "../steps.mjs";
import { ownerNotes, FAILURES_TO_TELL } from "../driver.mjs";

const MIN = 60000, NOW = Date.parse("2026-11-22T12:00:00Z");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "fd-steps-"));
const fake = (name, o = {}) => ({ name, STEP: { name, everyMinutes: o.every ?? 10, maxMinutes: o.max ?? 30, inRound: !!o.inRound }, SETTINGS: [], run: o.run || (async () => ({ ok: true, summary: "fine" })) });
function world(over = {}) {
  const dir = tmp();
  const settings = { server: { state_dir: path.join(dir, "state") }, steps: {}, ...over };
  return { dir, settings, state: {}, runs: [], deps: null };
}
const mk = (w, o = {}) => ({ steps: o.steps || [fake("alpha")], settings: w.settings, main: {}, projects: [], env: {}, settingsDir: "/etc/example", state: w.state, now: w.now ?? NOW, dry: !!o.dry, log: () => {}, node: "/usr/bin/node", driverMjs: "/opt/driver/driver.mjs" });
const depsFor = (w, o = {}) => ({
  isActive: () => !!(o.active), unitResult: () => o.result || "", readJson: f => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } },
  systemdRun: argv => { w.runs.push(argv); return o.fail ? { status: 1, stderr: "Failed to start transient service" } : { status: 0, stderr: "" }; },
});
const writeLast = (w, name, r) => { const f = lastFile(w.settings, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(r)); };

test("steps are found by reading the folder: before any is added there are none, afterwards each is there", async () => {
  const dir = tmp();
  assert.deepEqual((await discoverSteps(dir)).steps, [], "an empty folder");
  assert.deepEqual((await discoverSteps(path.join(dir, "nowhere"))).steps, [], "no folder");
  fs.writeFileSync(path.join(dir, "one.mjs"), 'export const STEP = { name: "one", everyMinutes: 5, maxMinutes: 9, inRound: false };\nexport const SETTINGS = [{ key: "steps.one.x", required: false, meaning: "x" }];\nexport async function run() { return { ok: true, summary: "hi" }; }\n');
  fs.writeFileSync(path.join(dir, "notes.mjs"), "export const nothing = 1;\n");
  fs.writeFileSync(path.join(dir, "readme.txt"), "not code");
  const r = await discoverSteps(dir);
  assert.deepEqual(r.steps.map(s => s.name), ["one"]);
  assert.equal(r.steps[0].SETTINGS[0].key, "steps.one.x");
  assert.equal(r.errors.length, 1, "a module that is no step is named, not run");
  assert.match(r.errors[0], /notes\.mjs/);
});

test("a step that is due is started as a transient unit of the driver, collected when it ends, and not started again while it runs or before it is due", async () => {
  const w = world(), d = depsFor(w);
  const out = await stepRound(mk(w), d);
  assert.deepEqual(out.launched, ["alpha"]);
  const argv = w.runs[0].join(" ");
  for (const part of [`--unit=${stepUnit("alpha")}`, "--collect", "CollectMode=inactive-or-failed", "RuntimeMaxSec=1800", "/opt/driver/driver.mjs --step alpha --scheduled --settings-dir /etc/example"]) assert.ok(argv.includes(part), part);
  assert.ok(!argv.includes("OnCalendar") && !/timer/i.test(argv), "no timer of its own");
  const w2 = world({ keys: { env_file: "/etc/x/keys-file" }, steps: { alpha: { env: { STAGING_ON_SERVER_ITSELF: "1" } } } });
  await stepRound(mk(w2), depsFor(w2));
  assert.ok(w2.runs[0].includes("EnvironmentFile=-/etc/x/keys-file") && w2.runs[0].includes("--setenv=STAGING_ON_SERVER_ITSELF=1"), "the keys file and a step's own environment reach the child");
  w.now = NOW + 5 * MIN; await stepRound(mk(w), d);
  assert.equal(w.runs.length, 1, "not due yet");
  w.now = NOW + 11 * MIN; const o2 = await stepRound(mk(w), depsFor(w, { active: true }));
  assert.equal(w.runs.length, 1, "due, but its child is still running");
  assert.deepEqual(Object.keys(o2.running), ["alpha"], "a running child is visibly running");
  assert.equal(o2.running.alpha.maxMin, 30);
  w.now = NOW + 12 * MIN; await stepRound(mk(w), depsFor(w));
  assert.equal(w.runs.length, 2, "ended and due again");
});

test("what the child wrote is collected: a good run, a failed run, three failures in a row make one plain note for the owner", async () => {
  const w = world(), d = depsFor(w);
  await stepRound(mk(w), d);
  writeLast(w, "alpha", { name: "alpha", startedAt: new Date(NOW).toISOString(), endedAt: new Date(NOW + MIN).toISOString(), ok: true, summary: "all fine" });
  w.now = NOW + 2 * MIN; let o = await stepRound(mk(w), d);
  assert.deepEqual(o.collected.map(c => [c.name, c.ok]), [["alpha", true]]);
  assert.equal(w.state.steps.alpha.failuresInRow, 0);
  assert.deepEqual(ownerNotes(w.state, mk(w).steps, w.settings), [], "healthy: nothing to tell");
  for (let i = 1; i <= 3; i++) {
    w.now = NOW + (10 + 12 * i) * MIN;
    await stepRound(mk(w), d); // starts it again
    writeLast(w, "alpha", { name: "alpha", startedAt: new Date(w.now).toISOString(), endedAt: new Date(w.now + MIN).toISOString(), ok: false, summary: "no", error: `boom ${i}` });
    w.now += 2 * MIN; await stepRound(mk(w), d);
  }
  assert.equal(w.state.steps.alpha.failuresInRow, 3);
  assert.equal(FAILURES_TO_TELL, 3);
  const e = ownerNotes(w.state, mk(w).steps, w.settings);
  assert.equal(e.length, 1);
  assert.match(e[0].key, /^failing:alpha:/);
  assert.equal(e[0].text, "One of the Forge's jobs has failed 3 times in a row. The last error: boom 3.", "the last error, in a sentence, and no internal name");
});

test("a child killed at its time limit writes nothing: launched, not running, no newer last.json counts as a failed run, once", async () => {
  const w = world();
  await stepRound(mk(w), depsFor(w));
  w.now = NOW + 40 * MIN;
  const o = await stepRound(mk(w), depsFor(w, { result: "timeout" }));
  assert.equal(w.state.steps.alpha.failuresInRow, 1);
  assert.match(w.state.steps.alpha.lastError, /ended without a result \(timeout\)/);
  assert.equal(o.collected[0].ok, false);
  const before = w.state.steps.alpha.failuresInRow;
  w.now += 5 * MIN; await stepRound(mk(w), depsFor(w, { active: true })); // the launch that followed is running
  assert.equal(w.state.steps.alpha.failuresInRow, before, "the same launch is never counted twice");
  assert.equal(w.runs.length, 2, "it was started again at once, being due");
  const cmd = w.runs[0].join(" ");
  assert.ok(cmd.includes("CollectMode=inactive-or-failed"), "a killed step does not stay in systemctl --failed");
});

test("a step that cannot be started is a failed run, and the next round tries again when it is due", async () => {
  const w = world();
  const o = await stepRound(mk(w), depsFor(w, { fail: true }));
  assert.deepEqual(o.launched, []);
  assert.equal(w.state.steps.alpha.failuresInRow, 1);
  assert.match(w.state.steps.alpha.lastError, /could not start: Failed to start transient service/);
});

test("a halt is kept with its words and its clear command and makes one note for the owner; it ends when the step runs without it; the runner itself sends nothing", async () => {
  const w = world(), d = depsFor(w);
  await stepRound(mk(w), d);
  writeLast(w, "alpha", { name: "alpha", endedAt: new Date(NOW + MIN).toISOString(), ok: true, summary: "stopped itself", halt: { key: "broken", words: "The hidden checks cannot observe anything any more.", clear: "node /opt/driver/driver.mjs --step alpha --clear-halt" } });
  w.now = NOW + 3 * MIN; await stepRound(mk(w), d);
  const kept = w.state.steps.alpha.halts.broken;
  assert.equal(kept.words, "The hidden checks cannot observe anything any more.");
  assert.match(kept.clear, /--clear-halt/, "its clear command is kept with it");
  const es = ownerNotes(w.state, mk(w).steps, w.settings);
  assert.deepEqual(es.map(e => e.text), ["One of the Forge's jobs stopped: The hidden checks cannot observe anything any more."]);
  assert.match(es[0].key, /^halt:alpha:broken:/);
  writeLast(w, "alpha", { name: "alpha", endedAt: new Date(NOW + 20 * MIN).toISOString(), ok: true, summary: "fine again" });
  w.now = NOW + 22 * MIN; await stepRound(mk(w), d);
  assert.deepEqual(ownerNotes(w.state, mk(w).steps, w.settings), [], "the condition ended: nothing to tell");
});

test("an inline step runs inside the round in a try/catch: a step that throws is a failed run and never stops the round or the other steps", async () => {
  const w = world();
  let ran = [];
  const steps = [fake("boom", { inRound: true, run: async () => { ran.push("boom"); throw new Error("it broke"); } }), fake("calm", { inRound: true, run: async () => { ran.push("calm"); return { ok: true, summary: "done" }; } })];
  const o = await stepRound(mk(w, { steps }), depsFor(w));
  assert.deepEqual(ran, ["boom", "calm"]);
  assert.equal(w.runs.length, 0, "nothing is started as a unit");
  assert.equal(w.state.steps.boom.failuresInRow, 1); assert.match(w.state.steps.boom.lastError, /it broke/);
  assert.equal(w.state.steps.calm.lastOk, true);
  assert.equal(o.errors.length, 0);
});

test("a disabled step is not started, not collected and never told", async () => {
  const w = world({ steps: { alpha: { enabled: false } } });
  await stepRound(mk(w), depsFor(w));
  assert.equal(w.runs.length, 0);
  w.state.steps.alpha = { ...w.state.steps.alpha, failuresInRow: 9, lastError: "x" };
  assert.deepEqual(ownerNotes(w.state, mk(w).steps, w.settings), []);
  assert.equal(stepConfig(w.settings, fake("alpha")).enabled, false);
  assert.equal(stepConfig({ server: { state_dir: "/s" }, steps: { alpha: { every_minutes: 3, max_minutes: 4 } } }, fake("alpha")).every, 3, "the cadence can be set in the settings");
});

test("a dry run starts nothing", async () => {
  const w = world(), d = depsFor(w);
  const steps = [fake("alpha"), fake("inline", { inRound: true, run: async () => { w.runs.push("ran inline"); return { ok: true }; } })];
  const o = await stepRound(mk(w, { dry: true, steps }), d);
  assert.deepEqual(w.runs, []);
  assert.deepEqual(o.launched, []);
});

test("`driver.mjs --step <name>` runs one step and writes its last.json; a dry run writes nothing; a step that throws still leaves a failed result", async () => {
  const w = world();
  const base = { settings: w.settings, main: {}, projects: [], env: {}, settingsDir: "/etc/x", dry: false, argv: [] };
  const r = await runStep(fake("alpha", { run: async ctx => ({ ok: true, summary: `state ${path.basename(ctx.stateDir)}`, halt: { key: "k", words: "w", clear: "c" } }) }), base);
  assert.equal(r.ok, true); assert.equal(r.summary, "state alpha"); assert.equal(r.halt.key, "k");
  assert.deepEqual(JSON.parse(fs.readFileSync(lastFile(w.settings, "alpha"), "utf8")).halt, { key: "k", words: "w", clear: "c" });
  const w2 = world();
  await runStep(fake("alpha"), { ...base, settings: w2.settings, dry: true });
  assert.equal(fs.existsSync(lastFile(w2.settings, "alpha")), false);
  const bad = await runStep(fake("alpha", { run: async () => { throw new Error("nope"); } }), { ...base, settings: w2.settings });
  assert.equal(bad.ok, false); assert.match(bad.error, /nope/);
  assert.equal(JSON.parse(fs.readFileSync(lastFile(w2.settings, "alpha"), "utf8")).ok, false);
  const seen = []; await runStep(fake("alpha", { run: async ctx => { seen.push([ctx.clearHalt, ctx.argv, ctx.settingsDir, ctx.dry]); return { ok: true }; } }), { ...base, settings: w2.settings, argv: ["--step", "alpha", "--clear-halt"], clearHalt: true });
  assert.deepEqual(seen, [[true, ["--step", "alpha", "--clear-halt"], "/etc/x", false]], "the step is given argv, clearHalt, settingsDir and dry");
});

test("status.json says what each step did", () => {
  const w = world();
  w.state.steps = { alpha: { firstSeenAt: NOW - 3 * 60 * MIN, lastRunAt: NOW - MIN, lastOk: false, failuresInRow: 3, lastError: "boom", halts: { k: { words: "w", clear: "c", since: NOW - 60 * MIN } } } };
  const steps = [fake("alpha"), fake("beta")];
  const st = stepStatus(w.state, steps, w.settings, { alpha: {} });
  assert.deepEqual(st.alpha, { enabled: true, lastRun: new Date(NOW - MIN).toISOString(), lastOk: false, running: true, failuresInRow: 3, halt: ["k"] });
  assert.deepEqual(st.beta, { enabled: true, lastRun: null, lastOk: null, running: false, failuresInRow: 0, halt: [] });
});

test("steps.mjs can send nobody anything and removes no pause: it imports nothing that delivers, and no runtime file removes a PAUSE", () => {
  const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
  const root = path.join(here, "..");
  const src = fs.readFileSync(path.join(root, "steps.mjs"), "utf8");
  for (const mod of ["delivery", "facts", "act", "duties", "ai", "onduty", "causes", "rescues"]) assert.ok(!new RegExp(`from\\s+["']\\./${mod}\\.mjs["']`).test(src), `steps.mjs does not import ${mod}`);
  for (const f of ["driver.mjs", "steps.mjs", "install.mjs", "cli.mjs"]) {
    const t = fs.readFileSync(path.join(root, f), "utf8");
    assert.ok(!/(rmSync|unlinkSync|rmdirSync)\([^)]*PAUSE/.test(t), `${f} never removes a PAUSE file`);
  }
});

test("`driver.mjs --step <name> --clear-halt <key> --owner-said ... --owner-ref ...` calls the step's own clearHalt and never run(); a manual run refuses while the step's unit is active, the scheduled child does not", async () => {
  const { cli } = await import("../driver.mjs");
  const envBefore = { ...process.env }; // the command puts the settings into the environment: the other tests get theirs back
  try {
  const src = JSON.parse(fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "settings.example.json"), "utf8"));
  const dir = tmp(); fs.mkdirSync(path.join(dir, "projects"));
  const d = src["driver.json"]; d.server.state_dir = path.join(dir, "state");
  fs.writeFileSync(path.join(dir, "driver.json"), JSON.stringify(d)); fs.writeFileSync(path.join(dir, "projects", "owner--repository.json"), JSON.stringify(src["projects/owner--repository.json"]));
  const calls = [];
  const mod = { ...fake("beta", { run: async ctx => { calls.push(["run", ctx.clearHalt]); return { ok: true, summary: "ran" }; } }), module: { clearHalt: async (ctx, key, o) => { calls.push(["clear", key, o.ownerSaid, o.ownerRef, ctx.settingsDir, ctx.clearHaltCommand("beta", "k")]); return { ok: true, summary: "cleared" }; } } };
  const said = [], io = { found: { steps: [mod], errors: [] }, log: l => said.push(l), err: l => said.push(l), isActive: () => false };
  assert.equal(await cli(["--step", "beta", "--clear-halt", "scenarios-lost", "--owner-said", "yes, run them", "--owner-ref", "msg 42", "--settings-dir", dir], io), 0);
  assert.deepEqual(calls.at(-1).slice(0, 5), ["clear", "scenarios-lost", "yes, run them", "msg 42", dir]);
  assert.match(calls.at(-1)[5], /driver\.mjs --step beta --clear-halt k --settings-dir /, "the command a halt's brief carries is built from the settings");
  assert.equal(calls.filter(c => c[0] === "run").length, 0, "run() is not called for a clear");
  assert.equal(fs.existsSync(lastFile({ server: { state_dir: d.server.state_dir } }, "beta")), false, "a clear is not a run: no last.json");
  assert.equal(await cli(["--step", "beta", "--settings-dir", dir], io), 0);
  assert.equal(calls.at(-1)[0], "run");
  assert.equal(await cli(["--step", "beta", "--settings-dir", dir], { ...io, isActive: () => true }), 3);
  assert.match(said.at(-1), /running right now/);
  assert.equal(await cli(["--step", "beta", "--scheduled", "--settings-dir", dir], { ...io, isActive: () => true }), 0, "the runner's own child holds the unit and runs");
  assert.equal(await cli(["--step", "nope", "--settings-dir", dir], io), 2);
  } finally { for (const k of Object.keys(process.env)) if (!(k in envBefore)) delete process.env[k]; Object.assign(process.env, envBefore); }
});

