// The stage step in a Godspeed folder that belongs to an ordinary account (driver/steps/release/staging.mjs), run
// for real against stand-ins: the scripts the step sends are the real ones, only the installer comes from a file and
// the pauses are shorter. The stand-ins behave as the product's own programs do (its
// notebook/scripts/install-native-notebook.sh with GODSPEED_UPDATE_MODE, and its start.mjs): an installer that gets
// a version ready or switches it in, a start program that changes over on SIGUSR2, and a loop that starts it again
// when it ends with 75, as systemd does.
//
// It needs Linux (/proc, SIGUSR2). Run as an ordinary account, the folder is that account's own. What only root can
// show, working in the folder of somebody else, needs a throwaway account: with FORGE_TEST_AS_ROOT=1, as root, this
// file makes one, runs everything against it and removes it. On GitHub's machines it starts itself that way.
// test cases: 20
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testCase } from './cases.mjs';
import { configure } from '../driver/steps/release/config.mjs';
import * as G from '../driver/steps/release/staging.mjs';
import { queueNotice } from '../driver/steps/release/auto-stage.mjs';

const linux = process.platform === 'linux';
const root = linux && process.getuid() === 0;
const forOther = root && process.env.FORGE_TEST_AS_ROOT === '1';

const command = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  assert.equal(r.status, 0, `${cmd} ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
let owner = linux ? { name: os.userInfo().username, uid: process.getuid(), gid: process.getgid(), home: os.homedir() } : null;
if (forOther) {
  const name = `forge-test-${process.pid}`;
  command('useradd', ['--create-home', '--shell', '/bin/bash', name]);
  // userdel refuses an account that still runs something, as after a failed case.
  process.on('exit', () => { spawnSync('pkill', ['-KILL', '-u', name]); spawnSync('userdel', ['--remove', name]); });
  owner = { name, uid: Number(command('id', ['-u', name])), gid: Number(command('id', ['-g', name])), home: `/home/${name}` };
}

const cleanups = [];
async function check(name, { needs = 'account' }, fn) {
  testCase(name);
  const can = needs === 'other' ? forOther : linux && (!root || forOther);
  if (!can) return console.log(`  not run here: it needs ${needs === 'other' ? 'root and a throwaway account (FORGE_TEST_AS_ROOT=1)' : 'Linux and an ordinary account'}`);
  try { await fn(); } finally { for (const clean of cleanups.splice(0).reverse()) clean(); }
}

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const PRODUCT = 'someone/product';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (what, fn, ms = 20000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await fn()) return;
  assert.fail(`waited in vain for ${what}`);
};

const INSTALLER = `#!/usr/bin/env bash
set -eu
root=$1; state=$root/.godspeed/integrated-runtime; u=$root/.godspeed/update; ref=$GODSPEED_PRODUCT_REF; say=$root/../say
case "\${GODSPEED_UPDATE_MODE:-}" in
  prepare)
    [ ! -e "$say/slow" ] || sleep 1
    mkdir -p "$state/versions/$ref/notebook/scripts"
    if [ -e "$say/service-changed" ]; then echo 'This update changes how the computer starts the notebook, which needs the administrator. Run godspeed-update in a terminal.' >&2; exit 1; fi
    if [ -e "$say/no-build" ]; then echo 'npm error' >&2; exit 7; fi
    cp "$0" "$state/versions/$ref/notebook/scripts/install-native-notebook.sh"
    echo '{"version":"2.0.9"}' > "$state/versions/$ref/notebook/package.json"
    printf '{"commit":"%s","env":{}}\\n' "$ref" > "$u/switch.json"
    echo 'The new version is ready beside the one that runs.' >&2 ;;
  switch)
    before=$(cat "$state/version")
    if [ -e "$say/no-switch" ]; then echo 'The pre-upgrade backup could not be made, so the upgrade was not started.' >&2; exit 1; fi
    echo "A backup of your knowledge and media was made at: $state/backups/new-$before" >&2
    echo "$before" > "$state/previous-version"; echo "$ref" > "$state/version"
    printf '{"from":"%s","to":"%s","backup":"%s"}\\n' "$before" "$ref" "$state/backups/new-$before" > "$u/trial.json" ;;
  *) echo 'run straight' > "$say/run-straight"; exit 1 ;;
