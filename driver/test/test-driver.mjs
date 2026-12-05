// node driver/test/test-driver.mjs   (offline: the steps, systemd and the bridge to Godspeed are stand-ins)
// The factory driver since the Forge 0.4.0: one plain round runs the steps, records what they did, and tells the owner once
// when a step stopped itself or keeps failing. It starts no AI, repairs nothing and restarts nothing.
import { test } from "./harness.mjs";
import { enforceReadOnly, refused } from "../readonly.mjs";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { round, takeLock, describe, ownerNotes, cli, FAILURES_TO_TELL, LOCK_STALE_MINUTES } from "../driver.mjs";
import { lastFile } from "../steps.mjs";

const MIN = 60000, NOW = Date.parse("2026-12-05T10:00:00Z");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "fd-round-"));
const step = (name, o = {}) => ({ name, STEP: { name, everyMinutes: 10, maxMinutes: 30, inRound: !!o.inRound, ...(o.forOwner ? { forOwner: o.forOwner } : {}) }, SETTINGS: [], run: o.run || (async () => ({ ok: true, summary: "fine" })), module: {} });
function fixture(steps = [step("alpha", { forOwner: "the watch on your releases" })]) {
  const root = tmp(), stateDir = path.join(root, "state");
  const runs = [], sent = [];
  const settings = { server: { state_dir: stateDir, node: "/usr/bin/node" }, steps: {} };
  const ctx = { settings, settingsDir: "/etc/example", steps, main: {}, projects: [], env: {}, log: () => {} };
  const stepDeps = { isActive: () => false, unitResult: () => "", readJson: f => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } }, systemdRun: argv => { runs.push(argv); return { status: 0, stderr: "" }; } };
  const bridge = { up: true };
  const godspeed = async () => { if (!bridge.up) throw new Error("Godspeed did not answer"); return { sendToOwner: async (text, o) => { sent.push({ text, id: o.id }); return { sent: true }; } }; };
  const at = ms => ({ now: () => ms, stepDeps, godspeed });
  const writeLast = (name, r) => { const f = lastFile(settings, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify({ name, ...r })); };
  const read = n => JSON.parse(fs.readFileSync(path.join(stateDir, n), "utf8"));
  return { root, stateDir, settings, ctx, runs, sent, bridge, at, writeLast, read };
}

