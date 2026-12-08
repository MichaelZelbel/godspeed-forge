// node driver/test/steps/test-steps-engine.mjs   (no network, no AI)
// The driver's steps since the Forge 0.4.0: exactly the five plain steps are in the folder, each says what it is for
// the owner, its cadence, its settings and run; and nothing of the first owner's is in the general steps.
// test cases: 3
import fs from "node:fs"; import path from "node:path"; import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { testCase } from "../../../test/cases.mjs";
import { discoverSteps } from "../../steps.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const stepsDir = path.join(here, "..", "..", "steps");

testCase("the steps folder holds exactly the six plain steps: trust, owner-questions, owner-releases, stage, keep-main-green and workspace-cleanup");
const found = await discoverSteps(stepsDir);
assert.deepEqual(found.errors, []);
assert.deepEqual(found.steps.map(s => s.name).sort(), ["keep-main-green", "owner-questions", "owner-releases", "stage", "trust", "workspace-cleanup"]);
assert.deepEqual(fs.readdirSync(stepsDir).filter(n => n.endsWith(".mjs")).sort(), ["keep-main-green.mjs", "owner-questions.mjs", "owner-releases.mjs", "stage.mjs", "trust.mjs", "workspace-cleanup.mjs"], "no questions, test-machine or plan step is left");

testCase("every step exports its cadence, a phrase for the owner, its settings and run");
for (const s of found.steps) {
  const { STEP, SETTINGS, run } = s.module;
  assert.equal(typeof run, "function", s.name);
  assert.ok(Number.isFinite(STEP.everyMinutes) && STEP.everyMinutes > 0 && Number.isFinite(STEP.maxMinutes) && STEP.maxMinutes > 0, `${s.name}: a cadence and a time limit`);
  assert.equal(STEP.inRound, false, `${s.name} runs in its own unit`);
  assert.ok(typeof STEP.forOwner === "string" && /^the /.test(STEP.forOwner) && !/step|owner-|keep-main-green/.test(STEP.forOwner), `${s.name}: "${STEP.forOwner}" says what it is in plain words`);
  assert.ok(SETTINGS.length && SETTINGS.every(x => typeof x.key === "string" && x.meaning && typeof x.required === "boolean"), `${s.name}: every setting says what it is and whether it is needed`);
  assert.ok(SETTINGS.every(x => x.required || "default" in x), `${s.name}: an optional setting says its default`);
  assert.ok(!SETTINGS.some(x => /^(ai|budget)\./.test(x.key) || /\.(agent|model|models)$/.test(x.key)), `${s.name}: no setting of an AI`);
}

testCase("nothing of the first owner is in the general steps (trust, owner-questions, owner-releases and their folders)");
{
  const files = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); e.isDirectory() ? walk(f) : files.push(f); } };
  for (const own of ["trust.mjs", "trust", "owner-questions.mjs", "owner-releases.mjs", "owner", "questions"]) { const f = path.join(stepsDir, own); if (!fs.existsSync(f)) continue; fs.statSync(f).isDirectory() ? walk(f) : files.push(f); }
  const banned = [/MichaelZelbel/, /\/home\/godspeed-forge/, /godspeed-archon/, /\/[\w./-]*keys\.env/, /\/usr\/local\/lib\/godspeed-forge\/godspeed-dev/, /\b1001\b/, /\bMichael\b/, /mc-vps|AX41/];
  for (const f of files) { const t = fs.readFileSync(f, "utf8"); for (const re of banned) assert.ok(!re.test(t), `${path.relative(stepsDir, f)} holds ${re}`); }
  assert.ok(files.length >= 8, `the files were found (${files.length})`);
}
