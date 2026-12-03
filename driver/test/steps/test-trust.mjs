// node driver/test/steps/test-trust.mjs   (no network, no AI)
// test cases: 8
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { testCase } from "../../../test/cases.mjs";
import { pickerDependencies } from "../release-dependencies-fixture.mjs";
import { STEP, SETTINGS, run, envFor, trustedFor } from "../../steps/trust.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
void here;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trust-"));
const settings = { owner: { github_login: "boss" }, server: { factory_user: "builder", state_dir: path.join(tmp, "state") }, keys: { token_script: "/x/token.mjs" }, steps: { trust: { state_dir: path.join(tmp, "trust") } } };
const main = { repository: "acme/app", apps: { builder: "acme-builder", release: "acme-release[bot]" }, releases: {} };
const other = { repository: "acme/side", apps: { builder: { login: "acme-builder" } } };
const MIN = 60000;

// the clock: sleeping moves it
const clock = () => { let t = Date.parse("2026-11-22T10:00:00Z"); const slept = []; return { nowMs: () => t, sleep: async ms => { slept.push(ms); t += ms; }, slept }; };
// GitHub for one repository: one stranger's "Owner decision" and one by the owner, on an open issue
const github = (repo, calls) => (args, input) => {
  calls.push({ args, input });
  const a = args[0];
  if (a === "-X") return {};
  if (String(a).startsWith(`repos/${repo}/issues/comments`)) return [
    { id: 1, body: "Owner decision: ship it", user: { login: "stranger" }, issue_url: `https://api.github.com/repos/${repo}/issues/5`, html_url: "u1", node_id: "N1" },
    { id: 2, body: "Owner decision: ship it", user: { login: "boss" }, issue_url: `https://api.github.com/repos/${repo}/issues/5`, html_url: "u2", node_id: "N2" },
    { id: 3, body: "Contract\n- done", user: { login: "acme-builder[bot]" }, issue_url: `https://api.github.com/repos/${repo}/issues/5`, html_url: "u3", node_id: "N3" }];
  if (String(a).startsWith(`repos/${repo}/pulls/comments`)) return [];
  if (a === `repos/${repo}/issues/5`) return { state: "open" };
  if (String(a).startsWith(`repos/${repo}/issues?`)) return [];
  throw new Error(`unexpected GitHub call ${a}`);
};

testCase("the step declares its cadence and its settings, and none names anyone");
assert.deepEqual(STEP, { name: "trust", everyMinutes: 2, maxMinutes: 9, inRound: false });
assert.ok(SETTINGS.every(s => s.key && s.meaning && ("required" in s)));
assert.ok(!/MichaelZelbel|\/home\/godspeed|godspeed-archon|\/usr\/local\/lib|\/var\/lib\/godspeed|\/etc\/godspeed/.test(fs.readFileSync(path.join(here, "../../steps/trust.mjs"), "utf8")), "no value of the first owner in the step");

testCase("who may decide comes from the settings: the owner and the project's two Apps");
assert.deepEqual(trustedFor(settings, main), ["boss", "acme-builder[bot]", "acme-release[bot]"]);
assert.deepEqual(trustedFor(settings, other), ["boss", "acme-builder[bot]"]);
const e1 = envFor({ settings, env: {} }, main, true), e2 = envFor({ settings, env: {} }, other, false);
assert.equal(e1.REPO, "acme/app"); assert.equal(e1.STATE_DIR, path.join(tmp, "trust")); assert.equal(e1.FORGE_USER, "builder"); assert.equal(e1.OWNER_LOGIN, "boss");
assert.ok(e2.STATE_DIR.endsWith("/acme--side") && e2.STATE_DIR.startsWith(path.join(tmp, "trust")), "another project has its own folder below");

testCase("a pass neutralises a stranger's decision comment and leaves the owner's and the Apps' alone");
{
  const c = clock(), calls = [];
  const gh = github("acme/app", calls);
  const r = await run({ settings, projects: [main], main, env: {}, ...c, maxMinutes: 1, deps: { trustGh: gh } });
  assert.equal(r.ok, true, r.summary);
  const patches = calls.filter(x => x.args[0] === "-X");
  assert.equal(patches.length, 1, "one comment neutralised");
  assert.match(patches[0].args[2], /issues\/comments\/1$/);
  assert.match(patches[0].input, /may not decide/);
  assert.ok(fs.existsSync(path.join(tmp, "trust", "trust.json")), "its own cursor file");
  assert.match(fs.readFileSync(path.join(tmp, "trust", "decisions.jsonl"), "utf8"), /untrusted comment neutralised/);
}