esac
`;

const START = (folder, port) => `import fs from "node:fs"; import http from "node:http"; import { spawnSync } from "node:child_process";
const root = ${JSON.stringify(folder)}, r = root + "/.godspeed/integrated-runtime", u = root + "/.godspeed/update";
const read = (n) => { try { return JSON.parse(fs.readFileSync(u + "/" + n, "utf8")); } catch { return null; } };
const status = (state, message) => fs.writeFileSync(u + "/status.json", JSON.stringify({ ...read("status.json"), state, message }));
fs.writeFileSync(u + "/start.pid", String(process.pid));
fs.appendFileSync(root + "/../starts", process.pid + "\\n");
const handover = read("switch.json");
if (handover) {
  fs.rmSync(u + "/switch.json");
  const out = fs.openSync(u + "/update.log", "a");
  spawnSync("bash", [r + "/versions/" + handover.commit + "/notebook/scripts/install-native-notebook.sh", root], { stdio: ["ignore", out, out], env: { ...process.env, GODSPEED_UPDATE_MODE: "switch", GODSPEED_PRODUCT_REF: handover.commit } });
  if (read("trial.json")) process.exit(75);
  status("failed", "The new version could not be switched in, so the version that ran before is running.");
}
const trial = read("trial.json");
if (trial && fs.existsSync(root + "/../say/broken")) {
  await new Promise((done) => setTimeout(done, 500));
  fs.writeFileSync(r + "/version", trial.from + "\\n");
  fs.rmSync(u + "/trial.json");
  status("failed", "The new version did not start, so the version that ran before is running again.");
  process.exit(75);
}
http.createServer((q, a) => a.end(JSON.stringify({ ok: true, version: "2.0.9" }))).listen(${port}, "127.0.0.1", () => {
  if (trial) { fs.rmSync(u + "/trial.json"); setTimeout(() => status("updated", "Updated."), 300); }
});
process.on("SIGUSR2", () => setTimeout(() => process.exit(75), 100));
`;

// One throwaway server: the account's folder on version A, its notebook running unless told otherwise. The settings
// name it through links in a folder only the one who runs this can enter, as /root/godspeed is after such a move.
async function world({ runs = true } = {}) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-owner-'));
  cleanups.push(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const port = await new Promise(done => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => done(p)); });
  });
  const folder = `${top}/godspeed`, staging = `${top}/godspeed-staging`, links = `${top}/links`;
  const r = `${folder}/.godspeed/integrated-runtime`, u = `${folder}/.godspeed/update`;
  for (const d of [`${r}/versions/${A}/notebook`, `${r}/runtime/node-v22.0.0/bin`, u, staging, `${top}/say`]) fs.mkdirSync(d, { recursive: true });
  fs.symlinkSync(process.execPath, `${r}/runtime/node-v22.0.0/bin/node`);
  fs.writeFileSync(`${r}/versions/${A}/notebook/package.json`, '{"version":"2.0.8"}');
  fs.writeFileSync(`${r}/version`, `${A}\n`);
  // An earlier update's words: its backup is not this install's.
  fs.writeFileSync(`${u}/update.log`, 'A backup of your knowledge and media was made at: /an/older/one\n');
  fs.writeFileSync(`${top}/installer.sh`, INSTALLER);
  fs.writeFileSync(`${r}/start.mjs`, START(folder, port));
  if (root) command('chown', ['-R', `${owner.uid}:${owner.gid}`, top]);
  fs.mkdirSync(links, { mode: 0o700 });
  fs.symlinkSync(folder, `${links}/godspeed`);
  fs.symlinkSync(staging, `${links}/godspeed-staging`);
  configure({ productRepo: PRODUCT, server: 'this-machine', godspeedOnServer: `${links}/godspeed`, stagingOnServer: `${links}/godspeed-staging`, noticesFile: `${links}/godspeed/.godspeed/notices.json`, notifyCommand: '', healthUrl: `http://127.0.0.1:${port}/health`, stagingOnServerItself: true });
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  const url = G.installerUrl(PRODUCT, B);
  const here = script => script.replaceAll(url, `file://${top}/installer.sh`).replaceAll('sleep 3\n', 'sleep 0.1\n').replaceAll('-gt 300 ]', `-gt ${w.patience} ]`);
  const w = {
    top, folder, staging, links, r, u, env,
    patience: 300, // seconds the install waits for the service to start again
    say: name => fs.writeFileSync(`${top}/say/${name}`, ''),
    has: file => fs.existsSync(file),
    read: file => fs.readFileSync(file, 'utf8').trim(),
    // A file as the notebook itself would leave it.
    leave: (file, text) => { fs.writeFileSync(file, text); if (root) fs.chownSync(file, owner.uid, owner.gid); },
    starts: () => fs.readFileSync(`${top}/starts`, 'utf8').trim().split('\n').map(Number),
    install: () => G.onServer(env, () => here(G.installScript({ ownerRepo: PRODUCT, version: '2.0.9', commit: B }))),
    look: () => { const l = G.look(env); assert.ok(l.reachable, l.why); return l; },
    poll: () => G.keyValues(G.onServer(env, () => G.pollScript('2.0.9')).stdout),
    done: async () => {
      let p;
      await until('the install to end', () => (p = w.poll()).exit);
      return { ...p, tail: Buffer.from(p.tail || '', 'base64').toString('utf8') };
    },
    // What in the account's folders is not the account's.
    strangers: () => command('find', [folder, staging, '!', '-uid', String(owner.uid)])
  };
  if (runs) {
    // systemd's part: started again only when it ends with an error.
    const service = spawn('bash', ['-c', 'while :; do "$0" "$1"; [ $? = 75 ] || exit; sleep 0.2; done', process.execPath, `${r}/start.mjs`],
      { detached: true, stdio: 'ignore', cwd: '/', env: { PATH: process.env.PATH, HOME: owner.home }, ...(root ? { uid: owner.uid, gid: owner.gid } : {}) });
    w.stopService = () => { try { process.kill(service.pid, 'SIGKILL'); } catch { /* gone already */ } };
    cleanups.push(() => { try { process.kill(-service.pid, 'SIGKILL'); } catch { /* gone already */ } });
    await until('the notebook to answer', () => G.look(env).health?.ok === true);
  }
  return w;
}