test("a round starts the steps that are due, collects what they wrote, and records it: state.json, status.json and one line per thing it did", async () => {
  const f = fixture();
  const out = await round(f.ctx, f.at(NOW));
  assert.deepEqual(out.launched, ["alpha"]);
  assert.equal(f.runs.length, 1);
  assert.ok(f.runs[0].includes("--step") && f.runs[0].includes("alpha") && f.runs[0].includes("--scheduled"), "the step runs in its own unit, through the driver");
  f.writeLast("alpha", { startedAt: new Date(NOW).toISOString(), endedAt: new Date(NOW + MIN).toISOString(), ok: true, summary: "all fine" });
  const two = await round(f.ctx, f.at(NOW + 2 * MIN));
  assert.deepEqual(two.collected.map(c => [c.name, c.ok, c.summary]), [["alpha", true, "all fine"]]);
  assert.deepEqual(two.launched, [], "not due again yet");
  assert.equal(f.read("state.json").steps.alpha.lastOk, true);
  const status = f.read("status.json");
  assert.deepEqual(status.steps.alpha, { enabled: true, lastRun: new Date(NOW + MIN).toISOString(), lastOk: true, running: false, failuresInRow: 0, halt: [] });
  assert.deepEqual(status.told, []);
  const lines = fs.readFileSync(path.join(f.stateDir, "decisions.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.deepEqual(lines.map(l => l.kind), ["step started", "step finished"]);
  assert.deepEqual(f.sent, [], "a good run tells nobody anything");
});

test("two rounds at once: a live round's lock stops the second; a dead round's lock, an old one and an unreadable one are taken over", async () => {
  const dir = tmp();
  const release = takeLock(dir);
  assert.ok(release);
  const at = new Date().toISOString();
  fs.writeFileSync(path.join(dir, "round.lock"), JSON.stringify({ pid: process.ppid, at })); // a live process holds it
  assert.equal(takeLock(dir), null);
  fs.writeFileSync(path.join(dir, "round.lock"), JSON.stringify({ pid: 2147483646, at })); // nobody has this pid
  const again = takeLock(dir);
  assert.ok(again, "a dead round's lock is taken over");
  again();
  assert.equal(fs.existsSync(path.join(dir, "round.lock")), false);
  // a round that died in a crash or a reboot: its pid may belong to another process by now, so its age decides
  fs.writeFileSync(path.join(dir, "round.lock"), JSON.stringify({ pid: process.ppid, at: new Date(Date.now() - (LOCK_STALE_MINUTES * 60000 + 1000)).toISOString() }));
  const old = takeLock(dir);
  assert.ok(old, `a lock older than ${LOCK_STALE_MINUTES} minutes is taken over even when its pid is alive`);
  old();
  fs.writeFileSync(path.join(dir, "round.lock"), JSON.stringify({ pid: process.ppid, at: new Date(Date.now() - (LOCK_STALE_MINUTES - 1) * 60000).toISOString() }));
  assert.equal(takeLock(dir), null, "a younger one still holds");
  fs.writeFileSync(path.join(dir, "round.lock"), JSON.stringify({ pid: process.ppid, at: "x" }));
  const unreadable = takeLock(dir);
  assert.ok(unreadable, "a lock without a time it was taken is taken over");
  unreadable();
  const f = fixture();
  fs.mkdirSync(f.stateDir, { recursive: true });
  fs.writeFileSync(path.join(f.stateDir, "round.lock"), JSON.stringify({ pid: process.ppid, at }));
  assert.deepEqual(await round(f.ctx, f.at(NOW)), { busy: true });
  assert.equal(f.runs.length, 0);
});

test("a halt and a step that keeps failing are each told to the owner once, in plain words; told again only after the condition ended and came back", async () => {
  const f = fixture([step("alpha", { forOwner: "the watch on your releases" }), step("beta")]);
  await round(f.ctx, f.at(NOW));
  f.writeLast("alpha", { endedAt: new Date(NOW + MIN).toISOString(), ok: true, summary: "stopped itself", halt: { key: "unreadable", words: "its record of the release could not be read", clear: "x" } });
  f.writeLast("beta", { endedAt: new Date(NOW + MIN).toISOString(), ok: true, summary: "fine" });
  await round(f.ctx, f.at(NOW + 2 * MIN));
  assert.deepEqual(f.sent.map(s => s.text), ["The watch on your releases stopped: its record of the release could not be read."]);
  assert.ok(f.sent.every(s => /^forge-driver-/.test(s.id)));
  // beta fails FAILURES_TO_TELL times
  for (let i = 1; i <= FAILURES_TO_TELL; i++) {
    const t = NOW + (2 + 11 * i) * MIN;
    await round(f.ctx, f.at(t));
    f.writeLast("beta", { endedAt: new Date(t + MIN).toISOString(), ok: false, summary: "no", error: `GitHub answered 50${i}` });
    f.writeLast("alpha", { endedAt: new Date(t + MIN).toISOString(), ok: true, summary: "still stopped", halt: { key: "unreadable", words: "its record of the release could not be read", clear: "x" } });
    await round(f.ctx, f.at(t + 2 * MIN));
  }
  assert.deepEqual(f.sent.map(s => s.text), [
    "The watch on your releases stopped: its record of the release could not be read.",
    `One of the Forge's jobs has failed ${FAILURES_TO_TELL} times in a row. The last error: GitHub answered 50${FAILURES_TO_TELL}.`,
  ], "the halt that still holds is not told again; the failing step is told once");
  assert.deepEqual(f.read("status.json").told.length, 2);
  // alpha runs without its halt: forgotten; it comes back: told again
  let t = NOW + 60 * MIN;
  await round(f.ctx, f.at(t));
  f.writeLast("alpha", { endedAt: new Date(t + MIN).toISOString(), ok: true, summary: "fine" });
  await round(f.ctx, f.at(t + 2 * MIN));
  t += 11 * MIN;
  await round(f.ctx, f.at(t));
  f.writeLast("alpha", { endedAt: new Date(t + MIN).toISOString(), ok: true, summary: "stopped again", halt: { key: "unreadable", words: "its record of the release could not be read", clear: "x" } });
  await round(f.ctx, f.at(t + 2 * MIN));
  assert.equal(f.sent.filter(s => /watch on your releases/.test(s.text)).length, 2, "a new halt is a new thing to tell");
});

test("when Godspeed cannot be reached the note is kept and tried again next round, and the round itself never fails", async () => {
  const f = fixture();
  await round(f.ctx, f.at(NOW));
  f.writeLast("alpha", { endedAt: new Date(NOW + MIN).toISOString(), ok: true, summary: "stopped", halt: { key: "k", words: "the release record is gone", clear: "x" } });
  f.bridge.up = false;
  const out = await round(f.ctx, f.at(NOW + 2 * MIN));
  assert.match(out.bridgeError, /did not answer/);
  assert.deepEqual(f.sent, []);
  assert.ok(fs.readFileSync(path.join(f.stateDir, "decisions.jsonl"), "utf8").includes("could not tell the owner"));
  f.bridge.up = true;
  await round(f.ctx, f.at(NOW + 7 * MIN));
  assert.deepEqual(f.sent.map(s => s.text), ["The watch on your releases stopped: the release record is gone."]);
});

test("a corrupt state file is moved aside and rebuilt", async () => {
  const f = fixture();
  fs.mkdirSync(f.stateDir, { recursive: true });
  fs.writeFileSync(path.join(f.stateDir, "state.json"), "{ this is not json");
  const out = await round(f.ctx, f.at(NOW));
  assert.deepEqual(out.launched, ["alpha"]);
  assert.ok(fs.readdirSync(f.stateDir).some(n => n.startsWith("state.json.corrupt-")), "the corrupt file was kept aside");
  assert.equal(f.read("state.json").steps.alpha.launchedAt, NOW);
});

test("a step that throws inside the round is a failed run and never stops the round or the other steps", async () => {
  const f = fixture([step("boom", { inRound: true, run: async () => { throw new Error("it broke"); } }), step("alpha")]);
  const out = await round(f.ctx, f.at(NOW));
  assert.deepEqual(out.collected.map(c => [c.name, c.ok]), [["boom", false]]);
  assert.deepEqual(out.launched, ["alpha"]);
  assert.match(f.read("state.json").steps.boom.lastError, /it broke/);
});

const snapshot = dir => { const out = {}; const walk = d => { for (const n of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, n.name); if (n.isDirectory()) walk(p); else out[path.relative(dir, p)] = crypto.createHash("sha1").update(fs.readFileSync(p)).digest("hex"); } }; walk(dir); return out; };
test("a dry run is safe beside a driver that still runs on the same state folder: it starts no step and no unit, sends nothing, changes no file, and says what it would do", async () => {
  const runs = [];
  const f = fixture([step("alpha", { run: async () => { runs.push("ran"); return { ok: true }; } }), step("inl", { inRound: true, run: async () => { runs.push("ran inline"); return { ok: true }; } })]);
  fs.mkdirSync(path.join(f.stateDir, "steps", "alpha"), { recursive: true });
  const halted = { steps: { alpha: { firstSeenAt: NOW - 60 * MIN, lastRunAt: Date.parse("2026-12-05T09:00:00Z"), lastOk: true, failuresInRow: 0, halts: { k: { words: "the record is gone", clear: "x", since: NOW - 60 * MIN } } } }, told: {} };
  for (const [n, t] of [["state.json", JSON.stringify(halted)], ["decisions.jsonl", ""], ["status.json", "{\"at\":\"2026-12-05T09:00:00Z\"}"], ["steps/alpha/last.json", "{\"ok\":true,\"endedAt\":\"2026-12-05T09:00:00Z\"}"]]) fs.writeFileSync(path.join(f.stateDir, n), t);
  const before = snapshot(f.stateDir);
  const restore = enforceReadOnly(), attempts = refused.length;
  let out;
  try { out = await round({ ...f.ctx, dry: true }, { ...f.at(NOW), stepDeps: { systemdRun: () => { runs.push("systemd-run"); return { status: 0 }; }, isActive: () => false, unitResult: () => "", readJson: () => null } }); }
  finally { restore(); }
  assert.deepEqual(runs, [], "no step and no unit was started");
  assert.deepEqual(f.sent, [], "nothing was sent");
  assert.deepEqual(snapshot(f.stateDir), before, "not one file of the shared state folder changed");
  assert.equal(refused.length, attempts, "the read-only lock never had to refuse anything");
  const said = describe(out);
  assert.match(said, /^ {2}step alpha: last run fine at 2026-12-05 09:00Z; would launch forge-step-alpha$/m, "one line per step: its last result and what the round would do");
  assert.match(said, /^ {2}step inl: never ran; inline: would run in this round$/m);
  assert.equal(ownerNotes(halted, f.ctx.steps, f.settings).length, 1);
  // the lock itself: a write outside the temporary folder, and a command that changes something, are refused
  const restore2 = enforceReadOnly();
  try {
    assert.throws(() => fs.writeFileSync("/var/lib/definitely-not-here/x", "x"), /dry run: refused/);
    const cp = await import("node:child_process");
    assert.throws(() => cp.spawnSync("systemd-run", ["--unit=x", "true"]), /dry run: refused/);
    assert.throws(() => cp.spawnSync("systemctl", ["start", "x.service"]), /dry run: refused/);
    assert.throws(() => cp.spawnSync("gh", ["api", "-X", "PATCH", "repos/o/r/issues/1"]), /dry run: refused/);
    assert.throws(() => cp.spawnSync("git", ["-C", "/x", "push"]), /dry run: refused/);
    fs.writeFileSync(path.join(f.root, "inside-tmp.txt"), "scratch is allowed");
    // the release records are written through node:fs/promises: refused there too, also through a named import
    const fsp = await import("node:fs/promises");
    await assert.rejects(fsp.writeFile("/var/lib/definitely-not-here/x", "x"), /dry run: refused writeFile/);
    await assert.rejects(fsp.default.rename(path.join(f.root, "inside-tmp.txt"), "/var/lib/definitely-not-here/y"), /dry run: refused rename/);
    await assert.rejects(fsp.mkdir("/var/lib/definitely-not-here", { recursive: true }), /dry run: refused mkdir/);
    await fsp.writeFile(path.join(f.root, "inside-tmp-2.txt"), "scratch is allowed");
    // GitHub through fetch: a write is refused before it leaves; reading, a GraphQL query and an App token's minting are not
    await assert.rejects(globalThis.fetch("http://127.0.0.1:9/repos/o/r/git/refs", { method: "POST", body: "{}" }), /dry run: refused POST/);
    await assert.rejects(globalThis.fetch("http://127.0.0.1:9/graphql", { method: "POST", body: JSON.stringify({ query: "mutation { x }" }) }), /dry run: refused POST/);
    for (const [url, init] of [["http://127.0.0.1:9/repos/o/r", undefined], ["http://127.0.0.1:9/graphql", { method: "POST", body: "{\"query\":\"{ viewer { login } }\"}" }], ["http://127.0.0.1:9/app/installations/7/access_tokens", { method: "POST" }]]) {
      await assert.rejects(globalThis.fetch(url, init), e => !/dry run/.test(e.message), `${url} goes through (and finds nothing listening)`);
    }
  } finally { restore2(); }
});

test("the command: a round says in one line what it did; --dry-run says what it would do; settings that cannot be read stop it with their reason", async () => {
  const envBefore = { ...process.env }; // the command puts the settings into the environment: the other tests get theirs back
  try {
    const example = JSON.parse(fs.readFileSync(new URL("../settings.example.json", import.meta.url), "utf8"));
    const dir = tmp(); fs.mkdirSync(path.join(dir, "projects"));
    const d = example["driver.json"]; d.server.state_dir = path.join(dir, "state");
    fs.writeFileSync(path.join(dir, "driver.json"), JSON.stringify(d)); fs.writeFileSync(path.join(dir, "projects", "owner--repository.json"), JSON.stringify(example["projects/owner--repository.json"]));
    const said = [];
    const runs = [];
    const io = { found: { steps: [step("alpha")], errors: [] }, log: l => said.push(l), err: l => said.push(l), guard: () => () => {}, deps: { stepDeps: { isActive: () => false, unitResult: () => "", readJson: () => null, systemdRun: argv => { runs.push(argv); return { status: 0 }; } }, godspeed: async () => ({ sendToOwner: async () => ({}) }) } };
    assert.equal(await cli(["--settings-dir", dir], io), 0);
    assert.match(said.at(-1), /^round: 0 step run\(s\) collected, 1 started \(alpha\)$/);
    assert.equal(runs.length, 1);
    assert.equal(await cli(["--dry-run", "--settings-dir", dir], io), 0);
    assert.match(said.at(-1), /^The round would do this:\n {2}step alpha: /);
    assert.equal(runs.length, 1, "the dry run started nothing");
    assert.equal(await cli(["--settings-dir", path.join(dir, "nowhere")], io), 1);
    assert.match(said.at(-1), /cannot be read/);
  } finally { for (const k of Object.keys(process.env)) if (!(k in envBefore)) delete process.env[k]; Object.assign(process.env, envBefore); }
});