testCase("one run repeats the pass every two minutes and stops at nine");
{
  const c = clock(), passes = [];
  const gh = (args) => { if (String(args[0]).startsWith("repos/acme/app/issues/comments")) passes.push(c.nowMs()); return []; };
  const r = await run({ settings: { ...settings, steps: { trust: { state_dir: path.join(tmp, "cadence") } } }, projects: [main], main, env: {}, ...c, deps: { trustGh: gh } });
  assert.equal(r.ok, true);
  assert.equal(passes.length, 5, "passes at 0, 2, 4, 6 and 8 minutes");
  assert.deepEqual(passes.map(t => (t - passes[0]) / MIN), [0, 2, 4, 6, 8]);
  assert.deepEqual(c.slept, [2 * MIN, 2 * MIN, 2 * MIN, 2 * MIN], "no wait after the last one: ten minutes is past the maximum");
  // a failing pass is a failure of the step, not a halt, and the next pass still happens
  const c2 = clock(); let n = 0;
  const bad = () => { n++; throw new Error("GitHub is down"); };
  const f = await run({ settings: { ...settings, steps: { trust: { state_dir: path.join(tmp, "bad") } } }, projects: [main], main, env: {}, ...c2, deps: { trustGh: bad } });
  assert.equal(f.ok, false); assert.equal(f.halt, undefined); assert.match(f.error, /GitHub is down/);
  assert.ok(n >= 5, "it kept its cadence");
}

testCase("the main project keeps the old state folder by its repository, whatever the order, and a project with trust false is left alone");
{
  const seen = [];
  const gh = (args) => { const m = /^repos\/([^/]+\/[^/]+)\/issues\/comments/.exec(String(args[0])); if (m && !seen.includes(m[1])) seen.push(m[1]); return []; };
  const off = { repository: "acme/off", trust: false, apps: {} };
  const c = clock();
  const st = { ...settings, steps: { trust: { state_dir: path.join(tmp, "order") } } };
  const r = await run({ settings: st, projects: [other, off, main], main, env: {}, ...c, maxMinutes: 1, deps: { trustGh: gh } });
  assert.equal(r.ok, true);
  assert.deepEqual(seen, ["acme/app", "acme/side"], "the main project first, the one with trust false never");
  assert.ok(fs.existsSync(path.join(tmp, "order", "trust.json")), "the main project's cursor is the old file");
  assert.ok(fs.existsSync(path.join(tmp, "order", "acme--side", "trust.json")), "the other project has its own folder");
  assert.ok(!fs.existsSync(path.join(tmp, "order", "acme--off")));
  assert.equal(envFor({ settings: st, env: {} }, main, main.repository === main.repository).STATE_DIR, path.join(tmp, "order"));
}

testCase("who may decide travels with each pass: the owner and that project's Apps, project by project");
{
  const c = clock(); const seen = {};
  const gh = repo => args => { const m = /^repos\/([^/]+\/[^/]+)\/issues\/comments/.exec(String(args[0])); if (m) seen[m[1]] = (seen[m[1]] || 0) + 1; return []; };
  assert.deepEqual(envFor({ settings, env: {} }, main, true).TRUSTED_LOGINS, ["boss", "acme-builder[bot]", "acme-release[bot]"]);
  assert.deepEqual(envFor({ settings, env: {} }, other, false).TRUSTED_LOGINS, ["boss", "acme-builder[bot]"]);
  assert.equal(envFor({ settings, env: {} }, main, true).OWNER_LOGIN, "boss");
  // a comment of the main project's release App is a stranger's on the side project
  const calls = [];
  const gh2 = (args, input) => {
    calls.push({ args, input });
    const a = String(args[0]);
    if (a === "-X") return {};
    if (/issues\/comments/.test(a) && a.includes("acme/side")) return [{ id: 9, body: "Owner decision: x", user: { login: "acme-release[bot]" }, issue_url: "https://api.github.com/repos/acme/side/issues/3", html_url: "u", node_id: "N" }];
    if (a === "repos/acme/side/issues/3") return { state: "open" };
    return [];
  };
  await run({ settings: { ...settings, steps: { trust: { state_dir: path.join(tmp, "perproject") } } }, projects: [main, other], main, env: {}, ...c, maxMinutes: 1, deps: { trustGh: gh2 } });
  assert.equal(calls.filter(x => x.args[0] === "-X").length, 1, "on the side project only its own App and the owner may decide");
  void gh; void seen;
}