await check('a version is got ready, switched in by the notebook itself, and everything stays the account\'s', {}, async () => {
  const w = await world();
  w.say('slow');
  assert.equal(w.look().installing, 0);
  assert.equal(G.ACCOUNT.name, owner.name);
  assert.deepEqual([G.GODSPEED_ON_SERVER, G.STAGING_ON_SERVER], [w.folder, w.staging], 'the real folders, not the links to them');
  const started = w.install();
  assert.equal(started.code, 0, started.stderr);
  assert.notEqual(w.look().installing, 0, 'the look counts this route\'s processes');
  const second = w.install();
  assert.equal(second.code, 3, 'a second install beside it is refused');
  assert.match(second.stderr, /Another install is running/);
  const p = await w.done();
  assert.equal(p.exit, '0', p.tail);
  assert.equal(p.backup, `${w.r}/backups/new-${A}`, 'the backup of this install, not the older one in the same log');
  assert.equal(p.reason, '');
  assert.equal(w.read(`${w.r}/version`), B);
  assert.equal(w.starts().length, 3, 'started, switched, tried');
  assert.equal(w.look().installing, 0);
  for (const f of ['lock', 'switch.json', 'trial.json']) assert.ok(!w.has(`${w.u}/${f}`), `${f} is gone`);
  assert.ok(!w.has(`${w.top}/say/run-straight`), 'the installer never ran straight');
  const status = JSON.parse(w.read(`${w.u}/status.json`));
  assert.deepEqual([status.state, status.from, status.to], ['updated', '2.0.8', '2.0.9']);
  assert.equal(w.strangers(), '');
});

