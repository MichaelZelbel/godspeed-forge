import { TEST_ENV } from "./env.mjs";
// node --test driver/test/test-checkouts.mjs   (the Forge 0.3.1, ticket 08, issue #157: the factory's checkouts stay the factory's)
import { test } from "./harness.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import cp, { spawnSync } from "node:child_process";
import { rootGitRefusal, gitFolders, gitAs, gitInDir, factoryAccount, checkoutsFrom, enforceCheckoutGuard, refusedGit } from "../checkout-guard.mjs";

const HOME = "/home/godspeed-forge", CHECKOUT = `${HOME}/godspeed-mission-control`;
const FORGE = { user: "godspeed-forge", home: HOME };
const AS_ROOT = { account: FORGE, root: true };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "fd-guard-"));

test("issue #157: git as root in the factory user's home is refused however it names the folder; wrapped as the factory user, outside the home, or not as root it runs", () => {
  // what the acting run did on 2026-11-22 at 01:16, and what the factory's own fetch then could not do
  for (const [file, args, opts] of [
    ["git", ["checkout", "archon/task-archon-loop-0601e400"], { cwd: CHECKOUT }],
    ["git", ["-C", CHECKOUT, "fetch", "origin"], {}],
    ["/usr/bin/git", ["-C", HOME, "-C", "godspeed-mission-control", "merge", "origin/main"], { cwd: "/" }],
    ["git", ["-C", "/tmp", "-C", "../home/godspeed-forge/querino", "status"], {}],
    ["git", ["--git-dir=/home/godspeed-forge/godspeed-mission-control/.git", "log"], { cwd: "/" }],
    ["git", ["--work-tree", CHECKOUT, "checkout", "."], { cwd: "/" }],
    ["git", ["log"], { cwd: "/", env: { GIT_DIR: `${CHECKOUT}/.git` } }],
    ["env", ["-i", "HOME=/root", "git", "-C", CHECKOUT, "commit", "-m", "x"], {}],
    ["git", ["-c", "safe.directory=*", "-C", CHECKOUT, "worktree", "add", "/tmp/x"], {}],
    ["git", ["clone", "-q", "https://github.com/o/r.git", `${HOME}/factory-driver/r`], { cwd: "/root" }],
    ["git", ["-C", "/root", "clone", "--depth", "1", "https://github.com/o/r.git", "../home/godspeed-forge/r2"], {}],
    ["git", ["config", "--file", `${CHECKOUT}/.git/config`, "--add", "x.y", "z"], { cwd: "/" }], // a path named anywhere in its arguments
    ["git", ["-C", "/var/lib/x", "worktree", "add", `${HOME}/lap`], {}],
    ["git", ["-C", "/var/lib/x", "diff", `--output=${HOME}/out.diff`], {}],
    ["git", ["clone", "-q", CHECKOUT, "/var/lib/x/repo"], { cwd: "/" }], // root's git names nothing there, not even to read it
    // through the programs that only run another command, as root still
    ["env", ["-C", CHECKOUT, "git", "checkout", "main"], { cwd: "/" }],
    ["env", [`--chdir=${CHECKOUT}`, "git", "status"], { cwd: "/" }],
    ["/usr/bin/env", ["-S", `git -C ${CHECKOUT} fetch`], {}],
    ["timeout", ["-s", "KILL", "60", "nice", "-n", "5", "git", "-C", CHECKOUT, "fetch"], {}],
    ["nohup", ["setsid", "stdbuf", "-oL", "ionice", "-c", "3", "git", "pull"], { cwd: CHECKOUT }],
    ["sudo", ["-D", CHECKOUT, "git", "checkout", "."], { cwd: "/" }],
    ["runuser", ["-u", "root", "--", "git", "-C", CHECKOUT, "fetch"], {}],
  ]) assert.match(rootGitRefusal(file, args, opts, AS_ROOT), /^refused: git .* as root in \/home\/godspeed-forge.*it runs as godspeed-forge \(runuser -u godspeed-forge --\), never as root/, `${file} ${args.join(" ")}`);
  for (const [file, args, opts] of [
    ["runuser", ["-u", "godspeed-forge", "--", "git", "-C", CHECKOUT, "fetch"], {}], // wrapped: the factory user's own git
    ["ip", ["netns", "exec", "godspeed-forge", "runuser", "-u", "godspeed-forge", "--", "git", "-C", CHECKOUT, "fetch"], {}],
    ["timeout", ["60", "sudo", "-u", "godspeed-forge", "git", "-C", CHECKOUT, "fetch"], {}], // as the factory user, through wrappers
    ["timeout", ["60", "git", "-C", "/var/lib/x", "fetch"], { cwd: CHECKOUT }], // -C takes it out of the home
    ["sudo", ["-l", "git", "-C", CHECKOUT, "status"], {}], // asks what may run, runs nothing
    ["env", ["--help", "git", "-C", CHECKOUT, "status"], {}],
    ["nohup", ["--version", "git", "-C", CHECKOUT, "status"], {}],
    ["git", ["-C", "/usr/local/lib/godspeed-forge/godspeed-dev", "pull", "--ff-only"], {}], // the release records: root's own clone
    ["git", ["-C", "/var/lib/godspeed-keep-main-green/product.git", "fetch"], {}], // a step's own clone
    ["git", ["-C", "/var/lib/x", "push", "origin", "HEAD:refs/heads/fix/a-b", "https://github.com/o/r.git"], {}], // refs and addresses are no folders
    ["git", ["-C", "/home/godspeed-forgery", "status"], {}], // only the home itself, not a name that starts like it
    ["chown", ["-R", "godspeed-forge:", CHECKOUT], {}], // not git
  ]) assert.equal(rootGitRefusal(file, args, opts, AS_ROOT), "", `${file} ${args.join(" ")}`);
  assert.equal(rootGitRefusal("git", ["-C", CHECKOUT, "fetch"], {}, { account: FORGE, root: false }), "", "not root: the factory user's own git");
  assert.equal(rootGitRefusal("git", ["-C", "/root/projects/o/r", "fetch"], {}, { account: { user: "root", home: "/root" }, root: true }), "", "a factory that runs as root (a server the Forge set up) owns its folders as root");
  assert.equal(rootGitRefusal("git", ["-C", CHECKOUT, "fetch"], {}, { account: { user: "", home: "" }, root: true }), "", "no factory user named: nothing to keep");
  assert.deepEqual(gitFolders(["-C", "a", "-C", "b", "status"], "/x"), ["/x/a/b"]);
  // the same git in a shell command line
  for (const [file, args, opts] of [
    ["bash", ["-c", `cd ${CHECKOUT} && git checkout archon/task-archon-loop-0601e400`], {}],
    ["/bin/sh", ["-ec", `git -C '${HOME}/querino' fetch origin`], {}],
    ["bash", ["-lc", "git status --short"], { cwd: CHECKOUT }],
    ["env", ["-i", "PATH=/usr/bin", "bash", "-c", `git config --file "${CHECKOUT}/.git/config" --get remote.origin.url`], {}],
    [`git -C ${CHECKOUT} merge origin/main`, [], { shell: true }],
    ["bash", ["-c", "cd \"$FD_FORGE_HOME/godspeed-mission-control\"; git checkout main"], { env: { FD_FORGE_HOME: HOME } }], // the home through the environment
    ["bash", ["-c", "cd ${FD_FORGE_HOME}/querino && git pull"], { env: { FD_FORGE_HOME: HOME } }],
    ["sh", ["-c", "cd ~/godspeed-mission-control && git status"], { env: { HOME } }],
  ]) assert.match(rootGitRefusal(file, args, opts, AS_ROOT), /^refused: a shell command that runs git as root names \/home\/godspeed-forge/, `${file} ${args.join(" ")}`);
  for (const [file, args] of [
    ["runuser", ["-u", "godspeed-forge", "--", "bash", "-c", `git -C ${CHECKOUT} fetch`]], // wrapped
    ["bash", ["-c", `ls ${CHECKOUT}/.factory; cat ${HOME}/.factory-env`]], // no git
    ["bash", ["-c", "git -C /usr/local/lib/godspeed-forge/godspeed-dev pull --ff-only -q"]], // git elsewhere
    ["bash", ["-c", `curl -s https://github.com/o/r; ls ${HOME}/.digit`]], // the word git only inside other words
  ]) assert.equal(rootGitRefusal(file, args, {}, AS_ROOT), "", `${file} ${args.join(" ")}`);
});