testCase("without keys.env_file the keys file is keys.env in the settings folder");
{
  const e = envFor({ settings, env: {}, settingsDir: path.join(tmp, "cfg") }, main, true);
  assert.equal(e.KEYS_FILE, path.join(tmp, "cfg", "keys.env"));
  const e2 = envFor({ settings: { ...settings, keys: { ...settings.keys, env_file: "/k/own.env" } }, env: {}, settingsDir: "/cfg" }, main, true);
  assert.equal(e2.KEYS_FILE, "/k/own.env");
}

testCase("the installed trust step reconciles approved release issues after trust succeeds");
{
  const releases = path.join(tmp, "releases");
  const id = "acme-1.2.3-together";
  const dir = path.join(releases, id);
  fs.mkdirSync(path.join(dir, "tickets"), { recursive: true });
  fs.writeFileSync(path.join(dir, "plan.md"), "Repository: acme/app\nStatus: approved\nIssues: item 1 #10, 2 #20, 3 #30\n");
  const scope = path.join(dir, "scope-amendment.json");
  const deferral = deferredTickets => ({ release: id, version: "1.2.3", approvedBy: "the owner",
    words: "Move these tickets to the next release.", approvedAt: "2026-11-22", approvalRef: "owner approval", deferredTickets });
  fs.writeFileSync(path.join(dir, "tickets", "03-deferred.md"), "Ticket");
  fs.writeFileSync(path.join(dir, "tickets", "01peer.md"), "Ticket");
  fs.writeFileSync(scope, JSON.stringify(deferral(["03-deferred.md"])));
  const newer = path.join(releases, "acme-1.2.4-next");
  fs.mkdirSync(path.join(newer, "plan.md"), { recursive: true });
  const side = path.join(releases, "acme-1.2.5-side");
  fs.mkdirSync(side);
  fs.writeFileSync(path.join(side, "plan.md"), "Repository: acme/side\nStatus: approved\nIssues: item 1 #10, 2 #20\n");
  fs.writeFileSync(path.join(side, "staging.json"), JSON.stringify({ status: "installed", repository: "acme/side" }));
  const bodies = { 10: "", 20: "Depends on: [release peer #10], #30", 30: "Depends on: #10" };
  const sideBodies = { ...bodies };
  const writes = [], reads = [], log = [];
  let trusted = false, competing, overlap = false, denyRead = false, denyPatch = false;
  const gh = (args, input) => {
    const [endpoint, method, where] = args;
    if (endpoint === "-X") {
      const { body } = JSON.parse(input);
      writes.push({ method, where, body });
      if (method === "PATCH") {
        if (denyPatch && where.endsWith("/20")) throw new Error("patch refused");
        const target = where.startsWith("repos/acme/side/") ? sideBodies : bodies;
        target[where.split("/").at(-1)] = body;
      }
      return {};
    }
    const issue = /\/issues\/(\d+)$/.exec(endpoint);
    if (issue) {
      reads.push(Number(issue[1]));
      if (overlap && !competing) {
        overlap = false;
        competing = look();
      }
      if (denyRead && issue[1] === "40") throw new Error("read refused");
      const target = endpoint.startsWith("repos/acme/side/") ? sideBodies : bodies;
      return { number: Number(issue[1]), state: "open", body: target[issue[1]] };
    }
    if (endpoint.includes("/issues/comments?") && !trusted) throw new Error("trust unavailable");
    return [];
  };
  const c = clock(), hold = path.join(tmp, "HOLD");
  const look = extra => run({
    settings, main, env: { FD_RELEASES_DIR: releases, FD_PLAN_PATTERN: "^acme-", HOLD_FILE: hold }, ...c, maxMinutes: 1, deps: { trustGh: gh }, log: line => log.push(line), ...extra,
  });
  assert.equal((await look()).ok, false);
  assert.deepEqual(reads, []);
  trusted = true;
  fs.writeFileSync(hold, "held\n");
  assert.equal((await look()).ok, true);
  assert.deepEqual(reads, []);
  fs.unlinkSync(hold);
  assert.equal((await look({ dry: true })).ok, true);
  assert.equal(writes.length, 0);
  assert.ok(log.some(line => line.includes("would record same-release merge order on #20")));
  overlap = true;
  assert.equal((await look({ projects: [main, other] })).ok, true);
  assert.equal((await competing).ok, true);
  assert.ok(log.some(line => line.includes("one is going already")));
  assert.ok(log.some(line => line.includes("could not read plan for acme-1.2.4-next")));
  assert.equal((await look()).ok, true);
  assert.deepEqual(writes.map(w => [w.method, w.where]), [["PATCH", "repos/acme/app/issues/20"]]);
  assert.deepEqual(pickerDependencies(bodies[20]), [30]);
  assert.match(bodies[20], /Merges after: #10 /);
  assert.ok(!reads.includes(30));
  assert.equal(sideBodies[20], "Depends on: [release peer #10], #30");
  fs.rmSync(path.join(side, "plan.md"));
  fs.mkdirSync(path.join(side, "plan.md"));
  bodies[20] = "Depends on: #10, #30";
  await look();
  assert.equal(writes.length, 2, "an unreadable foreign plan permits the local PATCH");
  assert.equal(writes.at(-1).where, "repos/acme/app/issues/20");
  assert.deepEqual(pickerDependencies(writes.at(-1).body), [30]);
  writes.pop();

  const beforeCut = bodies[20];
  fs.rmSync(scope);
  fs.mkdirSync(scope);
  await look();
  fs.rmdirSync(scope);
  fs.writeFileSync(scope, JSON.stringify({ amendments: [{ deferredTickets: ["01peer.md"] }] }));
  await look();
  fs.writeFileSync(path.join(dir, "tickets", "01peer.txt"), "An unrelated file");
  fs.writeFileSync(scope, JSON.stringify(deferral(["01peer.txt"])));
  await look();
  fs.mkdirSync(path.join(dir, "tickets", "01ghost.md"));
  fs.writeFileSync(scope, JSON.stringify(deferral(["01ghost.md"])));
  await look();
  fs.writeFileSync(scope, "null");
  await look();
  fs.writeFileSync(scope, JSON.stringify({ deferredTickets: false, amendments: [deferral(["01peer.md"])] }));
  await look();
  fs.writeFileSync(scope, JSON.stringify({ ...deferral(["01peer.md"]), amendments: [null] }));
  await look();
  fs.writeFileSync(scope, JSON.stringify({ amendments: [deferral(["01peer.md", "03-deferred.md"])] }));
  fs.renameSync(path.join(dir, "tickets"), path.join(dir, "tickets-hold"));
  await look();
  fs.renameSync(path.join(dir, "tickets-hold"), path.join(dir, "tickets"));
  assert.equal(writes.length, 1, "unreadable or invalid scope cannot authorize changes");

  const tickets = path.join(dir, "tickets");
  fs.renameSync(tickets, tickets + "-actual");
  fs.symlinkSync(tickets + "-actual", tickets);
  fs.writeFileSync(scope, JSON.stringify(deferral(["01peer.md", "03-deferred.md"])));
  await look();
  fs.unlinkSync(tickets);
  fs.renameSync(tickets + "-actual", tickets);
  assert.equal(writes.length, 1, "a symlinked ticket directory cannot authorize a scope change");

  fs.rmdirSync(path.join(newer, "plan.md"));
  fs.writeFileSync(path.join(newer, "plan.md"), "Repository: acme/app\nStatus: approved\nIssues: item 1 #50, 2 #60\n");
  const staging = path.join(newer, "staging.json");
  fs.writeFileSync(staging, JSON.stringify({ status: "installed", scenarios: { result: "failed" } }));
  await look();
  assert.equal(writes.length, 1, "an installed version supersedes a previous release even with failed scenarios");
  fs.writeFileSync(path.join(newer, "plan.md"), "Repository: damaged/value/extra\n");
  for (const status of ["installed", "running", "passed", "failed"]) {
    fs.writeFileSync(staging, JSON.stringify({ status, repository: "acme/app", installedAt: "2026-11-22" }));
    await look();
    assert.equal(writes.length, 1, `${status} installation uses the durable repo despite a malformed plan`);
  }
  fs.rmSync(path.join(newer, "plan.md"));
  fs.mkdirSync(path.join(newer, "plan.md"));
  fs.writeFileSync(staging, JSON.stringify({ status: "installed", repository: "acme/app" }));
  await look();
  assert.equal(writes.length, 1, "durable repository identity preserves the cutoff when the plan cannot be read");
  fs.rmdirSync(path.join(newer, "plan.md"));
  await look();
  assert.equal(writes.length, 1, "a staging record also supersedes a missing plan");
  fs.writeFileSync(path.join(newer, "plan.md"), "Repository: acme/app\nStatus: approved\nIssues: item 1 #50, 2 #60\n");
  fs.rmSync(staging);
  fs.mkdirSync(staging);
  await look();
  fs.rmdirSync(staging);
  fs.writeFileSync(staging, "null");
  await look();
  fs.rmSync(path.join(newer, "plan.md"));
  await look();
  assert.equal(writes.length, 1, "ambiguous installations withhold older edits");
  assert.ok(log.some(line => line.includes("could not confirm installation for acme-1.2.4-next")));
  for (const evidence of [
    { foundRunning: { since: null } },
    { installCompleted: true },
    { installPending: true },
    { healthAfter: { version: "1.2.4" } },
    { failures: ["The stage file of 1.2.4 could not be written"] },
    { failures: ["The installer of 1.2.4 had not finished"] },
  ]) {
    fs.writeFileSync(staging, JSON.stringify({ status: "failed", repository: "acme/app", version: "1.2.4", ...evidence }));
    await look();
    assert.equal(writes.length, 1, JSON.stringify(evidence));
  }
  const earlier = path.join(releases, "acme-1.2.2-earlier");
  fs.mkdirSync(earlier);
  fs.writeFileSync(path.join(earlier, "plan.md"), "Repository: acme/side\n");
  fs.writeFileSync(path.join(earlier, "staging.json"),
    JSON.stringify({ status: "installed", repository: "acme/app", version: "1.2.4" }));
  fs.unlinkSync(staging);
  await look();
  assert.equal(writes.length, 1, "the staged version and repository take precedence over the folder and plan");
  fs.rmSync(earlier, { recursive: true });
  fs.writeFileSync(staging, JSON.stringify({ status: "failed", repository: "acme/app", failedAt: "2026-11-22" }));
  bodies[20] = beforeCut.replace(/Merges after: .*$/, "Depends on: #777 <!-- forge:release-dependency:#10 -->");
  await look();
  assert.deepEqual(pickerDependencies(writes.at(-1).body), [30, 777, 10], "a pre-install failure permits the PATCH and preserves the edited wait");
  assert.equal(writes.length, 2, "restoration needs just a body update");

  fs.writeFileSync(staging, JSON.stringify({ status: "installed", repository: "acme/app" }));
  fs.writeFileSync(path.join(dir, "tickets", "02-carried.md"), "Ticket");
  fs.writeFileSync(scope, JSON.stringify(deferral(["01peer.md", "02-carried.md", "03-deferred.md"])));
  const carriedPlan = path.join(releases, "acme-1.2.6-carried");
  fs.mkdirSync(carriedPlan);
  const carry = mapping => fs.writeFileSync(path.join(carriedPlan, "plan.md"),
    `Repository: acme/app\nStatus: approved\nIssues: ${mapping}\n`);
  bodies[20] = beforeCut;
  carry("item 1 #10, 2 #20");
  await look();
  assert.equal(bodies[20], beforeCut, "carrying both tickets forward keeps the peer note");
  carry("item 1 #20");
  await look();
  assert.deepEqual(pickerDependencies(bodies[20]), [30, 10], "carrying just the dependent restores its old wait");
  assert.equal(writes.length, 3);
  fs.rmSync(staging);
  fs.writeFileSync(scope, JSON.stringify(deferral(["03-deferred.md"])));
  carry("item 1 #20");
  bodies[20] = beforeCut;
  await look();
  await look();
  assert.deepEqual(pickerDependencies(bodies[20]), [30, 10]);
  assert.equal(writes.length, 4, "overlapping active releases restore the wait once under the newer approval");
  writes.pop();
  fs.rmSync(carriedPlan, { recursive: true });
  fs.rmSync(scope);
  fs.writeFileSync(path.join(dir, "plan.md"), "Repository: acme/app\nStatus: approved\nIssues: item 1 #10, 2 #20, 3 #30, 4 #40\n");
  bodies[20] = beforeCut + "\nDepends on: #10";
  bodies[30] = "Depends on: #10";
  fs.rmSync(path.join(tmp, "trust", "decisions.jsonl"));
  fs.mkdirSync(path.join(tmp, "trust", "decisions.jsonl"));
  denyRead = denyPatch = true;
  assert.equal((await look()).ok, true);
  assert.ok(log.some(line => line.includes("could not read release issue #40: read refused")));
  assert.ok(log.some(line => line.includes("could not update same-release dependencies on #20: patch refused")));
  assert.ok(log.some(line => line.includes("could not record dependency result")));
  assert.deepEqual(pickerDependencies(bodies[20]), [30, 10]);
  assert.deepEqual(pickerDependencies(bodies[30]), [], "a failed audit append does not stop subsequent writes");
}