await check('a version whose notebook does not answer: the version before is put back, in the notebook\'s own words', {}, async () => {
  const w = await world();
  w.say('broken');
  w.install();
  const p = await w.done();
  assert.equal(p.exit, '1', p.tail);
  assert.match(p.reason, /^The new version did not start, so the version that ran before is running again\.$/);
  assert.equal(w.read(`${w.r}/version`), A);
  assert.equal(w.look().health.ok, true);
  assert.ok(!w.has(`${w.u}/lock`));
});

await check('a version that cannot be switched in leaves the one before running', {}, async () => {
  const w = await world();
  w.say('no-switch');
  w.install();
  const p = await w.done();
  assert.equal(p.exit, '1', p.tail);
  assert.match(p.reason, /could not be switched in/);
  assert.match(p.tail, /The pre-upgrade backup could not be made/, 'what the installer\'s second half said is in the log');
  assert.equal(p.backup, '', 'the older backup in the log is not taken for this install\'s');
  assert.equal(w.read(`${w.r}/version`), A);
});

await check('a version that changes the notebook\'s service is not installed and needs the administrator', {}, async () => {
  const w = await world();
  w.say('service-changed');
  w.install();
  const p = await w.done();
  assert.equal(p.exit, String(G.INSTALL_EXIT.byHand), p.tail);
  assert.match(p.reason, /changes how the server starts the notebook, which needs the administrator, so nothing was installed/);
  assert.equal(w.starts().length, 1, 'the notebook was not restarted');
  assert.equal(w.read(`${w.r}/version`), A);
  assert.ok(!w.has(`${w.r}/versions/${B}`), 'what was got ready is not left behind');
  assert.ok(!w.has(`${w.u}/switch.json`) && !w.has(`${w.u}/lock`));
});

await check('an installer that stops while it gets the version ready changes nothing', {}, async () => {
  const w = await world();
  w.say('no-build');
  w.install();
  const p = await w.done();
  assert.equal(p.exit, String(G.INSTALL_EXIT.nothingInstalled), p.tail);
  assert.match(p.reason, /^The installer exited 7 /);
  assert.equal(w.starts().length, 1);
});