test("issue #157: every driver process (a round, a step) puts the guard up with the factory user its settings name, and the installer's records pull runs as that user when the records live in its home", async () => {
  const { cli } = await import("../driver.mjs");
  const { renderUnits } = await import("../install.mjs");
  const envBefore = { ...process.env }; // the command puts the settings into the environment: the other tests get theirs back
  try {
    const example = JSON.parse(fs.readFileSync(new URL("../settings.example.json", import.meta.url), "utf8"));
    const dir = tmp(); fs.mkdirSync(path.join(dir, "projects"));
    const d = example["driver.json"]; d.server.state_dir = path.join(dir, "state");
    fs.writeFileSync(path.join(dir, "driver.json"), JSON.stringify(d)); fs.writeFileSync(path.join(dir, "projects", "owner--repository.json"), JSON.stringify(example["projects/owner--repository.json"]));
    const guards = [], step = { name: "beta", STEP: { name: "beta", everyMinutes: 10, maxMinutes: 30, inRound: false }, SETTINGS: [], run: async () => ({ ok: true, summary: "fine" }), module: {} };
    const io = { found: { steps: [step], errors: [] }, log: () => {}, err: () => {}, isActive: () => false, guard: a => { guards.push(a); return () => {}; } };
    assert.equal(await cli(["--step", "beta", "--settings-dir", dir], io), 0);
    assert.deepEqual(guards, [{ user: "factory", home: "/home/factory" }]);
  } finally { for (const k of Object.keys(process.env)) if (!(k in envBefore)) delete process.env[k]; Object.assign(process.env, envBefore); }
  const source = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
  const units = records => renderUnits(source, { dir: "/etc/godspeed-forge", get: k => ({ "releases.records_checkout": records, "server.factory_user": "godspeed-forge", "server.factory_home": HOME, "server.node": "/usr/bin/node", "server.state_dir": "/var/lib/s" })[k] }, "/usr/local/lib/d")["factory-driver.service"];
  assert.match(units(`${HOME}/records`), /^ExecStartPre=-\/usr\/sbin\/runuser -u godspeed-forge -- \/usr\/bin\/env HOME=\/home\/godspeed-forge \/usr\/bin\/git -C \/home\/godspeed-forge\/records pull --ff-only -q$/m);
  assert.match(units("/usr/local/lib/godspeed-forge/godspeed-dev"), /^ExecStartPre=-\/usr\/bin\/git -C \/usr\/local\/lib\/godspeed-forge\/godspeed-dev pull --ff-only -q$/m, "root's own records clone, as before");
});

