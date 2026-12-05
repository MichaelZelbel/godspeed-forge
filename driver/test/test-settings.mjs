import { test } from "./harness.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadSettings, CORE } from "../settings.mjs";
import * as stageStep from "../steps/stage.mjs";

const root = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const example = JSON.parse(fs.readFileSync(path.join(root, "settings.example.json"), "utf8"));
// The kinds of key a step declares (the steps themselves are other files).
const steps = [
  { name: "demo", SETTINGS: [{ key: "steps.demo.where", required: true }, { key: "server.factory_home", required: true }, { key: "projects[main].releases.records_checkout", required: true }, { key: "projects[main].checkout", required: true }] },
];

// the example, written out as the settings folder
function folder(edit = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fd-set-"));
  const d = JSON.parse(JSON.stringify(example["driver.json"])), p = JSON.parse(JSON.stringify(example["projects/owner--repository.json"]));
  d.steps.demo = { where: "/srv/demo" };
  const files = { d, p, extra: {} };
  edit(files);
  fs.writeFileSync(path.join(dir, "driver.json"), JSON.stringify(files.d));
  fs.mkdirSync(path.join(dir, "projects"));
  fs.writeFileSync(path.join(dir, "projects", "owner--repository.json"), JSON.stringify(files.p));
  for (const [n, x] of Object.entries(files.extra)) fs.writeFileSync(path.join(dir, "projects", n), JSON.stringify(x));
  return dir;
}
const load = dir => loadSettings(dir, { steps });
const message = fn => { try { fn(); } catch (e) { return e.message; } return ""; };

test("the example file, filled in, is valid, and gives the modules the values they read", () => {
  const s = load(folder());
  assert.equal(s.main.repository, "owner/repository");
  assert.equal(s.env.FD_REPO, "owner/repository");
  assert.equal(s.env.FD_OWNER_LOGIN, "your-github-login");
  assert.equal(s.env.FD_TRUSTED_LOGINS, "your-github-login,your-builder-app[bot],your-release-app[bot]");
  assert.equal(s.env.FD_RELEASES_DIR, "/var/lib/godspeed/forge/records/releases");
  assert.equal(s.env.FD_PLAN_PATTERN, "^release-\\d");
  assert.equal(s.env.FD_AUTO_STAGE_STATE, "/var/lib/godspeed/forge/driver/steps/stage/state.json", "the stage step's state file, from steps.stage.state_dir");
  assert.equal(s.env.FD_NOTICES_FILE, "/root/brain/.godspeed/notices.json");
  assert.equal(s.settings.server.factory_gid, 1000);
  for (const [k, v] of Object.entries(s.env)) assert.equal(typeof v, "string", k);
  assert.ok(!Object.keys(s.env).some(k => /^(FD_ACT|FD_MAX_HELPERS|HOLD_FILE|DM_|KEEPER|FD_TO_OWNER|WATCH_)/.test(k)), `nothing of the AI runs, the keeper, the dead-man or the watcher: ${Object.keys(s.env).join(" ")}`);
});

test("a settings file of an older Forge, with its ai, budget, keeper, dead-man and watcher keys, loads; none of them reaches a step", () => {
  const s = load(folder(f => {
    Object.assign(f.d, { ai: { bins: { claude: "/x/claude", codex: "/x/codex" }, act_brain_dir: "/root/brain", models: { strong: "m" } }, budget: { act_runs_per_day: 8, reserved: 4 }, legacy_units: ["old.timer"] });
    Object.assign(f.d.server, { spool_dir: "/var/lib/spool", deadman_state_dir: "/var/lib/deadman", keeper_dir: "/usr/local/lib/keeper", questions_dir: "/var/lib/questions", must_run_units: ["x.service"] });
    f.d.notices = { watch_repo: "owner/records", telegram_env_file: "/root/telegram.env" };
    f.d.steps.questions = { godspeed_dir: "/root/brain", hermes_home: "/root/chat" };
    f.d.steps["test-machine"] = { holdout: "H-1" };
  }));
  assert.equal(s.env.FD_REPO, "owner/repository");
  assert.equal(s.env.FD_NOTICES_FILE, "/root/brain/.godspeed/notices.json", "without notices.godspeed_notices_file, the older ai.act_brain_dir names the notice queue's folder");
  assert.ok(!Object.keys(s.env).some(k => /^(FD_ACT|FD_MAX_HELPERS|HOLD_FILE|DM_|KEEPER|WATCH_|TG_)/.test(k)), Object.keys(s.env).join(" "));
  assert.equal(s.get("server.keeper_dir"), "/usr/local/lib/keeper", "the install still finds where the keeper was, to take it away");
  assert.equal(s.get("notices.watch_repo"), "owner/records", "and where the outside watcher was");
});