await check('a start.pid that names another program is never signalled', {}, async () => {
  const w = await world({ runs: false });
  // Another program, and the same Node.js running another file: SIGUSR2 would end both.
  w.leave(`${w.top}/other.mjs`, 'setInterval(() => {}, 1000);\n');
  for (const [cmd, args] of [['sleep', ['60']], [process.execPath, [`${w.top}/other.mjs`]]]) {
    const other = spawn(cmd, args, { stdio: 'ignore', ...(root ? { uid: owner.uid, gid: owner.gid } : {}) });
    try {
      w.leave(`${w.u}/start.pid`, String(other.pid));
      w.install();
      const p = await w.done();
      assert.equal(p.exit, String(G.INSTALL_EXIT.nothingInstalled), p.tail);
      assert.match(p.reason, /does not run from its folder's own start program/);
      assert.ok(other.exitCode === null && other.signalCode === null, `${cmd} still runs`);
      assert.ok(!w.has(`${w.r}/versions/${B}`), 'nothing was even got ready');
    } finally { other.kill('SIGKILL'); }
  }
});

await check('the lock is the Update now button\'s own: a live one stops the install, a dead one is taken over', {}, async () => {
  const w = await world();
  w.leave(`${w.u}/lock`, String(process.pid));
  assert.notEqual(w.look().installing, 0, 'an update from the button counts');
  assert.equal(w.install().code, 3);
  // The button got there between the look and the install: the runner itself stops, and leaves the lock.
  fs.rmSync(`${w.u}/lock`);
  w.install();
  await w.done();
  w.leave(`${w.u}/lock`, String(process.pid));
  G.onServer(w.env, () => `bash ${G.installDir('2.0.9')}/install-on-server.sh`);
  assert.equal(w.poll().exit, String(G.INSTALL_EXIT.busy));
  assert.equal(w.read(`${w.u}/lock`), String(process.pid));
  // Its owner is gone: taken over.
  w.leave(`${w.u}/lock`, String(spawnSync('true').pid));
  assert.equal(w.look().installing, 0);
  w.leave(`${w.r}/version`, `${A}\n`);
  assert.equal(w.install().code, 0);
  const p = await w.done();
  assert.equal(p.exit, '0', p.tail);
  assert.ok(!w.has(`${w.u}/lock`));
});

await check('a service that does not start again is said, and nothing is left that would switch later', {}, async () => {
  const w = await world();
  w.stopService();
  w.patience = 1;
  w.install();
  const p = await w.done();
  assert.equal(p.exit, '1', p.tail);
  assert.match(p.reason, /did not start again within 5 minutes/);
  assert.ok(!w.has(`${w.u}/switch.json`) && !w.has(`${w.u}/lock`));
});

await check('the pin, the stage file and a message are written in the real folders as the account', {}, async () => {
  const w = await world({ runs: false });
  w.look();
  assert.equal(G.onServer(w.env, G.pinScript({ version: '2.0.9', commit: B, tag: 'candidate/2.0.9', at: 'now' })).code, 0);
  assert.equal(G.onServer(w.env, G.writeStageScript({ version: '2.0.9', stageText: '{"version":"2.0.9"}\n' })).code, 0);
  assert.equal(JSON.parse(w.read(`${w.staging}/pin`)).version, '2.0.9');
  assert.deepEqual([w.read(`${w.folder}/.godspeed/stage.json`), w.read(`${w.folder}/.godspeed/stage-ref`)], ['{"version":"2.0.9"}', 'candidate/2.0.9']);
  const message = { summary: 'It\'s on your "server".', status: 'ready', act: 'Answer "go".' };
  for (let i = 0; i < 2; i++) { const t = G.tell(w.env, message); assert.match(t.stdout, /notify_exit=0/, JSON.stringify(t)); }
  const { notices } = JSON.parse(w.read(`${w.folder}/.godspeed/notices.json`));
  assert.deepEqual(notices.map(n => n.text), ['It\'s on your "server". Answer "go".'], 'queued once');
  assert.equal(w.strangers(), '');
});

await check('a folder that is not there is refused, never taken for root\'s', {}, async () => {
  const w = await world({ runs: false });
  fs.rmSync(w.folder, { recursive: true });
  const l = G.look(w.env);
  assert.equal(l.reachable, false);
  assert.match(G.notReached(l), /^Your server \(this-machine\) cannot be worked on \(the folder \S+links\/godspeed could not be looked at: /);
});

await check('root queues a notice as the account, and never writes through a link the account made', { needs: 'other' }, async () => {
  const w = await world({ runs: false });
  const file = `${w.links}/godspeed/.godspeed/notices.json`;
  assert.equal(queueNotice(file, { id: 'a', text: 'one', about: 'x' }), true);
  assert.equal(queueNotice(file, { id: 'a', text: 'one again', about: 'x' }), false);
  assert.equal(queueNotice(file, { id: 'b', text: 'It\'s two', about: 'y' }), true);
  assert.deepEqual(JSON.parse(w.read(file)).notices.map(n => n.text), ['one', 'It\'s two']);
  assert.equal(w.strangers(), '');
  // The account turns its .godspeed folder into a link to a folder of root's.
  const roots = `${w.links}/roots`;
  fs.mkdirSync(roots);
  fs.renameSync(`${w.folder}/.godspeed`, `${w.folder}/before`);
  fs.symlinkSync(roots, `${w.folder}/.godspeed`);
  assert.throws(() => queueNotice(file, { id: 'c', text: 'three', about: 'z' }), /EACCES/);
  assert.deepEqual(fs.readdirSync(roots), []);
  assert.deepEqual([process.geteuid(), process.getegid()], [0, 0], 'root again afterwards');
});

await check('without the notify command a notice goes out as the account whose queue it is, not as the one whose Godspeed folder', { needs: 'other' }, async () => {
  const w = await world({ runs: false });
  const mine = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-root-'));
  cleanups.push(() => fs.rmSync(mine, { recursive: true, force: true }));
  configure({ godspeedOnServer: mine, stagingOnServer: `${mine}-staging`, notifyCommand: '/nowhere/notify --lane x' });
  const message = { summary: 'one', status: 'x', act: 'two' };
  assert.match(G.tell(w.env, message).stdout, /notify_exit=0/);
  assert.equal(JSON.parse(w.read(`${w.folder}/.godspeed/notices.json`)).notices.length, 1);
  assert.equal(w.strangers(), '');
  const roots = `${w.links}/roots`;
  fs.mkdirSync(roots);
  fs.renameSync(`${w.folder}/.godspeed`, `${w.folder}/before`);
  fs.symlinkSync(roots, `${w.folder}/.godspeed`);
  assert.doesNotMatch(G.tell(w.env, message).stdout, /notify_exit=0/);
  assert.deepEqual(fs.readdirSync(roots), []);
  configure({ notifyCommand: '/bin/echo as' });
  assert.match(G.tell(w.env, message).stdout, /^as --summary one --status x --act two\nnotify_exit=0$/m, 'a command that is there is the only way it goes');
});

await check('a Godspeed that runs in Docker gets its notices as its container\'s account, which has no name here', { needs: 'other' }, async () => {
  const w = await world({ runs: false });
  const folder = `${w.links}/volume/workspace`; // under folders only root may enter, as Docker's volumes are
  const file = `${folder}/.godspeed/notices.json`;
  const uid = 54321;
  assert.notEqual(spawnSync('id', ['-nu', String(uid)]).status, 0);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  command('chown', ['-R', `${uid}:${uid}`, folder]);
  configure({ godspeedOnServer: folder, noticesFile: file });
  assert.equal(queueNotice(file, { id: 'a', text: 'one', about: 'x' }), true);
  assert.match(G.tell(w.env, { summary: 'two', status: 'x', act: 'three' }).stdout, /notify_exit=0/);
  assert.deepEqual(JSON.parse(w.read(file)).notices.map(n => n.text), ['one', 'two three']);
  assert.equal(command('find', [folder, '!', '-uid', String(uid)]), '');
  const l = G.look(w.env);
  assert.match(l.why, /belongs to the account number 54321, which has no name there, so no version can be put in it/);
});

await check('a link the account made to a folder of root\'s is not worked in as root', { needs: 'other' }, async () => {
  const w = await world({ runs: false });
  const roots = `${w.links}/roots`;
  fs.mkdirSync(`${roots}/.godspeed`, { recursive: true });
  fs.renameSync(w.folder, `${w.top}/before`);
  fs.symlinkSync(roots, w.folder);
  const l = G.look(w.env);
  assert.equal(l.reachable, false);
  assert.match(l.why, new RegExp(`belongs to root, but \\S+ on the way to it belongs to ${owner.name}`));
  assert.throws(() => queueNotice(`${w.links}/godspeed/.godspeed/notices.json`, { id: 'a', text: 'one', about: 'x' }), /belongs to root, but/);
  assert.deepEqual(fs.readdirSync(`${roots}/.godspeed`), []);
});

await check('a staging folder that is not the account\'s gives way to one in its home', { needs: 'other' }, async () => {
  const w = await world({ runs: false });
  fs.rmSync(`${w.links}/godspeed-staging`);
  fs.mkdirSync(`${w.links}/godspeed-staging`);
  w.look();
  assert.equal(G.STAGING_ON_SERVER, `${owner.home}/godspeed-staging`);
  assert.equal(G.onServer(w.env, G.pinScript({ version: '2.0.9', commit: B, tag: 'candidate/2.0.9', at: 'now' })).code, 0);
  assert.equal(fs.statSync(`${owner.home}/godspeed-staging/pin`).uid, owner.uid);
});

await check('a folder of root\'s is worked in as root, in the folders of the settings, with the installer itself', { needs: 'other' }, async () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-root-'));
  cleanups.push(() => fs.rmSync(top, { recursive: true, force: true }));
  fs.mkdirSync(`${top}/real/.godspeed`, { recursive: true });
  fs.symlinkSync(`${top}/real`, `${top}/godspeed`);
  configure({ godspeedOnServer: `${top}/godspeed`, stagingOnServer: `${top}/godspeed-staging`, noticesFile: `${top}/godspeed/.godspeed/notices.json`, stagingOnServerItself: true });
  const env = { ...process.env, FROM_THE_DRIVER: 'kept' };
  const r = G.onServer(env, 'echo "who=$(id -un)"; echo "at=$PWD"; echo "had=$FROM_THE_DRIVER"');
  assert.deepEqual(G.keyValues(r.stdout), { who: 'root', at: '/root', had: 'kept' });
  assert.deepEqual([G.ACCOUNT, G.GODSPEED_ON_SERVER, G.STAGING_ON_SERVER], [null, `${top}/godspeed`, `${top}/godspeed-staging`]);
  const script = G.installScript({ ownerRepo: PRODUCT, version: '2.0.9', commit: B });
  assert.ok(script.includes(`env -u GODSPEED_DIR PATH=/root/.local/bin:$PATH GODSPEED_PRODUCT_REF=${B} GODSPEED_STARTER_REF=${B} bash ${top}/godspeed-staging/2.0.9/install-native-notebook.sh ${top}/godspeed;`));
  assert.ok(!script.includes('GODSPEED_UPDATE_MODE'));
  assert.equal(queueNotice(`${top}/godspeed/.godspeed/notices.json`, { id: 'a', text: 'one', about: 'x' }), true);
  assert.equal(fs.statSync(`${top}/real/.godspeed/notices.json`).uid, 0);
});

// Another program that holds the queue's lock folder, as Godspeed's own notice writer does: it has read the queue and
// writes it back whole after `ms`. -> { finished: a promise of its end }, given once it holds the lock.
function otherWriter(file, ms, notice) {
  const lock = `${file}.lock`;
  const code = `const fs=require('fs');fs.mkdirSync(${JSON.stringify(lock)});const q=JSON.parse(fs.readFileSync(${JSON.stringify(file)},'utf8'));console.log('held');setTimeout(()=>{q.notices.push(${JSON.stringify(notice)});fs.writeFileSync(${JSON.stringify(file)},JSON.stringify(q));fs.rmdirSync(${JSON.stringify(lock)});},${ms});`;
  const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise(resolve => child.stdout.once('data', () => resolve({ finished: new Promise(done => child.once('exit', done)) })));
}
const lockFolder = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-lock-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = `${dir}/notices.json`;
  fs.writeFileSync(file, '{"notices":[]}');
  configure({ godspeedOnServer: dir, noticesFile: file, notifyCommand: '' });
  return file;
};