test("issue #157: the account and the checkouts come from the settings, the way the driver names them", () => {
  assert.deepEqual(factoryAccount({ server: { factory_user: "godspeed-forge", factory_home: "/home/godspeed-forge/" } }), FORGE);
  assert.deepEqual(factoryAccount({ server: { factory_user: "factory" } }), { user: "factory", home: "/home/factory" });
  assert.deepEqual(factoryAccount(TEST_ENV), FORGE);
  assert.deepEqual(checkoutsFrom({ FD_PROJECT_CHECKOUTS: JSON.stringify({ "godspeed-mission-control": CHECKOUT, querino: `${HOME}/querino/`, bad: "relative/path", spaced: "/home/a b" }), FD_SOURCE_CHECKOUT: CHECKOUT }), [CHECKOUT, `${HOME}/querino`]);
  assert.deepEqual(checkoutsFrom({ FD_PROJECT_CHECKOUTS: "not json" }), []);
});

test("issue #157: the way to run git in a factory folder is as the factory user, and only when the driver is root and the folder is the factory's", () => {
  assert.deepEqual(gitAs(FORGE, ["-C", CHECKOUT, "fetch"], { root: true }), ["runuser", ["-u", "godspeed-forge", "--", "env", `HOME=${HOME}`, "GIT_TERMINAL_PROMPT=0", "git", "-C", CHECKOUT, "fetch"]]);
  assert.deepEqual(gitAs(FORGE, ["status"], { root: false }), ["git", ["status"]]);
  assert.deepEqual(gitInDir(FORGE, CHECKOUT, ["merge-base", "--is-ancestor", "a", "b"], { root: true })[0], "runuser");
  assert.deepEqual(gitInDir(FORGE, "/usr/local/lib/godspeed-forge/godspeed-dev", ["pull", "--ff-only", "-q"], { root: true }), ["git", ["-C", "/usr/local/lib/godspeed-forge/godspeed-dev", "pull", "--ff-only", "-q"]], "root's own records clone stays root's");
  const [file, args] = gitInDir(FORGE, CHECKOUT, ["fetch"], { root: true });
  assert.equal(rootGitRefusal(file, args, {}, AS_ROOT), "", "what it makes passes the guard");
});