test("a missing key is refused by name, and nothing else is said about it", () => {
  const miss = (edit, key) => { const m = message(() => load(folder(edit))); assert.match(m, /lack/); assert.ok(m.includes(key), `${key}: ${m}`); };
  miss(f => { delete f.d.owner.github_login; }, "owner.github_login");
  // the App-token program is asked for only by the steps that use one: a new owner's driver, with those steps off, needs none
  assert.doesNotThrow(() => load(folder(f => { delete f.d.keys.token_script; })));
  const withTrust = message(() => loadSettings(folder(f => { delete f.d.keys.token_script; }), { steps: [...steps, { name: "needs-a-token", SETTINGS: [{ key: "keys.token_script", required: true }] }] }));
  assert.ok(withTrust.includes("keys.token_script"), withTrust);
  miss(f => { delete f.p.apps.builder; }, "main.apps.builder");
  miss(f => { delete f.p.checkout; }, "main.checkout");
  miss(f => { delete f.p.releases.plan_pattern; }, "releases.plan_pattern");
  miss(f => { delete f.d.steps.demo; }, "steps.demo.where");
  miss(f => { delete f.d.server.factory_user; delete f.d.server.factory_uid; }, "server.factory_user");
  const two = message(() => load(folder(f => { delete f.d.owner.github_login; delete f.d.steps.demo; })));
  assert.ok(two.includes("owner.github_login") && two.includes("steps.demo.where"), "every missing key is named at once");
});

test("a project without a releases block needs none of the release keys; more than one project with one is refused in plain words", () => {
  const s = loadSettings(folder(f => { delete f.p.releases; }), { steps: [] });
  assert.equal(s.env.FD_PLAN_PATTERN, undefined);
  assert.equal(s.env.FD_RELEASES_DIR, undefined);
  const m = message(() => load(folder(f => { f.extra["owner--second.json"] = { repository: "owner/second", checkout: "/x", apps: { builder: "b", release: "r" }, releases: f.p.releases }; })));
  assert.match(m, /More than one project has a releases block/);
  assert.match(message(() => loadSettings(path.join(os.tmpdir(), "no-such-settings-folder"), { steps })), /cannot be read/);
  assert.match(message(() => load(folder(f => { delete f.p.releases; }))), /releases\.records_checkout|records_checkout/, "a step that asks for the release records names them");
  const dir = folder(); fs.writeFileSync(path.join(dir, "driver.json"), "{ not json");
  assert.match(message(() => load(dir)), /not valid JSON/);
});

test("the main project is the one with releases, else the first; the other projects are kept", () => {
  const s = load(folder(f => { f.extra["aaa--first.json"] = { repository: "aaa/first", checkout: "/c", apps: { builder: "b", release: "r" } }; }));
  assert.equal(s.main.repository, "owner/repository");
  assert.deepEqual(s.projects.map(p => p.repository).sort(), ["aaa/first", "owner/repository"]);
  const t = loadSettings(folder(f => { delete f.p.releases; f.extra["aaa--first.json"] = { repository: "aaa/first", checkout: "/c", apps: { builder: "b", release: "r" } }; }), { steps: [] });
  assert.equal(t.main.repository, "aaa/first");
});

test("a step's own keys are checked, but its default is words for people, never a value taken for the setting", () => {
  const dir = folder();
  const s = loadSettings(dir, { stepSettings: [[{ key: "steps.other.where", required: false, default: "none", meaning: "x" }]] });
  assert.equal(s.settings.steps.other, undefined, "'none' is not put into the settings");
  assert.match(message(() => loadSettings(dir, { stepSettings: [[{ key: "steps.other.must", required: true, meaning: "y" }]] })), /steps\.other\.must/);
  assert.equal(message(() => loadSettings(dir, { stepSettings: [[{ key: "projects[main].releases.records_checkout", required: true }, { key: "projects[main].checkout", required: true }, { key: "projects[].trust", required: false }]] })), "", "a step's way of naming the main project's keys is understood");
});

test("the settings carry no value of anyone in particular, and an empty netns means none", () => {
  const s = load(folder());
  assert.equal(s.env.FD_FORGE_NETNS, "", "empty is kept where empty is meant");
  const text = JSON.stringify(CORE.map(c => [c.key, c.def ? String(c.def(() => "x", "/etc/godspeed-forge")) : ""]));
  assert.ok(!/MichaelZelbel|godspeed-archon|\/home\/godspeed-forge|hermes/.test(text), "no default names a person, a server or a user");
  assert.ok(!CORE.some(c => /^(ai|budget)\./.test(c.key)), "no setting of the AI runs or their budget");
});

test("item 7 (the Forge 0.3.3): a server's driver.json that still has steps.stage.stop_file and stop_max_age_minutes starts cleanly, and neither reaches any step", () => {
  const dir = folder(f => { f.d.steps = { ...(f.d.steps || {}), stage: { ...((f.d.steps || {}).stage || {}), stop_file: "/var/lib/godspeed-forge/nothing-reads-this", stop_max_age_minutes: 5 } }; });
  const s = loadSettings(dir, { steps: [...steps, { name: "stage", SETTINGS: stageStep.SETTINGS }] });
  assert.equal(s.settings.steps.stage.stop_file, "/var/lib/godspeed-forge/nothing-reads-this", "it is still in the file: nobody deleted it");
  assert.deepEqual(Object.keys(s.env).filter(k => /STOP/i.test(k)), [], "but no setting turns it into anything the steps read");
  assert.ok(!stageStep.SETTINGS.some(x => /stop/i.test(x.key)));
  assert.equal(s.env.FD_REPO, "owner/repository", "everything else loads as before");
});