await check('the notice queue is written under Godspeed\'s own lock: a writer that holds it is waited for, and nothing is lost', {}, async () => {
  const file = lockFolder();
  const { finished } = await otherWriter(file, 1500, { id: 'theirs', text: 'theirs' });
  assert.equal(queueNotice(file, { id: 'mine', text: 'mine', about: 'x' }), true);
  await finished;
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).notices.map(n => n.id), ['theirs', 'mine']);
  assert.ok(!fs.existsSync(`${file}.lock`), 'the lock is given back');
  // a lock nobody gives back is taken over once it is older than 30 seconds
  fs.mkdirSync(`${file}.lock`);
  const old = new Date(Date.now() - 31000);
  fs.utimesSync(`${file}.lock`, old, old);
  assert.equal(queueNotice(file, { id: 'after', text: 'after', about: 'x' }), true);
  assert.ok(!fs.existsSync(`${file}.lock`));
  // the wait is bounded, and the failure is in plain words, with the queue as it was
  fs.mkdirSync(`${file}.lock`);
  assert.throws(() => G.withQueueLock(file, () => assert.fail('not run'), { waitMs: 300 }), /notices\.json is locked by another program, so no message was queued/);
  fs.rmdirSync(`${file}.lock`);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).notices.map(n => n.id), ['theirs', 'mine', 'after']);
  assert.deepEqual([process.geteuid(), process.getegid()], [process.getuid(), process.getgid()]);
});

