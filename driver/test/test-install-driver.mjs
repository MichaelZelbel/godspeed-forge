import { test } from "./harness.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { installDriver, driverFiles, renderUnits, retireOld, questionsMoveOver, noIdleLaps, RETIRED_UNITS, RETIRED_DROP_IN, RETIRED_KEEPER_FILES, RETIRED_WATCHER, WATCHER_OPENS, InstallStop } from "../install.mjs";
import { loadSettings } from "../settings.mjs";
import { discoverSteps } from "../steps.mjs";
import { runDriverCommand, driverAfterSetup } from "../cli.mjs";

const source = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const example = JSON.parse(fs.readFileSync(path.join(source, "settings.example.json"), "utf8"));
const sha = f => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");

// a server, in a folder: the settings, the places the driver goes, and a systemd and gh that only record what they were asked
function server(edit = () => {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fd-install-"));
  const settingsDir = path.join(root, "etc", "godspeed-forge"), p = x => path.join(root, x);
  const d = JSON.parse(JSON.stringify(example["driver.json"])), pr = JSON.parse(JSON.stringify(example["projects/owner--repository.json"]));
  Object.assign(d.server, { state_dir: p("var/lib/state"), keeper_dir: p("usr/lib/keeper"), driver_dir: p("usr/lib/driver"), node: "/opt/node/bin/node" });
  pr.releases.records_checkout = p("srv/records");
  pr.checkout = p("home/factory/repository");
  const files = { d, p: pr };
  edit(files);
  fs.mkdirSync(path.join(settingsDir, "projects"), { recursive: true });
  fs.writeFileSync(path.join(settingsDir, "driver.json"), JSON.stringify(files.d));
  fs.writeFileSync(path.join(settingsDir, "projects", "owner--repository.json"), JSON.stringify(files.p));
  const unitsDir = p("etc/systemd/system"), calls = [];
  const s = { root, settingsDir, unitsDir, calls, p, files, transient: [], contents: {}, texts: {}, variables: new Set(), failing: [] };
  s.deps = { isRoot: () => true, hasSystemd: () => true, unitsDir, run: (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    calls.push(line);
    if (s.failing.some(re => re.test(line))) return { status: 1, stdout: "", stderr: "Access denied" };
    if (cmd === "systemctl" && args[0] === "list-units") return { status: 0, stdout: s.transient.map(u => `${u} loaded active running a run\n`).join(""), stderr: "" };
    // GitHub as gh sees it: a workflow is there while its file is; a deleted file is gone
    const notFound = { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
    if (cmd === "gh" && args[0] === "workflow") return s.contents[`.github/workflows/${args[2]}`] ? { status: 0, stdout: "", stderr: "" } : { status: 1, stdout: "", stderr: `could not find any workflows named ${args[2]}` };
    if (cmd === "gh" && args[0] === "variable") return s.variables.delete(args[2]) ? { status: 0, stdout: "", stderr: "" } : notFound;
    if (cmd === "gh" && args[0] === "api" && /^repos\/[^/]+\/[^/]+$/.test(args[1])) return s.unreadable ? notFound : { status: 0, stdout: `${args[1].slice(6)}\n`, stderr: "" };
    if (cmd === "gh" && args[0] === "api") {
      const del = args[1] === "-X", file = String(del ? args[3] : args[1]).replace(/^repos\/[^/]+\/[^/]+\/contents\//, "");
      if (!s.contents[file]) return notFound;
      if (!del) return { status: 0, stdout: JSON.stringify({ sha: s.contents[file], content: Buffer.from(s.texts[file] ?? `${WATCHER_OPENS[file]} (the older Forge's)\n...\n`).toString("base64") }), stderr: "" };
      delete s.contents[file];
    }
    return { status: 0, stdout: "", stderr: "" };
  } };
  return s;
}
// the opening lines of the programs an older Forge put on a server (the same in every version since 0.1.0)
const OLD_DRIVER = "#!/usr/bin/env node\n// The factory driver's round (2026-11-18, plan Task 8). Every five minutes (factory-driver.timer, as\n// root) ...\n";
const OLD_KEEPER = "#!/usr/bin/env node\n// The factory driver's keeper (2026-11-18, plan Task 10): it keeps the driver's last good version, puts\n";
const OLD_DEADMAN = "#!/usr/bin/env node\n// The factory dead-man (architecture 5, 7, 9). A tiny program with its own timer that shares NO code with the\n";
const stop = async fn => { try { await fn(); } catch (e) { if (e instanceof InstallStop) return e.message; throw e; } return ""; };
const loadedOf = s => loadSettings(s.settingsDir, { steps: [] });

test("the install copies the driver without its tests, and none of the parts the Forge 0.4.0 removed is in it", async () => {
  const s = server();
  const lines = await installDriver({ source, settingsDir: s.settingsDir, deps: s.deps });
  const driverDir = s.p("usr/lib/driver");
  const files = driverFiles(source);
  assert.ok(files.includes("driver.mjs") && files.includes("steps.mjs") && files.includes("steps/owner-questions.mjs") && files.includes("steps/trust/pass.mjs"));
  assert.ok(!files.some(f => f.startsWith("test/") || f.startsWith("units/")), "no test and no unit template goes onto the server");
  for (const gone of ["keeper.mjs", "deadman/deadman.mjs", "ai.mjs", "onduty.mjs", "act.mjs", "ladder.mjs", "inventory.mjs", "duties.mjs", "housekeeping.mjs", "world.mjs", "briefs/decide.md", "release-driver/release-driver.mjs", "watcher/factory-watch.yml", "steps/plan.mjs", "steps/questions.mjs", "steps/question-check.mjs", "steps/test-machine.mjs"]) {
    assert.ok(!files.includes(gone), `${gone} is no longer part of the driver`);
  }
  for (const f of files) assert.equal(sha(path.join(driverDir, f)), sha(path.join(source, f)), f);
  assert.equal(fs.existsSync(path.join(driverDir, "test")), false);
  assert.equal(fs.existsSync(path.join(s.settingsDir, "driver.env")), false, "no environment file: nothing reads one");
  assert.equal(fs.existsSync(s.p("usr/lib/keeper")), false, "no keeper is installed");
  assert.ok(lines.length >= 3 && lines.every(l => /^[A-Z]/.test(l) && l.endsWith(".")), `one plain line for each thing done: ${lines.join(" | ")}`);
});

test("two units only: the driver's service, with flock, its limit and the records' pull, and its five-minute timer; nothing starts another unit after it", async () => {
  const s = server();
  await installDriver({ source, settingsDir: s.settingsDir, deps: s.deps });
  const u = n => fs.readFileSync(path.join(s.unitsDir, n), "utf8");
  assert.deepEqual(fs.readdirSync(s.unitsDir).sort(), ["factory-driver.service", "factory-driver.timer"]);
  const drv = u("factory-driver.service");
  assert.ok(drv.includes(`ExecStart=/usr/bin/flock -n /run/factory-driver.flock /opt/node/bin/node ${path.resolve(s.p("usr/lib/driver"))}/driver.mjs --settings-dir ${s.settingsDir}`));
  assert.match(drv, /Type=oneshot/); assert.match(drv, /TimeoutStartSec=600/); assert.match(drv, /StateDirectoryMode=0755/);
  assert.match(drv, /ExecStartPre=-\/usr\/bin\/git -C .*srv.records pull --ff-only -q/, "the records checkout is pulled before each round");
  assert.match(u("factory-driver.timer"), /OnCalendar=\*:0\/5/);
  for (const text of [drv, u("factory-driver.timer")]) {
    assert.doesNotMatch(text, /OnSuccess=|OnFailure=|keeper|deadman|dead-man|helper|repair/i, "no hook that starts another unit, no keeper and no dead-man");
    assert.ok(!/\{\{|\}\}/.test(text), "no placeholder left");
    assert.ok(!/MichaelZelbel|godspeed-archon|\/home\/godspeed/.test(text), "no name of anyone");
  }
  assert.deepEqual(Object.keys(renderUnits(source, loadSettings(s.settingsDir, { steps: [] }))), ["factory-driver.service", "factory-driver.timer"]);
});

test("systemd is reloaded and the driver's timer is turned on; on a server without an older Forge nothing else is stopped or turned off", async () => {
  const s = server(f => { f.d.notices = { godspeed_notices_file: "/root/notices.json" }; });
  fs.mkdirSync(s.unitsDir, { recursive: true });
  for (const n of ["auto-stage.timer", "auto-stage.service"]) fs.writeFileSync(path.join(s.unitsDir, n), "[Unit]\n");
  await installDriver({ source, settingsDir: s.settingsDir, deps: s.deps });
  assert.ok(s.calls.includes("systemctl daemon-reload"));
  assert.ok(s.calls.includes("systemctl enable --now factory-driver.timer"));
  assert.ok(!s.calls.some(c => /\b(disable|stop)\b/.test(c)), `nothing is switched off or stopped: ${s.calls.join(" | ")}`);
  assert.ok(!s.calls.some(c => c.startsWith("gh ")), "GitHub is not asked: there is no watch repository");
  for (const n of ["auto-stage.timer", "auto-stage.service"]) assert.ok(fs.existsSync(path.join(s.unitsDir, n)), `${n}, the owner's own, is left as it is`);
});

test("over a Forge 0.3: its AI runs are stopped, the dead-man, the keeper and its units and hook are turned off and removed, its files and the HOLD note go, the outside watcher is taken out of the watch repository; the owner's own things stay", async () => {
  const s = server(f => { f.d.notices.watch_repo = "owner/records"; });
  fs.mkdirSync(path.join(s.unitsDir, path.dirname(RETIRED_DROP_IN)), { recursive: true });
  for (const n of RETIRED_UNITS) fs.writeFileSync(path.join(s.unitsDir, n), "[Unit]\n");
  fs.writeFileSync(path.join(s.unitsDir, RETIRED_DROP_IN), "[Unit]\nOnSuccess=factory-driver-keeper.service\nOnFailure=factory-driver-rollback.service\n");
  fs.writeFileSync(path.join(s.unitsDir, "auto-stage.timer"), "[Unit]\n");
  const keeper = s.p("usr/lib/keeper");
  fs.mkdirSync(path.join(keeper, "last-good"), { recursive: true });
  fs.mkdirSync(path.join(keeper, "previous"), { recursive: true });
  fs.writeFileSync(path.join(keeper, "keeper.mjs"), OLD_KEEPER); fs.writeFileSync(path.join(keeper, "deadman.mjs"), OLD_DEADMAN); fs.writeFileSync(path.join(keeper, "HOLD"), "old\n");
  fs.writeFileSync(path.join(s.settingsDir, "driver.env"), "FD_REPO=owner/repository\n");
  fs.writeFileSync(path.join(s.unitsDir, "factory-driver.service"), "[Service]\nExecStart=/usr/bin/node /usr/lib/driver/driver.mjs\n");
  s.transient = ["factory-helper-ops-1.service", "factory-act-3.service", "factory-repair-1.service", "forge-step-plan.service", "forge-step-questions.service", "forge-step-stage.service", "forge-step-owner-questions.service"];
  for (const f of RETIRED_WATCHER.files) s.contents[f] = `sha-of-${path.basename(f)}`;
  for (const v of RETIRED_WATCHER.variables) s.variables.add(v);
  const lines = await installDriver({ source, settingsDir: s.settingsDir, deps: s.deps });
  for (const u of ["factory-helper-ops-1.service", "factory-act-3.service", "factory-repair-1.service", "forge-step-plan.service", "forge-step-questions.service"]) assert.ok(s.calls.includes(`systemctl stop ${u}`), `${u} is stopped`);
  assert.ok(!s.calls.includes("systemctl stop forge-step-stage.service"), "a step that is still part of the driver is left running");
  const halt = s.calls.indexOf("systemctl stop factory-driver.timer factory-driver.service");
  assert.ok(halt >= 0 && halt < s.calls.findIndex(c => c.startsWith("systemctl list-units")), "the old driver stops before its runs are looked for, so no round of it starts another");
  assert.ok(s.calls.includes("systemctl stop forge-step-owner-questions.service"), "a run of the old owner-questions step, which could ask an AI, is stopped; the next round starts the new one");
  for (const u of RETIRED_UNITS) { assert.ok(s.calls.includes(`systemctl disable --now ${u}`), u); assert.equal(fs.existsSync(path.join(s.unitsDir, u)), false, `${u} is removed`); }
  assert.equal(fs.existsSync(path.join(s.unitsDir, RETIRED_DROP_IN)), false, "the keeper's hook on the driver is removed");
  assert.equal(fs.existsSync(path.join(s.unitsDir, path.dirname(RETIRED_DROP_IN))), false, "and its folder, now empty");
  assert.ok(fs.existsSync(path.join(s.unitsDir, "auto-stage.timer")), "the owner's legacy unit stays");
  assert.equal(fs.existsSync(keeper), false, "the keeper's folder held only the keeper's files, so it is gone");
  assert.equal(fs.existsSync(path.join(s.settingsDir, "driver.env")), false);
  for (const wf of RETIRED_WATCHER.workflows) assert.ok(s.calls.includes(`gh workflow disable ${wf} --repo owner/records`), wf);
  for (const f of RETIRED_WATCHER.files) assert.ok(s.calls.some(c => c.startsWith(`gh api -X DELETE repos/owner/records/contents/${f} `) && c.includes(`sha=sha-of-${path.basename(f)}`)), f);
  for (const v of RETIRED_WATCHER.variables) assert.ok(s.calls.includes(`gh variable delete ${v} --repo owner/records`), v);
  assert.ok(s.calls.indexOf("systemctl disable --now factory-deadman.timer") < s.calls.indexOf("systemctl enable --now factory-driver.timer"), "the old parts go before the driver's timer is on");
  const said = lines.join(" | ");
  assert.match(said, /Stopped 6 run\(s\) an older driver had started/);
  assert.match(said, /Turned off and removed what an older Forge ran beside the driver/);
  assert.match(said, /Removed the keeper's and the dead-man's files from .* \(keeper\.mjs, deadman\.mjs, HOLD, last-good, previous\) and the folder\./);
  assert.match(said, /Took the outside watcher out of owner\/records/);
  // a second install finds nothing old left and says nothing about it
  s.calls.length = 0; s.transient = [];
  const again = await installDriver({ source, settingsDir: s.settingsDir, deps: s.deps });
  assert.ok(!again.some(l => /older|keeper|watcher/.test(l)), again.join(" | "));
});

test("what an older Forge left and cannot be taken away is said, and the install goes on; a keeper folder that holds the owner's own file stays", async () => {
  const s = server(f => { f.d.notices.watch_repo = "owner/records"; });
  fs.mkdirSync(s.unitsDir, { recursive: true });
  fs.writeFileSync(path.join(s.unitsDir, "factory-deadman.timer"), "[Unit]\n");
  const keeper = s.p("usr/lib/keeper");
  fs.mkdirSync(keeper, { recursive: true });
  fs.writeFileSync(path.join(keeper, "HOLD"), "held\n");
  fs.writeFileSync(path.join(keeper, "deadman.mjs"), OLD_DEADMAN);
  fs.writeFileSync(path.join(keeper, "notes.txt"), "the owner's\n");
  s.transient = ["factory-act-9.service"];
  s.contents[".github/workflows/factory-watch.yml"] = "sha-of-factory-watch.yml";
  s.failing = [/^systemctl disable --now factory-deadman\.timer$/, /^systemctl stop factory-act-9\.service$/, /^gh workflow disable factory-watch\.yml/];
  const lines = retireOld(loadedOf(s), s.deps);
  const said = lines.join(" | ");
  assert.match(said, /These runs of an older driver could not be stopped: factory-act-9\.service/);
  assert.match(said, /These parts of an older Forge could not be removed: factory-deadman\.timer \(Access denied\)/);
  assert.match(said, /Not everything of the outside watcher could be taken out of owner\/records: factory-watch\.yml could not be turned off/);
  assert.ok(fs.existsSync(path.join(s.unitsDir, "factory-deadman.timer")), "a unit that could not be turned off is not deleted under systemd");
  assert.equal(fs.existsSync(path.join(keeper, "HOLD")), false, "the HOLD note goes");
  assert.ok(fs.existsSync(path.join(keeper, "notes.txt")), "the owner's own file stays, and so does the folder");
  assert.equal(lines.problems.length, 3, lines.problems.join(" | "));
  // the whole install: the driver is put in place and its timer turned on, and then the install fails, naming what is left
  // (the watcher's file is there again: its workflow that could not be turned off is still left)
  s.calls.length = 0;
  s.contents[".github/workflows/factory-watch.yml"] = "sha-of-factory-watch.yml";
  s.failing.push(/-X DELETE repos\/owner\/records\/contents\/\.github\/workflows\/factory-watch\.yml/);
  const m = await stop(() => installDriver({ source, settingsDir: s.settingsDir, deps: s.deps }));
  assert.match(m, /The driver is installed and runs, but these parts of an older Forge are still there: .*factory-deadman\.timer.*factory-act-9\.service|The driver is installed and runs, but these parts of an older Forge are still there: .*factory-act-9\.service.*factory-deadman\.timer/);
  assert.match(m, /in owner\/records: factory-watch\.yml could not be turned off/);
  assert.ok(s.calls.includes("systemctl enable --now factory-driver.timer"), "the new driver runs all the same");
});

test("a watch repository this login cannot read is never taken for one without a watcher: GitHub's not found then proves nothing, and the install fails naming it", async () => {
  const s = server(f => { f.d.notices.watch_repo = "owner/records"; });
  s.unreadable = true;
  const lines = retireOld(loadedOf(s), s.deps);
  assert.ok(s.calls.includes("gh api repos/owner/records --jq .full_name"), s.calls.join(" | "));
  assert.ok(!s.calls.some(c => /^gh (workflow|variable)|contents\//.test(c)), "nothing in it is asked for once the repository itself cannot be read");
  assert.match(lines.join(" | "), /The outside watcher could not be checked: owner\/records could not be read \(gh: Not Found \(HTTP 404\)\), so an outside watcher an older Forge put there may still run\. If that repository no longer exists, remove notices\.watch_repo from .*driver\.json and run this install again\./);
  assert.equal(lines.problems.length, 1, lines.problems.join(" | "));
  const m = await stop(() => installDriver({ source, settingsDir: s.settingsDir, deps: s.deps }));
  assert.match(m, /still there: owner\/records could not be read/);
  // a file of the watcher's name that the owner wrote for himself stays, its workflow stays on, and the variables stay
  s.unreadable = false; s.calls.length = 0;
  s.contents[".github/workflows/factory-watch.yml"] = "sha-own"; s.texts[".github/workflows/factory-watch.yml"] = "name: my own watch\non: push\n";
  s.variables.add("FACTORY_OWNER");
  const own = retireOld(loadedOf(s), s.deps);
  assert.ok(!s.calls.some(c => /^gh (workflow|variable)|-X DELETE/.test(c)), s.calls.join(" | "));
  assert.ok(own.includes("Left .github/workflows/factory-watch.yml in owner/records as it is: not the Forge's outside watcher."), own.join(" | "));
  assert.equal(own.problems.length, 0);
  delete s.contents[".github/workflows/factory-watch.yml"]; s.variables.clear();
  // readable, with nothing of the watcher in it: a not found is the truth then, and nothing is said
  s.unreadable = false;
  const clean = retireOld(loadedOf(s), s.deps);
  assert.equal(clean.problems.length, 0, clean.problems.join(" | "));
  assert.ok(!clean.some(l => /watcher/.test(l)), clean.join(" | "));
});

test("an older driver that cannot be stopped, or runs that cannot be listed, fail the install at its end; a driver folder of the owner's own files is never emptied", async () => {
  const s = server();
  fs.mkdirSync(s.unitsDir, { recursive: true });
  fs.writeFileSync(path.join(s.unitsDir, "factory-driver.service"), "[Service]\nExecStart=/old\n");
  s.failing = [/^systemctl stop factory-driver\.timer factory-driver\.service$/, /^systemctl list-units/];
  const m = await stop(() => installDriver({ source, settingsDir: s.settingsDir, deps: s.deps }));
  assert.match(m, /still there: the older driver's round \(Access denied\); the runs of an older driver, which could not be listed \(Access denied\)\./);
  assert.ok(s.calls.includes("systemctl enable --now factory-driver.timer"), "the new driver runs all the same");
  const own = server();
  const dir = own.p("usr/lib/driver");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "my-notes.txt"), "the owner's\n");
  assert.match(await stop(() => installDriver({ source, settingsDir: own.settingsDir, deps: own.deps })), /holds files that are not the driver's.*Nothing was changed/);
  assert.equal(fs.readFileSync(path.join(dir, "my-notes.txt"), "utf8"), "the owner's\n");
  assert.deepEqual(own.calls, [], "nothing was asked of systemd");
  // a driver.mjs of the owner's own makes it no driver folder either
  fs.writeFileSync(path.join(dir, "driver.mjs"), "console.log('my own project');\n");
  assert.match(await stop(() => installDriver({ source, settingsDir: own.settingsDir, deps: own.deps })), /holds files that are not the driver's.*Nothing was changed/);
  assert.equal(fs.readFileSync(path.join(dir, "driver.mjs"), "utf8"), "console.log('my own project');\n");
  assert.ok(fs.existsSync(path.join(dir, "my-notes.txt")));
});

test("a keeper folder without the keeper's or the dead-man's program is the owner's: nothing in it is touched, HOLD and previous included", async () => {
  const s = server();
  const keeper = s.p("usr/lib/keeper");
  fs.mkdirSync(path.join(keeper, "previous"), { recursive: true });
  fs.writeFileSync(path.join(keeper, "HOLD"), "mine\n");
  fs.writeFileSync(path.join(keeper, "keeper.mjs"), "// my own keeper\n");
  const lines = retireOld(loadedOf(s), s.deps);
  for (const n of ["HOLD", "previous", "keeper.mjs"]) assert.ok(fs.existsSync(path.join(keeper, n)), `${n} stays`);
  assert.ok(!lines.some(l => /keeper/.test(l)), lines.join(" | "));
});

test("an install that stops half way for any reason, a folder that cannot be made included, puts the previous units back and runs the older driver's timer again", async () => {
  const s = server();
  fs.mkdirSync(s.unitsDir, { recursive: true });
  fs.writeFileSync(path.join(s.unitsDir, "factory-driver.service"), "[Service]\nExecStart=/old\n");
  fs.mkdirSync(path.dirname(s.files.d.server.state_dir), { recursive: true });
  fs.writeFileSync(s.files.d.server.state_dir, "a file where the state folder should be\n");
  const m = await stop(() => installDriver({ source, settingsDir: s.settingsDir, deps: s.deps }));
  assert.match(m, /^The install stopped before the new driver ran: .*\. The previous driver is back as it was\. Its timer runs again\.$/);
  assert.equal(fs.readFileSync(path.join(s.unitsDir, "factory-driver.service"), "utf8"), "[Service]\nExecStart=/old\n");
  assert.ok(s.calls.indexOf("systemctl start factory-driver.timer") > s.calls.indexOf("systemctl stop factory-driver.timer factory-driver.service"), s.calls.join(" | "));
  assert.ok(!s.calls.includes("systemctl enable --now factory-driver.timer"));
  // install.sh stopped the older driver before it replaced the add-on, and says its timer was on: it comes back all the same
  s.calls.length = 0; s.failing = [/is-active/];
  await stop(() => installDriver({ source, settingsDir: s.settingsDir, deps: { ...s.deps, env: { FORGE_DRIVER_TIMER_WAS_ON: "1" } } }));
  assert.ok(s.calls.includes("systemctl start factory-driver.timer"), s.calls.join(" | "));
  s.calls.length = 0;
  await stop(() => installDriver({ source, settingsDir: s.settingsDir, deps: { ...s.deps, env: {} } }));
  assert.ok(!s.calls.includes("systemctl start factory-driver.timer"), "a timer that was off stays off");
});

test("an upgrade from a Forge 0.3 that stops half way puts its driver back whole, files and settings, and leaves it off: it could start AI runs", async () => {
  const s = server(f => { f.d.steps = { questions: { godspeed_dir: "/root/brain" }, "owner-questions": { enabled: false } }; });
  const driverDir = s.p("usr/lib/driver");
  fs.mkdirSync(path.join(driverDir, "release-driver"), { recursive: true });
  fs.writeFileSync(path.join(driverDir, "driver.mjs"), OLD_DRIVER);
  fs.writeFileSync(path.join(driverDir, "ai.mjs"), "// the older driver's AI helpers\n");
  fs.writeFileSync(path.join(driverDir, "release-driver", "release-driver.mjs"), "// the older release driver\n");
  fs.mkdirSync(s.unitsDir, { recursive: true });
  fs.writeFileSync(path.join(s.unitsDir, "factory-driver.service"), "[Service]\nExecStart=/old\n");
  const settingsBefore = fs.readFileSync(path.join(s.settingsDir, "driver.json"), "utf8");
  s.failing = [/^systemctl enable --now factory-driver\.timer$/];
  const m = await stop(() => installDriver({ source, settingsDir: s.settingsDir, deps: s.deps }));
  assert.match(m, /could not be turned on: Access denied\. The previous driver is back as it was\. The older driver stays off: it is an older Forge's, which can start AI runs this one removed\. Run this install again\.$/);
  assert.deepEqual(fs.readdirSync(driverDir).sort(), ["ai.mjs", "driver.mjs", "release-driver"], "the older driver's files, and only those");
  assert.equal(fs.readFileSync(path.join(driverDir, "driver.mjs"), "utf8"), OLD_DRIVER);
  assert.equal(fs.readFileSync(path.join(s.settingsDir, "driver.json"), "utf8"), settingsBefore, "the settings file as it was");
  assert.equal(fs.readFileSync(path.join(s.unitsDir, "factory-driver.service"), "utf8"), "[Service]\nExecStart=/old\n");
  assert.ok(!s.calls.includes("systemctl start factory-driver.timer"), "the older driver is not started again");
  assert.ok(!fs.readdirSync(os.tmpdir()).some(n => n.startsWith("forge-driver-before-") && fs.existsSync(path.join(os.tmpdir(), n, "ai.mjs"))), "the copy set aside is gone");
});

test("a copy of the previous driver that fails half way is never taken for the way back: the driver's folder stays as it was", async () => {
  const s = server();
  const driverDir = s.p("usr/lib/driver");
  fs.mkdirSync(driverDir, { recursive: true });
  fs.writeFileSync(path.join(driverDir, "driver.mjs"), OLD_DRIVER);
  fs.writeFileSync(path.join(driverDir, "settings.mjs"), "// the older settings reader\n");
  const cp = fs.cpSync;
  let aside = null;
  fs.cpSync = (from, to, o) => {
    if (path.resolve(from) !== path.resolve(driverDir)) return cp(from, to, o);
    aside = to; fs.copyFileSync(path.join(from, "driver.mjs"), path.join(to, "driver.mjs"));
    throw Object.assign(new Error("ENOSPC: no space left on device, copyfile"), { code: "ENOSPC" });
  };
  let m;
  try { m = await stop(() => installDriver({ source, settingsDir: s.settingsDir, deps: s.deps })); } finally { fs.cpSync = cp; }
  assert.match(m, /^The install stopped before the new driver ran: ENOSPC: no space left on device, copyfile\. The previous driver is back as it was\./);
  assert.deepEqual(fs.readdirSync(driverDir).sort(), ["driver.mjs", "settings.mjs"], "nothing of the half copy is put over the driver");
  assert.equal(fs.readFileSync(path.join(driverDir, "settings.mjs"), "utf8"), "// the older settings reader\n");
  assert.ok(aside && !fs.existsSync(aside), "the half copy is thrown away");
});

test("when the driver's timer cannot be turned on, the previous units are back and its timer as it was", async () => {
  const s = server();
  fs.mkdirSync(s.unitsDir, { recursive: true });
  fs.writeFileSync(path.join(s.unitsDir, "factory-driver.service"), "[Service]\nExecStart=/old\n");
  s.failing = [/^systemctl enable --now factory-driver\.timer$/];
  assert.match(await stop(() => installDriver({ source, settingsDir: s.settingsDir, deps: s.deps })), /could not be turned on: Access denied\. The previous driver is back as it was\. Its timer runs again\./);
  assert.equal(fs.readFileSync(path.join(s.unitsDir, "factory-driver.service"), "utf8"), "[Service]\nExecStart=/old\n");
  assert.equal(fs.existsSync(path.join(s.unitsDir, "factory-driver.timer")), false, "a unit that was not there before is not left");
  assert.ok(s.calls.lastIndexOf("systemctl start factory-driver.timer") > s.calls.indexOf("systemctl enable --now factory-driver.timer"), s.calls.join(" | "));
  // a timer that cannot be started again either is said, never claimed
  s.calls.length = 0; s.failing = [/^systemctl enable --now factory-driver\.timer$/, /^systemctl start factory-driver\.timer$/];
  assert.match(await stop(() => installDriver({ source, settingsDir: s.settingsDir, deps: { ...s.deps, env: { FORGE_DRIVER_TIMER_WAS_ON: "1" } } })), /The previous driver is back as it was\. Its timer could not be started again \(Access denied\), so the driver is off: start it with systemctl start factory-driver\.timer\.$/);
});

test("where the older questions step answered the factory's questions and the settings turned owner-questions off, the install turns it on; anywhere else the settings are left as they are", async () => {
  const s = server(f => { f.d.steps = { questions: { godspeed_dir: "/root/brain" }, "owner-questions": { enabled: false, agent: "claude" } }; });
  const said = questionsMoveOver(loadedOf(s));
  assert.equal(said.length, 1); assert.match(said[0], /answered by the owner-questions step now .* so it was turned on in /);
  const after = JSON.parse(fs.readFileSync(path.join(s.settingsDir, "driver.json"), "utf8"));
  assert.deepEqual(after.steps["owner-questions"], { enabled: true, agent: "claude" });
  assert.equal(after.owner.github_login, "your-github-login", "nothing else in the file changes");
  assert.deepEqual(questionsMoveOver(loadedOf(s)), [], "said once");
  for (const steps of [{ "owner-questions": { enabled: false } }, { questions: { godspeed_dir: "/root/brain", enabled: false }, "owner-questions": { enabled: false } }, { questions: { godspeed_dir: "/root/brain" } }]) {
    const o = server(f => { f.d.steps = steps; });
    const before = fs.readFileSync(path.join(o.settingsDir, "driver.json"), "utf8");
    assert.deepEqual(questionsMoveOver(loadedOf(o)), []);
    assert.equal(fs.readFileSync(path.join(o.settingsDir, "driver.json"), "utf8"), before, JSON.stringify(steps));
  }
});

test("a settings file that cannot be written keeps what it had, and the install fails at its end naming the owner-questions step, after the driver runs", async () => {
  const s = server(f => { f.d.steps = { questions: { godspeed_dir: "/root/brain" }, "owner-questions": { enabled: false } }; });
  const file = path.join(s.settingsDir, "driver.json"), before = fs.readFileSync(file, "utf8");
  const refuse = () => { throw new Error("EROFS: read-only file system"); };
  const said = questionsMoveOver(loadedOf(s), { writeWhole: refuse });
  assert.equal(said.problems.length, 1); assert.match(said.problems[0], /owner-questions step, which could not be turned on in .*driver\.json \(EROFS/);
  assert.match(said[0], /Set steps\.owner-questions\.enabled to true there\./);
  assert.equal(fs.readFileSync(file, "utf8"), before, "the file keeps what it had");
  const m = await stop(() => installDriver({ source, settingsDir: s.settingsDir, deps: { ...s.deps, writeWhole: refuse } }));
  assert.match(m, /The driver is installed and runs, but this could not be done: the owner-questions step, which could not be turned on in .*driver\.json \(EROFS: read-only file system\), so nobody answers the factory's questions until steps\.owner-questions\.enabled is true there\. Run this install again, or do it by hand\./);
  assert.ok(s.calls.includes("systemctl enable --now factory-driver.timer"), "the new driver runs all the same");
  // the real writer: the whole new text or the old one, never a part, with the old file's mode
  const t = path.join(s.root, "whole.json");
  fs.writeFileSync(t, "{}\n", { mode: 0o640 });
  const { writeWhole } = await import("../install.mjs");
  writeWhole(t, "{\"a\": 1}\n");
  assert.equal(fs.readFileSync(t, "utf8"), "{\"a\": 1}\n");
  assert.deepEqual(fs.readdirSync(s.root).filter(f => f.startsWith("whole.json.")), [], "nothing left aside");
  if (process.platform !== "win32") assert.equal(fs.statSync(t).mode & 0o777, 0o640, "the old file's mode is kept");
});

test("every project's schedule that still lets Cole Medin's factory start a lap when it has nothing to build is set to none, in place; a project without a schedule is left alone", async () => {
  const s = server();
  const schedule = path.join(s.files.p.checkout, ".factory", "schedule.json");
  fs.mkdirSync(path.dirname(schedule), { recursive: true });
  fs.writeFileSync(schedule, JSON.stringify({ interval_minutes: 5, idle_pick_minutes: 60, capacity: 1 }));
  const loaded = loadedOf(s);
  assert.deepEqual(noIdleLaps(loaded), ["The factory no longer starts laps on its own when there is nothing to build: owner/repository."]);
  assert.deepEqual(JSON.parse(fs.readFileSync(schedule, "utf8")), { interval_minutes: 5, idle_pick_minutes: 0, capacity: 1 });
  assert.deepEqual(noIdleLaps(loaded), [], "nothing to do the second time");
  fs.writeFileSync(schedule, JSON.stringify({ interval_minutes: 5 }));
  noIdleLaps(loaded);
  assert.equal(JSON.parse(fs.readFileSync(schedule, "utf8")).idle_pick_minutes, 0, "a schedule without the setting gets it (the factory's default would be an hour)");
  fs.writeFileSync(schedule, "{ not json");
  const bad = noIdleLaps(loaded);
  assert.match(bad[0], /could not be changed, so their factory may still start a lap when idle: .*schedule\.json \(not valid JSON\)/);
  assert.equal(bad.problems.length, 1, "a part left: the install fails at its end");
  fs.rmSync(schedule);
  assert.deepEqual(noIdleLaps(loaded), [], "no schedule: automatic work was never turned on");
  // a schedule that cannot be read is no schedule that was never there
  fs.mkdirSync(schedule);
  assert.equal(noIdleLaps(loaded).problems.length, 1);
  assert.match(await stop(() => installDriver({ source, settingsDir: s.settingsDir, deps: s.deps })), /still there: the schedule .*schedule\.json \(.*\), which could not be changed, so its factory may still start a lap when idle/);
  fs.rmSync(schedule, { recursive: true });
  // the install does it before it changes anything else, so an older project's own consumer starts no idle lap meanwhile
  fs.writeFileSync(schedule, JSON.stringify({ idle_pick_minutes: 30 }));
  const lines = await installDriver({ source, settingsDir: s.settingsDir, deps: s.deps });
  const idleLine = lines.findIndex(l => /no longer starts laps on its own/.test(l));
  assert.ok(idleLine >= 0 && idleLine < lines.findIndex(l => /^Copied the driver/.test(l)), lines.join(" | "));
  // and a stop half way leaves the schedules without idle laps all the same
  fs.writeFileSync(schedule, JSON.stringify({ idle_pick_minutes: 30 }));
  fs.writeFileSync(path.join(s.settingsDir, "driver.json"), JSON.stringify({ ...s.files.d, server: { ...s.files.d.server, state_dir: schedule } }));
  await stop(() => installDriver({ source, settingsDir: s.settingsDir, deps: s.deps }));
  assert.equal(JSON.parse(fs.readFileSync(schedule, "utf8")).idle_pick_minutes, 0);
});

test("a missing setting is named and nothing is changed; so is a server without systemd, a driver folder inside the add-on's own, or a keeper folder that holds the driver", async () => {
  const s = server(f => { delete f.d.owner.github_login; });
  const m = await stop(() => installDriver({ source, settingsDir: s.settingsDir, deps: s.deps }));
  assert.match(m, /owner\.github_login/); assert.match(m, /Nothing was changed/);
  assert.equal(fs.existsSync(s.p("usr/lib/driver")), false); assert.deepEqual(s.calls, []); assert.equal(fs.existsSync(s.unitsDir), false);
  const ok = server();
  assert.match(await stop(() => installDriver({ source, settingsDir: ok.settingsDir, deps: { ...ok.deps, isRoot: () => false } })), /installed by root on a Linux server that runs systemd/);
  assert.match(await stop(() => installDriver({ source, settingsDir: ok.settingsDir, deps: { ...ok.deps, hasSystemd: () => false } })), /runs systemd/);
  const inside = server(f => { f.d.server.driver_dir = path.join(source, "installed-here"); });
  assert.match(await stop(() => installDriver({ source, settingsDir: inside.settingsDir, deps: inside.deps })), /must not be the add-on's own folder/);
  const same = server(f => { f.d.server.keeper_dir = f.d.server.driver_dir; });
  assert.match(await stop(() => installDriver({ source, settingsDir: same.settingsDir, deps: same.deps })), /holds the driver or the add-on/);
  assert.deepEqual(same.calls, [], "nothing was asked of systemd");
});

test("installing again is an upgrade: what is no longer part of the driver is removed from its folder", async () => {
  const s = server();
  await installDriver({ source, settingsDir: s.settingsDir, deps: s.deps });
  const driverDir = s.p("usr/lib/driver");
  fs.mkdirSync(path.join(driverDir, "briefs"), { recursive: true });
  fs.writeFileSync(path.join(driverDir, "onduty.mjs"), "old\n"); fs.writeFileSync(path.join(driverDir, "briefs", "ops.md"), "old\n");
  fs.writeFileSync(path.join(driverDir, "driver.mjs"), OLD_DRIVER);
  const lines = await installDriver({ source, settingsDir: s.settingsDir, deps: s.deps });
  assert.equal(fs.existsSync(path.join(driverDir, "onduty.mjs")), false); assert.equal(fs.existsSync(path.join(driverDir, "briefs", "ops.md")), false);
  assert.equal(sha(path.join(driverDir, "driver.mjs")), sha(path.join(source, "driver.mjs")));
  assert.ok(lines.some(l => /removed 2 that are no longer part of it/.test(l)));
  // an upgrade that stops half way leaves the driver's timer as it was
  s.calls.length = 0; s.failing = [/daemon-reload/];
  assert.match(await stop(() => installDriver({ source, settingsDir: s.settingsDir, deps: s.deps })), /did not reload/);
  assert.ok(s.calls.indexOf("systemctl stop factory-driver.timer factory-driver.service") < s.calls.indexOf("systemctl start factory-driver.timer"), s.calls.join(" | "));
});

test("the command: `driver install` says the plain sentence a stop gives; a wrong word prints the usage; a good install is 0", async () => {
  const said = [];
  assert.equal(await runDriverCommand(["bogus"], { output: l => said.push(l) }), 1);
  assert.match(said.at(-1), /Run godspeed-forge driver install, round, status or step <name>\./);
  const s = server(f => { delete f.d.owner.github_login; });
  assert.equal(await runDriverCommand(["install", "--settings-dir", s.settingsDir], { output: l => said.push(l), install: { deps: s.deps } }), 1);
  assert.match(said.at(-1), /owner\.github_login/);
  const good = server();
  assert.equal(await runDriverCommand(["install", "--settings-dir", good.settingsDir], { output: l => said.push(l), install: { deps: good.deps } }), 0);
  assert.ok(good.calls.includes("systemctl enable --now factory-driver.timer"));
});

test("when setup has finished as root where systemd runs, it writes the project's settings and installs the driver; anywhere else it does nothing, and a failure is said, never thrown", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fd-after-setup-"));
  const paths = { config: path.join(root, "etc", "godspeed-forge", "config.json") };
  const config = { projectsRoot: path.join(root, "projects") };
  const checkout = path.join(config.projectsRoot, "acme", "app");
  fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
  fs.writeFileSync(path.join(checkout, ".git", "godspeed-forge-apps.json"), JSON.stringify({ builder: { name: "B", slug: "acme-builder", id: 1 }, release: { name: "R", slug: "acme-release", id: 2 } }));
  assert.deepEqual(await driverAfterSetup("acme/app", { paths, config, platform: "darwin", uid: 0 }), []);
  assert.deepEqual(await driverAfterSetup("acme/app", { paths, config, platform: "linux", uid: 1000 }), []);
  assert.equal(fs.existsSync(path.join(root, "etc")), false, "not root: nothing written");
  const said = [];
  // the install is told it is not root, so this test never writes the system's folders; what it stops on is said
  const lines = await driverAfterSetup("acme/app", { paths, config, godspeed: null, platform: "linux", uid: 0, systemd: () => true, output: l => said.push(l), install: { deps: { isRoot: () => false, hasSystemd: () => true, unitsDir: path.join(root, "units"), run: () => ({ status: 0, stdout: "", stderr: "" }) } } });
  const project = JSON.parse(fs.readFileSync(path.join(root, "etc", "godspeed-forge", "projects", "acme--app.json"), "utf8"));
  assert.deepEqual([project.repository, project.checkout === checkout, project.apps], ["acme/app", true, { builder: "acme-builder", release: "acme-release" }]);
  const server_ = JSON.parse(fs.readFileSync(path.join(root, "etc", "godspeed-forge", "driver.json"), "utf8"));
  assert.equal(server_.owner.github_login, "acme");
  assert.deepEqual(lines, [], "a stopped install is said, and setup still counts as finished");
  assert.match(said.join(" "), /installed by root/);
  // a new owner's settings name nothing the driver lacks
  const found = await discoverSteps(path.join(source, "steps"));
  assert.doesNotThrow(() => loadSettings(path.join(root, "etc", "godspeed-forge"), { steps: found.steps }));
  // what the owner wrote is never written over
  fs.writeFileSync(path.join(root, "etc", "godspeed-forge", "driver.json"), JSON.stringify({ ...server_, owner: { github_login: "kept" } }));
  await driverAfterSetup("acme/app", { paths, config, godspeed: null, platform: "linux", uid: 0, systemd: () => true, output: () => {}, install: { deps: { isRoot: () => true, hasSystemd: () => true, unitsDir: path.join(root, "units"), run: () => ({ status: 0 }) } } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "etc", "godspeed-forge", "driver.json"), "utf8")).owner.github_login, "kept");
});
