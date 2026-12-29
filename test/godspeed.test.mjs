// The bridge to Godspeed (lib/godspeed.mjs): finding Godspeed natively and in Docker, the version check, writing into
// the workspace whole and as its owner, skills, and messages to the owner once per id. Docker, the health answer,
// Telegram and the commands are stand-ins; nothing reaches the network. The cases that show root working AS the account
// (never through a link the account made) need real root and a throwaway account: see test/owner-account.mjs.
// test cases: 32
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { testCase } from './cases.mjs';
import * as own from './owner-account.mjs';
import {
  compareVersions, versionFromCommand, findGodspeed, godspeedProblem, createBridge, openGodspeed, hostPathOf,
  GodspeedStop, STOP, MINIMUM_GODSPEED,
} from '../lib/godspeed.mjs';

const root = await mkdtemp(path.join(tmpdir(), 'forge-godspeed-'));
let n = 0;
const fresh = () => { const d = path.join(root, `t${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const noFetch = async () => { throw new Error('no health answer here'); };
const health = version => async () => ({ json: async () => ({ ok: true, format: 1, version }) });
const none = async () => ({ status: 127, stdout: '', stderr: 'not found' });

// A Godspeed Docker install folder in <opt>/gm, as the product's server installer writes it.
function dockerFolder(opt) {
  const dir = path.join(opt, 'gm');
  fs.mkdirSync(path.join(dir, '.godspeed'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'compose.yaml'), 'services: {}\n');
  fs.writeFileSync(path.join(dir, '.godspeed', 'model-host.json'), JSON.stringify({ format: 1, kind: 'godspeed-docker', service: 'godspeed', workspace: '/opt/data/full-candidate/workspace' }));
  return dir;
}
// A stand-in docker: the compose service is running (or not), the probe inside answers, inspect names the mounts.
function dockerRun({ running = true, version = '2.0.0-beta.29', volume, envText = '' }, calls = []) {
  return async (command, args = []) => {
    calls.push([command, ...args].join(' '));
    if (command !== 'docker') return { status: 127, stdout: '', stderr: '' };
    if (args[0] === 'ps') return { status: 0, stdout: '', stderr: '' };
    if (args.includes('exec')) {
      if (args.includes('--input-type=module')) return { status: 0, stdout: `${JSON.stringify({ version, uid: 10000, gid: 10000 })}\n`, stderr: '' };
      return { status: 0, stdout: envText, stderr: '' };
    }
    if (args.includes('ps')) return { status: 0, stdout: running ? '0123456789abcdef\n' : '', stderr: '' };
    if (args[0] === 'inspect') return { status: 0, stdout: JSON.stringify([{ Mounts: [
      { Type: 'volume', Source: path.join(volume, 'anonymous'), Destination: '/opt/data' },
      { Type: 'volume', Source: path.join(volume, '_data'), Destination: '/opt/data/full-candidate' },
    ] }]), stderr: '' };
    return { status: 1, stdout: '', stderr: '' };
  };
}

testCase('versions are compared the way Godspeed numbers them, and a command answer counts only when it is a version');
assert.ok(compareVersions('2.0.0-beta.23', '2.0.0-beta.24') < 0);
assert.ok(compareVersions('2.0.0-beta.29', '2.0.0-beta.24') > 0);
assert.ok(compareVersions('2.0.0', '2.0.0-beta.99') > 0);
assert.ok(compareVersions('2.0.0-rc.1', '2.0.0-beta.99') > 0);
assert.equal(compareVersions('2.0.0-beta.24', '2.0.0-beta.24'), 0);
assert.equal(compareVersions('', '2.0.0'), null);
assert.equal(versionFromCommand('godspeed 2.0.0-beta.29\n'), '2.0.0-beta.29');
assert.equal(versionFromCommand('2.1.0'), '2.1.0');
assert.equal(versionFromCommand('Usage: godspeed <deploy|serve> [options]'), null);
assert.equal(versionFromCommand(''), null);

testCase('the installer and the bridge require the same Godspeed');
const installer = fs.readFileSync(fileURLToPath(new URL('../install.sh', import.meta.url)), 'utf8');
assert.equal(/MINIMUM_GODSPEED="([^"]+)"/.exec(installer)[1], MINIMUM_GODSPEED);

testCase('the host side of the container mount that holds the workspace is the longest one');
assert.equal(hostPathOf([{ Source: '/v/anon', Destination: '/opt/data' }, { Source: '/v/data', Destination: '/opt/data/full-candidate' }], '/opt/data/full-candidate/workspace'), path.join('/v/data', 'workspace'));
assert.equal(hostPathOf([{ Source: '/v/x', Destination: '/opt/database' }], '/opt/data/workspace'), null);

testCase('Godspeed in Docker is found with its version, its workspace on this server and the hermes user as owner');
{
  const opt = fresh(), volume = fresh(), calls = [];
  const dir = dockerFolder(opt);
  const found = await findGodspeed({ run: dockerRun({ volume }, calls), env: {}, fetch: noFetch, home: fresh(), roots: { opt, home: fresh() } });
  assert.equal(found.kind, 'docker');
  assert.equal(found.version, '2.0.0-beta.29');
  assert.equal(found.workspace, path.join(volume, '_data', 'workspace'));
  assert.deepEqual(found.owner, { uid: 10000, gid: 10000 });
  assert.equal(found.docker.root, dir);
  assert.equal(found.docker.container, '0123456789abcdef');
  assert.equal(found.docker.workspace, '/opt/data/full-candidate/workspace');
  assert.ok(calls.some(c => c.includes('exec -T --user hermes godspeed node --input-type=module -e') && c.includes('127.0.0.1:47831/health')), calls.join('\n'));
  assert.equal(godspeedProblem(found), null);
}

testCase('Godspeed in Docker that is not running stops the install in one plain sentence');
{
  const opt = fresh();
  dockerFolder(opt);
  const found = await findGodspeed({ run: dockerRun({ running: false, volume: fresh() }), env: {}, fetch: noFetch, home: fresh(), roots: { opt, home: fresh() } });
  assert.equal(godspeedProblem(found), 'Godspeed is installed on this server but is not running, so the Forge could not check its version and installed nothing. Start Godspeed again (running its own install line does that), then run this line again.');
}

testCase('a native Godspeed is found through the device file, and its version comes from its health answer first');
{
  const home = fresh(), workspace = path.join(fresh(), 'my-godspeed'), calls = [];
  fs.mkdirSync(path.join(workspace, '.godspeed'), { recursive: true });
  fs.mkdirSync(path.join(home, '.godspeed'), { recursive: true });
  fs.writeFileSync(path.join(home, '.godspeed', 'device.env'), `GODSPEED_DIR="${workspace}"\n`);
  const run = async (command, args) => { calls.push(command); return command === 'docker' ? none() : { status: 0, stdout: 'godspeed 2.0.0-beta.25\n', stderr: '' }; };
  const found = await findGodspeed({ run, env: {}, fetch: health('2.0.0-beta.29'), home, roots: { opt: fresh(), home: fresh() } });
  assert.equal(found.kind, 'native');
  assert.equal(found.workspace, workspace);
  assert.equal(found.version, '2.0.0-beta.29');
  assert.ok(!calls.includes('godspeed'), 'the command is not asked when the health answer came');
  assert.ok(Number.isInteger(found.owner.uid) && Number.isInteger(found.owner.gid));
}

testCase('another program named godspeed does not count as Godspeed: the health answer wins, and its own words are no version');
{
  const workspace = fresh();
  fs.mkdirSync(path.join(workspace, '.godspeed'));
  const shadow = async command => (command === 'docker' ? none() : { status: 0, stdout: 'godspeed: deploy static sites fast\nUsage: godspeed <command>\n', stderr: '' });
  const withHealth = await findGodspeed({ run: shadow, env: { GODSPEED_DIR: workspace }, uid: 1000, fetch: health('2.0.0-beta.29'), home: fresh(), roots: { opt: fresh(), home: fresh() } });
  assert.equal(withHealth.version, '2.0.0-beta.29');
  const without = await findGodspeed({ run: shadow, env: { GODSPEED_DIR: workspace }, uid: 1000, fetch: noFetch, home: fresh(), roots: { opt: fresh(), home: fresh() } });
  assert.equal(without.version, null);
  assert.equal(godspeedProblem(without), 'Godspeed was found on this server, but it did not say which version it is, so nothing was installed. Make sure Godspeed is running, then run this line again.');
  const product = async command => (command === 'docker' ? none() : { status: 0, stdout: 'godspeed 2.0.0-beta.26\n', stderr: '' });
  assert.equal((await findGodspeed({ run: product, env: { GODSPEED_DIR: workspace }, uid: 1000, fetch: noFetch, home: fresh(), roots: { opt: fresh(), home: fresh() } })).version, '2.0.0-beta.26');
}

testCase('a Godspeed that belongs to another account is asked through that account\'s own command');
{
  const home = fresh(), account = path.join(fresh(), 'ai'), workspace = path.join(account, 'godspeed'), asked = [];
  fs.mkdirSync(path.join(workspace, '.godspeed'), { recursive: true });
  const own = path.join(account, '.local', 'bin', 'godspeed');
  const run = async command => { asked.push(command); return command === own ? { status: 0, stdout: 'godspeed 2.0.0-beta.27\n', stderr: '' } : none(); };
  const found = await findGodspeed({ run, env: { GODSPEED_DIR: workspace }, uid: 1000, fetch: noFetch, home, roots: { opt: fresh(), home: fresh() } });
  assert.equal(found.version, '2.0.0-beta.27');
  assert.deepEqual(asked.filter(c => c !== 'docker'), ['godspeed', path.join(home, '.local', 'bin', 'godspeed'), own]);
}

testCase('root runs a command another account could have put there as that account, whatever it does with its Godspeed folder');
{
  const home = fresh(), account = path.join(fresh(), 'ai'), workspace = path.join(account, 'godspeed');
  const own = path.join(account, '.local', 'bin', 'godspeed');
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.writeFileSync(own, '');
  // The account's home and what is in it are the account's; the folder itself may be root's, or gone when it is asked for.
  const uids = { [workspace]: 1234 };
  const inAccount = p => p === account || p.startsWith(account + path.sep);
  const theirs = { ...fs, lstatSync: p => { const s = fs.lstatSync(p), uid = uids[p] ?? (inAccount(p) ? 1234 : 0); return Object.assign(s, { uid, gid: uid ? 1235 : 0 }); } };
  const ask = async (extra = {}) => {
    const asked = [];
    const run = async (command, args) => { asked.push([command, ...args]); return args.includes(own) || command === own ? { status: 0, stdout: 'godspeed 2.0.0-beta.27\n', stderr: '' } : none(); };
    const found = await findGodspeed({ run, fs: theirs, uid: 0, env: { GODSPEED_WORKSPACE: workspace, ...extra }, fetch: noFetch, home, roots: { opt: fresh(), home: fresh() } });
    return { version: found.version, asked: asked.filter(([command]) => command !== 'docker') };
  };
  const asAccount = ({ version, asked }) => {
    assert.equal(version, '2.0.0-beta.27');
    assert.deepEqual(asked.map(a => a.slice(0, 10)), [['setsid', '-w', 'setpriv', '--reuid', '1234', '--regid', '1235', '--clear-groups', 'env', '-i']], 'only as the account');
    assert.deepEqual(asked[0].slice(-2), [own, '--version']);
  };
  asAccount(await ask()); // the folder is not there
  fs.mkdirSync(path.join(workspace, '.godspeed'), { recursive: true });
  asAccount(await ask());
  uids[workspace] = 0; // the folder is root's, in the account's home
  asAccount(await ask());
  asAccount(await ask({ PATH: path.dirname(own) })); // found on root's PATH
  uids[own] = uids[path.dirname(own)] = uids[path.dirname(path.dirname(own))] = uids[account] = 0; // every step is root's
  const roots = await ask();
  assert.deepEqual([roots.version, roots.asked], ['2.0.0-beta.27', [[own, '--version']]]);
}

testCase('a Godspeed older than the Forge needs is named with its version, and none at all is said plainly');
{
  const workspace = fresh();
  fs.mkdirSync(path.join(workspace, '.godspeed'));
  const old = await findGodspeed({ run: none, env: { GODSPEED_DIR: workspace }, fetch: health('2.0.0-beta.23'), home: fresh(), roots: { opt: fresh(), home: fresh() } });
  assert.equal(godspeedProblem(old), 'Godspeed 2.0.0-beta.23 is installed; the Forge requires Godspeed 2.0.0-beta.24 or newer. Update Godspeed, then run this line again.');
  const nothing = await findGodspeed({ run: none, env: {}, fetch: noFetch, home: fresh(), roots: { opt: fresh(), home: fresh() } });
  assert.equal(nothing, null);
  assert.equal(godspeedProblem(nothing), 'The Forge needs Godspeed Mission Control on this server, and none was found. Install Godspeed first, then run this line again.');
  assert.equal(STOP.none, godspeedProblem(null));
  await assert.rejects(openGodspeed({ run: none, env: {}, fetch: noFetch, home: fresh(), roots: { opt: fresh(), home: fresh() } }), e => e instanceof GodspeedStop && e.message === STOP.none);
}

testCase('a Godspeed that answers but whose folder cannot be found asks for the folder');
{
  const found = await findGodspeed({ run: none, env: {}, fetch: health('2.0.0-beta.29'), home: fresh(), roots: { opt: fresh(), home: fresh() } });
  assert.equal(godspeedProblem(found), 'Godspeed runs on this server, but the Forge could not find its folder, so nothing was installed. Run this line again with GODSPEED_WORKSPACE set to that folder.');
}

testCase('GODSPEED_WORKSPACE and GODSPEED_VERSION name the Godspeed outright');
{
  const workspace = fresh();
  const found = await findGodspeed({ run: async () => { throw new Error('nothing is run'); }, env: { GODSPEED_WORKSPACE: workspace, GODSPEED_VERSION: '2.0.0-beta.24' }, fetch: noFetch });
  assert.deepEqual([found.kind, found.version, found.workspace], ['native', '2.0.0-beta.24', path.resolve(workspace)]);
}

// A bridge over a workspace, not run as root (so nothing is switched; the account switch is tested as real root below).
function rootBridge(workspace, extra = {}) {
  const gs = createBridge({ kind: extra.kind || 'native', version: '2.0.0-beta.29', workspace, owner: { uid: 10000, gid: 10000 }, ...(extra.docker ? { docker: extra.docker } : {}) },
    { fs: { ...fs, ...(extra.fs || {}) }, uid: 1000, stateDir: extra.stateDir || fresh(), env: extra.env || {}, fetch: extra.fetch, run: extra.run, home: extra.home || fresh(), now: () => Date.parse('2026-11-22T12:00:00Z') });
  return { gs };
}

testCase('a file written into the workspace is written whole, with its folders');
{
  const workspace = fresh();
  const { gs } = rootBridge(workspace);
  const file = gs.writeWorkspaceFile('.godspeed/forge/outbox/a.json', '{"ok":true}\n');
  assert.equal(file, path.join(workspace, '.godspeed', 'forge', 'outbox', 'a.json'));
  assert.equal(fs.readFileSync(file, 'utf8'), '{"ok":true}\n');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['a.json']);
  assert.equal(gs.readWorkspaceFile('.godspeed/forge/outbox/a.json'), '{"ok":true}\n');
  assert.equal(gs.readWorkspaceFile('.godspeed/forge/outbox/missing.json'), null);
}

testCase('a write that fails leaves the old file as it was and no temporary behind');
{
  const workspace = fresh();
  const { gs } = rootBridge(workspace, { fs: { renameSync: () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); } } });
  fs.mkdirSync(path.join(workspace, 'x'));
  fs.writeFileSync(path.join(workspace, 'x', 'f.json'), 'old\n');
  assert.throws(() => gs.writeWorkspaceFile('x/f.json', 'new\n'), /disk full/);
  assert.equal(fs.readFileSync(path.join(workspace, 'x', 'f.json'), 'utf8'), 'old\n');
  assert.deepEqual(fs.readdirSync(path.join(workspace, 'x')), ['f.json']);
}

testCase('nothing outside the workspace can be named, and nothing is switched or handed away when not running as root');
{
  const workspace = fresh();
  const { gs } = rootBridge(workspace);
  for (const bad of ['../outside', '/etc/passwd', 'a/../../b', '', 'C:/x']) assert.throws(() => gs.writeWorkspaceFile(bad, 'x'), /not a path inside/);
  const chowns = [];
  const plain = createBridge({ kind: 'native', version: '2.0.0-beta.29', workspace, owner: { uid: 10000, gid: 10000 } }, { fs: { ...fs, chownSync: (...a) => chowns.push(a) }, uid: 1000, stateDir: fresh() });
  plain.writeWorkspaceFile('y/z.txt', 'z');
  assert.deepEqual(chowns, [], 'the Forge never chowns: it works as the owner instead');
}

testCase('a skill folder is installed into the workspace skills, without hidden files');
{
  const workspace = fresh(), source = fresh();
  fs.writeFileSync(path.join(source, 'SKILL.md'), '---\nname: forge\n---\n');
  fs.mkdirSync(path.join(source, 'parts'));
  fs.writeFileSync(path.join(source, 'parts', 'more.md'), 'more');
  fs.writeFileSync(path.join(source, '.hidden'), 'no');
  const { gs } = rootBridge(workspace);
  gs.installSkill('forge', source);
  assert.equal(fs.readFileSync(path.join(workspace, 'skills', 'forge', 'SKILL.md'), 'utf8'), '---\nname: forge\n---\n');
  assert.equal(fs.readFileSync(path.join(workspace, 'skills', 'forge', 'parts', 'more.md'), 'utf8'), 'more');
  assert.ok(!fs.existsSync(path.join(workspace, 'skills', 'forge', '.hidden')));
  assert.throws(() => gs.installSkill('../evil', source), /not a skill name/);
}

// The owner's assistant, natively: its .env named by the workspace's assistant.json.
function nativeAssistant(workspace, envText) {
  const home = path.join(workspace, '.godspeed', 'hermes');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(workspace, '.godspeed', 'assistant.json'), JSON.stringify({ verified: true, home }));
  fs.writeFileSync(path.join(home, '.env'), envText);
}
// A stand-in Telegram: each answer is a reply object, an Error the request fails with, { raw } for an answer that is not
// JSON, or { cutOff } for an answer whose body breaks off while it is read.
const telegram = (answers, calls) => async (url, options) => {
  calls.push({ url, body: JSON.parse(options.body) });
  const next = answers.shift();
  if (next instanceof Error) throw next;
  if (next && next.cutOff) return { status: 200, text: async () => { throw next.cutOff; } };
  if (next && 'raw' in next) return { status: 502, text: async () => next.raw };
  return { status: 200, text: async () => JSON.stringify(next) };
};
const failure = (code, message = 'fetch failed') => Object.assign(new TypeError(message), { cause: Object.assign(new Error(code), { code }) });
const record = (stateDir, id) => JSON.parse(fs.readFileSync(path.join(stateDir, 'godspeed', 'sent.json'), 'utf8'))[id];

testCase('a message to the owner goes through their assistant\'s Telegram bot once per id');
{
  const workspace = fresh(), stateDir = fresh(), calls = [];
  nativeAssistant(workspace, 'TELEGRAM_BOT_TOKEN=123:abc\nTELEGRAM_ALLOWED_USERS=4242\n');
  const { gs } = rootBridge(workspace, { stateDir, fetch: telegram([{ ok: true, result: {} }], calls) });
  assert.deepEqual(await gs.sendToOwner('Version 1.5.0 is ready to try.', { id: 'staged-1.5.0' }), { sent: true, how: 'telegram' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.telegram.org/bot123:abc/sendMessage');
  assert.deepEqual([calls[0].body.chat_id, calls[0].body.text], ['4242', 'Version 1.5.0 is ready to try.']);
  assert.deepEqual(await gs.sendToOwner('Version 1.5.0 is ready to try.', { id: 'staged-1.5.0' }), { sent: false, how: 'telegram', already: true });
  assert.equal(calls.length, 1, 'the same id is never sent twice');
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'godspeed', 'sent.json'), 'utf8'))['staged-1.5.0'].how, 'telegram');
  assert.ok(!fs.existsSync(gs.noticesFile()));
}

testCase('in Docker the bot\'s token and chat are read inside the container');
{
  const workspace = fresh(), calls = [], runs = [];
  const docker = { root: '/srv/gm', compose: '/srv/gm/compose.yaml', service: 'godspeed', workspace: '/opt/data/full-candidate/workspace', container: 'abc' };
  const run = async (command, args) => { runs.push([command, ...args].join(' ')); return { status: 0, stdout: 'TELEGRAM_BOT_TOKEN=9:z\nTELEGRAM_HOME_CHANNEL=-100\n', stderr: '' }; };
  const { gs } = rootBridge(workspace, { kind: 'docker', docker, run, fetch: telegram([{ ok: true }], calls) });
  assert.deepEqual(await gs.sendToOwner('Hello.', { id: 'd1' }), { sent: true, how: 'telegram' });
  assert.ok(runs[0].startsWith('docker compose -f /srv/gm/compose.yaml --project-directory /srv/gm exec -T --user hermes godspeed node -e '));
  assert.ok(runs[0].endsWith(' /opt/data/full-candidate/workspace'));
  assert.equal(calls[0].body.chat_id, '-100');
}

testCase('when Telegram refuses, the message becomes a Godspeed notice in Godspeed\'s own format, once');
{
  const workspace = fresh(), calls = [];
  nativeAssistant(workspace, 'TELEGRAM_BOT_TOKEN=1:a\nTELEGRAM_CHAT_ID=7\n');
  const { gs } = rootBridge(workspace, { fetch: telegram([{ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }], calls) });
  assert.deepEqual(await gs.sendToOwner('A question waits for you.', { id: 'q-F7' }), { sent: true, how: 'notice' });
  const notices = JSON.parse(fs.readFileSync(path.join(workspace, '.godspeed', 'notices.json'), 'utf8')).notices;
  assert.deepEqual(notices, [{ id: 'forge-q-F7', text: 'A question waits for you.', at: '2026-11-22T12:00:00.000Z', about: 'A message from the Forge', facts: ['A question waits for you.'], written: true }]);
  assert.deepEqual(await gs.sendToOwner('A question waits for you.', { id: 'q-F7' }), { sent: false, how: 'notice', already: true });
  assert.equal(JSON.parse(fs.readFileSync(gs.noticesFile(), 'utf8')).notices.length, 1);
  assert.ok(!fs.existsSync(`${gs.noticesFile()}.lock`), 'the lock folder is gone again');
}

testCase('with no bot the notice is added to the queue Godspeed already has, which keeps its newest 50');
{
  const workspace = fresh();
  fs.mkdirSync(path.join(workspace, '.godspeed'));
  const old = Array.from({ length: 50 }, (_, i) => ({ id: `old-${i}`, text: `t${i}`, at: '2026-11-01T00:00:00Z', facts: [`t${i}`] }));
  fs.writeFileSync(path.join(workspace, '.godspeed', 'notices.json'), JSON.stringify({ notices: old }));
  const { gs } = rootBridge(workspace, { fetch: async () => { throw new Error('Telegram is not asked without a bot'); } });
  assert.deepEqual(await gs.sendToOwner('Started.', { id: 'plan-1' }), { sent: true, how: 'notice' });
  const notices = JSON.parse(fs.readFileSync(gs.noticesFile(), 'utf8')).notices;
  assert.equal(notices.length, 50);
  assert.equal(notices[0].id, 'old-1');
  assert.equal(notices.at(-1).id, 'forge-plan-1');
}

testCase('a notice queue that cannot be read is left alone, and the notice is queued once on a later call, without asking Telegram');
{
  const workspace = fresh(), stateDir = fresh();
  fs.mkdirSync(path.join(workspace, '.godspeed'));
  fs.writeFileSync(path.join(workspace, '.godspeed', 'notices.json'), '{"notices": 3}');
  const { gs } = rootBridge(workspace, { stateDir, fetch: noFetch });
  await assert.rejects(gs.sendToOwner('Started.', { id: 'plan-2' }), /cannot be read/);
  assert.equal(fs.readFileSync(gs.noticesFile(), 'utf8'), '{"notices": 3}');
  assert.deepEqual([record(stateDir, 'plan-2').how, record(stateDir, 'plan-2').state], ['notice', 'queueing']);
  fs.writeFileSync(gs.noticesFile(), '{"notices": []}');
  nativeAssistant(workspace, 'TELEGRAM_BOT_TOKEN=1:a\nTELEGRAM_CHAT_ID=7\n');
  const later = rootBridge(workspace, { stateDir, fetch: async () => { throw new Error('Telegram is not asked for a message that is a notice already'); } });
  assert.deepEqual(await later.gs.sendToOwner('Started.', { id: 'plan-2' }), { sent: true, how: 'notice' });
  assert.deepEqual(JSON.parse(fs.readFileSync(gs.noticesFile(), 'utf8')).notices.map(n => n.id), ['forge-plan-2']);
  assert.equal(record(stateDir, 'plan-2').state, 'sent');
  assert.deepEqual(await later.gs.sendToOwner('Started.', { id: 'plan-2' }), { sent: false, how: 'notice', already: true });
}

testCase('every outcome after the request may have left counts as sent: a cut-off answer, a reset, an answer that is not JSON, a server error');
for (const [what, answer] of [
  ['cut off', { cutOff: new TypeError('terminated') }],
  ['reset after sending', failure('ECONNRESET')],
  ['socket closed', failure('UND_ERR_SOCKET', 'other side closed')],
  ['not JSON', { raw: '<html><body>502 Bad Gateway</body></html>' }],
  ['a server error', { ok: false, error_code: 502, description: 'Bad Gateway' }],
]) {
  const workspace = fresh(), stateDir = fresh(), calls = [];
  nativeAssistant(workspace, 'TELEGRAM_BOT_TOKEN=1:a\nTELEGRAM_CHAT_ID=7\n');
  const { gs } = rootBridge(workspace, { stateDir, fetch: telegram([answer, { ok: true }], calls) });
  assert.deepEqual(await gs.sendToOwner('Hello.', { id: 'u1' }), { sent: true, how: 'telegram' }, what);
  assert.ok(!fs.existsSync(gs.noticesFile()), `${what}: no notice on top of what may have reached the owner`);
  assert.deepEqual([record(stateDir, 'u1').how, record(stateDir, 'u1').state], ['telegram', 'unsure'], what);
  assert.deepEqual(await gs.sendToOwner('Hello.', { id: 'u1' }), { sent: false, how: 'telegram', already: true }, what);
  assert.equal(calls.length, 1, `${what}: never asked again`);
}

testCase('only a request that never left becomes a notice: the name not found, the connection refused');
for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT']) {
  const workspace = fresh(), stateDir = fresh(), calls = [];
  nativeAssistant(workspace, 'TELEGRAM_BOT_TOKEN=1:a\nTELEGRAM_CHAT_ID=7\n');
  const { gs } = rootBridge(workspace, { stateDir, fetch: telegram([failure(code)], calls) });
  assert.deepEqual(await gs.sendToOwner('Hello.', { id: 'n1' }), { sent: true, how: 'notice' }, code);
  assert.deepEqual(JSON.parse(fs.readFileSync(gs.noticesFile(), 'utf8')).notices.map(n => n.id), ['forge-n1'], code);
}

testCase('the id is recorded as being sent before the request leaves, so a stop between sending and recording never sends it again');
{
  const workspace = fresh(), stateDir = fresh(), calls = [];
  nativeAssistant(workspace, 'TELEGRAM_BOT_TOKEN=1:a\nTELEGRAM_CHAT_ID=7\n');
  const seenBefore = [];
  const delivering = async url => {
    seenBefore.push(record(stateDir, 'c1'));
    calls.push(url);
    return { status: 200, text: async () => JSON.stringify({ ok: true }) };
  };
  let saves = 0;
  const stopping = { renameSync: (from, to) => { if (to.endsWith('sent.json') && ++saves === 2) throw new Error('the server stopped'); return fs.renameSync(from, to); } };
  const { gs } = rootBridge(workspace, { stateDir, fetch: delivering, fs: stopping });
  await assert.rejects(gs.sendToOwner('Version 2.0.0 is public.', { id: 'c1' }), /the server stopped/);
  assert.deepEqual([seenBefore[0].how, seenBefore[0].state], ['telegram', 'sending'], 'written before the request left');
  const again = rootBridge(workspace, { stateDir, fetch: delivering });
  assert.deepEqual(await again.gs.sendToOwner('Version 2.0.0 is public.', { id: 'c1' }), { sent: false, how: 'telegram', already: true });
  assert.equal(calls.length, 1, 'Telegram was asked once');
  assert.ok(!fs.existsSync(gs.noticesFile()), 'and no notice repeats it');
}

testCase('no answer from Telegram in time counts as sent, so the owner never gets it twice');
{
  const workspace = fresh(), calls = [];
  nativeAssistant(workspace, 'TELEGRAM_BOT_TOKEN=1:a\nTELEGRAM_CHAT_ID=7\n');
  const { gs } = rootBridge(workspace, { fetch: telegram([Object.assign(new Error('timed out'), { name: 'TimeoutError' })], calls) });
  assert.deepEqual(await gs.sendToOwner('Hello.', { id: 't1' }), { sent: true, how: 'telegram' });
  assert.ok(!fs.existsSync(gs.noticesFile()));
}

testCase('a stand-in Telegram address is honoured only in test mode, and a message needs an id and words');
{
  const workspace = fresh(), calls = [];
  nativeAssistant(workspace, 'TELEGRAM_BOT_TOKEN=1:a\nTELEGRAM_CHAT_ID=7\n');
  const { gs } = rootBridge(workspace, { env: { FORGE_TELEGRAM_API: 'http://127.0.0.1:9' }, fetch: telegram([{ ok: true }], calls) });
  assert.deepEqual(await gs.sendToOwner('Hello.', { id: 'x1' }), { sent: true, how: 'notice' });
  assert.equal(calls.length, 0);
  const test = rootBridge(workspace, { env: { FORGE_TELEGRAM_API: 'http://127.0.0.1:9/', FORGE_TEST: '1' }, fetch: telegram([{ ok: true }], calls) });
  assert.deepEqual(await test.gs.sendToOwner('Hello.', { id: 'x2' }), { sent: true, how: 'telegram' });
  assert.equal(calls[0].url, 'http://127.0.0.1:9/bot1:a/sendMessage');
  await assert.rejects(gs.sendToOwner('Hello.', {}), /needs an id/);
  // The ids the release and question steps make carry the project's owner/repository.
  assert.deepEqual(await test.gs.sendToOwner('acme 0.1.0 is ready to try.', { id: 'forge-release-staged-acme/app-0.1.0' }), { sent: true, how: 'telegram' });
  assert.deepEqual(await test.gs.sendToOwner('acme 0.1.0 is ready to try.', { id: 'forge-release-staged-acme/app-0.1.0' }), { sent: false, how: 'telegram', already: true });
  await assert.rejects(gs.sendToOwner('  ', { id: 'x3' }), /needs its words/);
}

// --- root works inside the workspace as the account that owns it ------------------------------------------------------

const cleanups = [];
const realBridge = (w, extra = {}) => createBridge({ kind: 'native', version: '2.0.0-beta.29', workspace: w.workspace, owner: w.owner },
  { stateDir: fresh(), env: {}, fetch: extra.fetch || noFetch, home: fresh(), now: () => Date.parse('2026-11-22T12:00:00Z'), ...extra });
const ownerOf = file => fs.lstatSync(file).uid;

testCase('as root, every file, folder and notice the Forge makes in the workspace is the owner account\'s, and root is itself again afterwards');
await own.ownerCase('own files', async () => {
  const w = own.world(cleanups), gs = realBridge(w);
  process.setgroups([0, 4242]);
  const before = own.state();
  try {
    gs.writeWorkspaceFile('.godspeed/forge/outbox/a.json', '{"ok":true}\n');
    gs.installSkill('forge', path.join(fileURLToPath(import.meta.url), '..', '..', 'skills', 'forge'));
    gs.makeWorkspaceFolder('.godspeed/forge/inbox/done');
    gs.moveWorkspaceFile('.godspeed/forge/outbox/a.json', '.godspeed/forge/inbox/done/b.json');
    assert.equal(gs.readWorkspaceFile('.godspeed/forge/inbox/done/b.json'), '{"ok":true}\n');
    assert.deepEqual(gs.listWorkspaceFolder('.godspeed/forge/inbox'), ['done']);
    assert.equal(await gs.queueNotice('n1', 'one'), true);
    assert.equal(await gs.queueNotice('n1', 'one'), false);
    assert.equal(own.command('find', [w.workspace, '!', '-uid', String(own.account.uid)]), '', 'nothing in the workspace is root\'s');
    assert.ok(fs.existsSync(path.join(w.workspace, 'skills', 'forge', 'SKILL.md')));
    assert.deepEqual(own.state(), before, 'root, with its groups and its folder, after every step');
    assert.ok(!fs.existsSync(`${gs.noticesFile()}.lock`));
    // A step that throws puts everything back too, and the owner never gets to see root's own files.
    assert.throws(() => gs.moveWorkspaceFile('nothing-here', 'x/y'), /ENOENT/);
    assert.deepEqual(own.state(), before, 'and after a step that throws');
  } finally { process.setgroups(before.groups); }
}, cleanups);

testCase('a link the account puts where root works leads nowhere: the folder of root\'s it points to stays as it is, and the failure is plain');
await own.ownerCase('own links', async () => {
  const w = own.world(cleanups), gs = realBridge(w);
  fs.writeFileSync(path.join(w.secret, 'keys'), 'root only\n');
  const before = own.state();
  const gone = () => assert.deepEqual(fs.readdirSync(w.secret), ['keys'], 'nothing was made in root\'s folder');
  // the outbox, a skill folder and a plain subfolder are links to a folder only root may enter
  fs.mkdirSync(path.join(w.workspace, '.godspeed', 'forge'), { recursive: true });
  fs.mkdirSync(path.join(w.workspace, 'skills'));
  for (const link of ['.godspeed/forge/outbox', 'skills/forge', '.godspeed/forge/inbox']) fs.symlinkSync(w.secret, path.join(w.workspace, ...link.split('/')));
  own.command('chown', ['-R', '-h', `${own.account.uid}:${own.account.gid}`, w.workspace]);
  assert.throws(() => gs.writeWorkspaceFile('.godspeed/forge/outbox/a.json', 'x'), /EACCES|EEXIST/);
  assert.throws(() => gs.makeWorkspaceFolder('.godspeed/forge/outbox/more'), /EACCES|EEXIST/);
  assert.throws(() => gs.installSkill('forge', path.join(fileURLToPath(import.meta.url), '..', '..', 'skills', 'forge')), /EACCES|EEXIST/);
  assert.throws(() => gs.readWorkspaceFile('.godspeed/forge/outbox/keys'), /EACCES/);
  assert.throws(() => gs.listWorkspaceFolder('.godspeed/forge/outbox'), /EACCES/);
  assert.throws(() => gs.removeWorkspaceFolder('.godspeed/forge/inbox/keys'), /EACCES/);
  fs.mkdirSync(path.join(w.workspace, 'real'));
  own.command('chown', [`${own.account.uid}:${own.account.gid}`, path.join(w.workspace, 'real')]);
  fs.writeFileSync(path.join(w.workspace, 'real', 'f'), 'f');
  own.command('chown', [`${own.account.uid}:${own.account.gid}`, path.join(w.workspace, 'real', 'f')]);
  assert.throws(() => gs.moveWorkspaceFile('real/f', '.godspeed/forge/outbox/f'), /EACCES|EEXIST/);
  assert.equal(gs.lstatWorkspaceFile('.godspeed/forge/outbox/keys'), null, 'a file behind the link cannot be looked at');
  assert.equal(fs.readFileSync(path.join(w.secret, 'keys'), 'utf8'), 'root only\n');
  gone();
  assert.deepEqual(own.state(), before);
  // the notice queue's own folder as a link, and the queue itself as a link to a file of root's
  fs.rmSync(path.join(w.workspace, '.godspeed', 'forge'), { recursive: true });
  fs.symlinkSync(path.join(w.secret, 'keys'), gs.noticesFile());
  own.command('chown', ['-h', `${own.account.uid}:${own.account.gid}`, gs.noticesFile()]);
  await assert.rejects(gs.queueNotice('n', 'words'), /EACCES/);
  assert.equal(fs.readFileSync(path.join(w.secret, 'keys'), 'utf8'), 'root only\n', 'root\'s file is neither read nor changed through the queue link');
  assert.ok(!fs.existsSync(`${gs.noticesFile()}.lock`), 'the lock is given back');
  assert.deepEqual(own.state(), before);
}, cleanups);

testCase('the bot\'s settings are read as the account: a home or a .env of root\'s named through a link is not read');
await own.ownerCase('own telegram', async () => {
  const w = own.world(cleanups);
  const mine = path.join(w.top, 'hermes');
  fs.mkdirSync(mine);
  fs.writeFileSync(path.join(mine, '.env'), 'TELEGRAM_BOT_TOKEN=1:own\nTELEGRAM_CHAT_ID=7\n');
  own.command('chown', ['-R', `${own.account.uid}:${own.account.gid}`, mine]);
  fs.writeFileSync(path.join(w.secret, '.env'), 'TELEGRAM_BOT_TOKEN=9:roots\nTELEGRAM_CHAT_ID=1\n');
  const assistant = home => fs.writeFileSync(path.join(w.workspace, '.godspeed', 'assistant.json'), JSON.stringify({ verified: true, home }));
  const before = own.state();
  assistant(mine);
  assert.deepEqual(await realBridge(w).telegram(), { token: '1:own', chat: '7' }, 'the account\'s own home is read');
  // its home is root's folder: refused, never read
  assistant(w.secret);
  assert.equal(await realBridge(w).telegram(), null);
  // its .env is a link to root's file
  fs.rmSync(path.join(mine, '.env'));
  fs.symlinkSync(path.join(w.secret, '.env'), path.join(mine, '.env'));
  assistant(mine);
  assert.equal(await realBridge(w).telegram(), null);
  assert.deepEqual(own.state(), before);
}, cleanups);

testCase('a workspace of root\'s is worked in as root, one whose way an account owns is refused in plain words, and a program that is not root just runs');
await own.ownerCase('own root', async () => {
  const top = fs.mkdtempSync(path.join(root, 'rootfolder-'));
  const mine = { kind: 'native', version: '2.0.0-beta.29', workspace: path.join(top, 'ws'), owner: { uid: 0, gid: 0 } };
  fs.mkdirSync(path.join(mine.workspace, '.godspeed'), { recursive: true });
  const gs = createBridge(mine, { stateDir: fresh(), env: {}, fetch: noFetch, home: fresh() });
  gs.writeWorkspaceFile('a/b.txt', 'b');
  assert.equal(ownerOf(path.join(mine.workspace, 'a', 'b.txt')), 0);
  assert.equal(await gs.queueNotice('n', 'one'), true);
  assert.equal(ownerOf(gs.noticesFile()), 0);
  // The folder is root's, but a step of the way is the account's: it could put another folder there.
  const w = own.world(cleanups);
  const inner = path.join(w.workspace, 'root-folder');
  fs.mkdirSync(path.join(inner, '.godspeed'), { recursive: true });
  const refused = createBridge({ ...mine, workspace: inner }, { stateDir: fresh(), env: {}, fetch: noFetch, home: fresh() });
  assert.throws(() => refused.writeWorkspaceFile('x', 'x'), new RegExp(`belongs to root, but \\S+ on the way to it belongs to the account number ${own.account.uid}`));
  assert.throws(() => refused.readWorkspaceFile('x'), /belongs to root, but/);
  await assert.rejects(refused.queueNotice('n', 'one'), /belongs to root, but/);
  assert.deepEqual(fs.readdirSync(inner), ['.godspeed']);
  // Not run as root (the caller says so): it just runs, as the one who runs it.
  const plain = createBridge({ ...mine, workspace: inner, owner: w.owner }, { uid: 1000, stateDir: fresh(), env: {}, fetch: noFetch, home: fresh() });
  plain.writeWorkspaceFile('y', 'y');
  assert.equal(ownerOf(path.join(inner, 'y')), 0);
}, cleanups);

// A program that holds the notice queue's lock folder for a while, as another writer does.
function holdLock(file, ms) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const child = spawn(process.execPath, ['-e', `const fs=require('fs');fs.mkdirSync(${JSON.stringify(`${file}.lock`)});console.log('held');setTimeout(()=>{fs.rmdirSync(${JSON.stringify(`${file}.lock`)});},${ms});`], { stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise(resolve => child.stdout.once('data', () => resolve({ finished: new Promise(done => child.once('exit', done)) })));
}

testCase('two writers of the notice queue at once lose nothing, and a lock left behind is taken over');
{
  const workspace = fresh();
  const a = rootBridge(workspace).gs, b = rootBridge(workspace).gs;
  await Promise.all(Array.from({ length: 20 }, (_, i) => [a.queueNotice(`a${i}`, `a ${i}`), b.queueNotice(`b${i}`, `b ${i}`)]).flat());
  const ids = JSON.parse(fs.readFileSync(a.noticesFile(), 'utf8')).notices.map(n => n.id);
  assert.equal(ids.length, 40);
  assert.equal(new Set(ids).size, 40);
  // another program holds the lock: the notice waits for it, and its own is kept
  const { finished } = await holdLock(a.noticesFile(), 600);
  assert.equal(await b.queueNotice('late', 'late'), true);
  await finished;
  assert.ok(JSON.parse(fs.readFileSync(a.noticesFile(), 'utf8')).notices.some(n => n.id === 'late'));
  // a lock nobody gives back is taken over once it is old
  fs.mkdirSync(`${a.noticesFile()}.lock`);
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(`${a.noticesFile()}.lock`, old, old);
  assert.equal(await a.queueNotice('after-stale', 'x'), true);
  assert.ok(!fs.existsSync(`${a.noticesFile()}.lock`));
}

testCase('all of it again as root, for a throwaway account, on GitHub\'s machines');
own.asRoot(import.meta.url);

await rm(root, { recursive: true, force: true });