await check('the small program the server runs to tell the owner takes the same lock, waits for it for about 10 seconds, and says so', {}, async () => {
  const file = lockFolder();
  const script = G.tellScript({ summary: 'one', status: 'x', act: 'two' }, { notify: '', file });
  const tell = () => spawnSync('bash', ['-s'], { input: script, encoding: 'utf8', env: { ...process.env, STAGING_NOTICES_FILE: '' } });
  const { finished } = await otherWriter(file, 1500, { id: 'theirs', text: 'theirs' });
  const r = tell();
  await finished;
  assert.match(r.stdout, /notify_exit=0/, r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).notices.map(n => n.id).slice(0, 1), ['theirs']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).notices.map(n => n.text).slice(1), ['one two']);
  assert.ok(!fs.existsSync(`${file}.lock`));
  const old = new Date(Date.now() - 31000);
  fs.mkdirSync(`${file}.lock`);
  fs.utimesSync(`${file}.lock`, old, old);
  assert.match(spawnSync('bash', ['-s'], { input: G.tellScript({ summary: 'three', status: 'x', act: 'four' }, { notify: '', file }), encoding: 'utf8' }).stdout, /notify_exit=0/, 'an old lock is taken over');
  assert.ok(!fs.existsSync(`${file}.lock`));
  // held for good: it gives up after about 10 seconds, with the queue as it was
  fs.mkdirSync(`${file}.lock`);
  const start = Date.now();
  const stuck = spawnSync('bash', ['-s'], { input: G.tellScript({ summary: 'five', status: 'x', act: 'six' }, { notify: '', file }), encoding: 'utf8' });
  const waited = Date.now() - start;
  assert.match(stuck.stdout, /notify_exit=1/);
  assert.match(stuck.stderr, /notices\.json is locked by another program, so no message was queued/);
  assert.ok(waited >= 9000 && waited < 20000, `waited ${waited} ms`);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).notices.map(n => n.text), ['theirs', 'one two', 'three four']);
  fs.rmdirSync(`${file}.lock`);
});