test("issue #157: in the driver's process the guard stands in front of child_process: root's git in a factory folder answers like a command that could not start, the rest runs, and it comes off again", () => {
  const home = tmp(), repo = path.join(home, "checkout");
  fs.mkdirSync(repo);
  assert.equal(spawnSync("git", ["init", "-q", repo]).status, 0);
  const said = [];
  const before = refusedGit.length;
  const off = enforceCheckoutGuard({ user: "factory-test", home }, { root: true, log: m => said.push(m) });
  try {
    for (const run of [cp.spawnSync, spawnSync]) { // the module's function and an imported name, as every step imports it
      const r = run("git", ["-C", repo, "commit", "--allow-empty", "-m", "as root"], { encoding: "utf8" });
      assert.equal(r.status, null);
      assert.equal(r.error.code, "EROOTGIT");
      assert.match(r.stderr, /^refused: git -C .* as root in .*checkout, which is inside the factory user's home/);
    }
    assert.throws(() => cp.execFileSync("git", ["-C", repo, "status"]), /refused: git/);
    assert.throws(() => cp.spawn("git", ["fetch"], { cwd: repo }), /refused: git/);
    assert.throws(() => cp.execSync("git commit --allow-empty -m x", { cwd: repo }), /refused: a shell command that runs git as root/);
    assert.equal(spawnSync("git", ["--version"], { encoding: "utf8", cwd: os.tmpdir() }).status, 0, "git elsewhere runs");
    assert.equal(spawnSync(process.execPath, ["-e", "process.exit(0)"]).status, 0, "anything else runs");
    assert.equal(refusedGit.length - before, 5);
    assert.equal(said.length, 5, "each refusal is said where the round's log goes");
  } finally { off(); }
  assert.equal(spawnSync("git", ["-C", repo, "log", "--oneline"], { encoding: "utf8" }).stdout, "", "nothing was committed in the checkout");
  assert.equal(spawnSync("git", ["-C", repo, "status", "--short"]).status, 0, "taken off: git runs there again");
  assert.equal(enforceCheckoutGuard(FORGE, { root: false })(), undefined, "not root: nothing is put in front");
  assert.equal(cp.spawnSync, spawnSync);
});

test("issue #157: a file the driver's root process makes in the factory user's home is given to the owner of its folder at once: a file in a checkout's .factory folder, made or written again through a temporary file; a folder of root's keeps root's", async () => {
  const home = tmp(), checkout = path.join(home, "godspeed-mission-control"), factory = path.join(checkout, ".factory"), rootsOwn = path.join(home, "root-only");
  fs.mkdirSync(factory, { recursive: true }); fs.mkdirSync(rootsOwn);
  // what only root sees: everything this process makes comes out root's (uid 0); the factory user's folders are uid 1001
  const given = new Map(), chowned = [];
  const key = p => path.resolve(String(p));
  const fsOps = {
    lstat: p => ({ uid: given.has(key(p)) ? given.get(key(p)) : 0 }),
    stat: p => ({ uid: key(p) === key(rootsOwn) ? 0 : given.get(key(p)) ?? 1001, gid: 1001 }),
    lchown: (p, uid, gid) => { chowned.push([path.relative(home, p).replace(/\\/g, "/"), uid, gid]); given.set(key(p), uid); },
  };
  const off = enforceCheckoutGuard({ user: "factory-test", home }, { root: true, log: () => {}, fsOps });
  try {
    fs.writeFileSync(path.join(factory, "notes.txt"), "x\n", { flag: "wx" });
    assert.deepEqual(chowned, [["godspeed-mission-control/.factory/notes.txt", 1001, 1001]]);
    // the other way of writing a file: a temporary file renamed over it
    const tmpFile = path.join(factory, `notes.txt.${process.pid}.tmp`);
    fs.writeFileSync(tmpFile, "y\n"); given.delete(key(path.join(factory, "notes.txt")));
    fs.renameSync(tmpFile, path.join(factory, "notes.txt"));
    assert.deepEqual(chowned.slice(1).map(c => c[0]), [`godspeed-mission-control/.factory/notes.txt.${process.pid}.tmp`, "godspeed-mission-control/.factory/notes.txt"]);
    // folders made in one go, the outer first; a file opened to be written; nothing outside the home; a folder of root's keeps its files
    chowned.length = 0;
    fs.mkdirSync(path.join(home, "work", "a", "b"), { recursive: true });
    const fd = fs.openSync(path.join(home, "work", "log.txt"), "a"); fs.closeSync(fd);
    fs.writeFileSync(path.join(rootsOwn, "kept.txt"), "x");
    const outside = path.join(tmp(), "elsewhere.txt"); fs.writeFileSync(outside, "x");
    assert.deepEqual(chowned.map(c => c[0]), ["work", "work/a", "work/a/b", "work/log.txt"]);
    fs.rmSync(path.join(factory, "notes.txt"));
  } finally { off(); }
  chowned.length = 0;
  fs.writeFileSync(path.join(home, "after.txt"), "x");
  assert.deepEqual(chowned, [], "taken off with the guard");
});