await check('as the account, the lock is taken and given back as the account, and a queue that is a link to a file of root\'s is neither read nor changed', { needs: 'other' }, async () => {
  const w = await world({ runs: false });
  const file = `${w.links}/godspeed/.godspeed/notices.json`;
  assert.equal(queueNotice(file, { id: 'a', text: 'one', about: 'x' }), true);
  assert.equal(w.strangers(), '', 'the lock folder was the account\'s while it stood, and it is gone');
  assert.ok(!fs.existsSync(`${w.folder}/.godspeed/notices.json.lock`));
  const roots = `${w.top}/roots.json`;
  fs.writeFileSync(roots, '{"notices":[]}', { mode: 0o600 });
  fs.rmSync(`${w.folder}/.godspeed/notices.json`);
  fs.symlinkSync(roots, `${w.folder}/.godspeed/notices.json`);
  command('chown', ['-h', `${owner.uid}:${owner.gid}`, `${w.folder}/.godspeed/notices.json`]);
  const groups = [...process.getgroups()].sort();
  assert.throws(() => queueNotice(file, { id: 'b', text: 'two', about: 'x' }), /EACCES/);
  assert.equal(fs.readFileSync(roots, 'utf8'), '{"notices":[]}');
  assert.ok(!fs.existsSync(`${w.folder}/.godspeed/notices.json.lock`), 'the lock is given back also when the write fails');
  assert.deepEqual([process.geteuid(), process.getegid(), [...process.getgroups()].sort(), process.cwd()], [0, 0, groups, process.cwd()]);
});

testCase('all of it again as root, for a throwaway account, on GitHub\'s machines');
if (linux && !root && process.env.GITHUB_ACTIONS === 'true') {
  const r = spawnSync('sudo', ['-n', 'env', 'FORGE_TEST_AS_ROOT=1', `PATH=${process.env.PATH}`, process.execPath, fileURLToPath(import.meta.url)], { encoding: 'utf8', timeout: 300000 });
  console.log(`${r.stdout}${r.stderr}`.trim().split('\n').map(l => `  as root: ${l}`).join('\n'));
  assert.equal(r.status, 0, 'the run as root');
} else console.log('  not run here: GitHub\'s machines do it');
