// The Forge's plugin for the owner's assistant: it shows the model what the Forge waits for, and the installer puts
// it in place, switches it on and restarts the chat only when something changed, on a native and a Docker Godspeed.
// test cases: 8
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assistantHome, enablePlugin, installAssistantPlugin, PLUGIN } from '../lib/install/assistant-plugin.mjs';
import { testCase } from './cases.mjs';
import * as own from './owner-account.mjs';

const SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = prefix => fs.mkdtempSync(path.join(tmpdir(), prefix));
const CONFIG = 'model:\n  default: x\nplugins:\n  enabled: ["godspeed-coach", "godspeed-journal"]\n\nmcp_servers: {}\n';

function bridge({ kind, workspace, home, inside }) {
  fs.mkdirSync(path.join(workspace, '.godspeed'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.godspeed', 'assistant.json'), JSON.stringify({ verified: true, executable: '/opt/hermes/bin/hermes', home }));
  return {
    kind, workspace, owner: null,
    ...(kind === 'docker' ? { docker: { root: '/opt/install', compose: '/opt/install/compose.yaml', service: 'godspeed', workspace: inside } } : {}),
    readWorkspaceFile: rel => { try { return fs.readFileSync(path.join(workspace, rel), 'utf8'); } catch { return null; } }
  };
}

testCase("the plugin is switched on in the assistant's settings once, keeping every other plugin");
{
  const once = enablePlugin(CONFIG);
  assert.match(once, /enabled: \["godspeed-coach", "godspeed-journal", "godspeed-forge"\]/);
  assert.equal(enablePlugin(once), null, 'already on: nothing to change');
  assert.match(enablePlugin('model:\n  default: x\n'), /plugins:\n {2}enabled: \["godspeed-forge"\]\n$/);
  // a list written one name per line gets one more line, never a second "enabled"
  const block = 'plugins:\n  enabled:\n    - godspeed-coach\n    - godspeed-journal\nmcp_servers: {}\n';
  const added = enablePlugin(block);
  assert.equal(added, 'plugins:\n  enabled:\n    - godspeed-coach\n    - godspeed-journal\n    - godspeed-forge\nmcp_servers: {}\n');
  assert.equal(enablePlugin(added), null);
  assert.equal((added.match(/enabled:/g) || []).length, 1);
  // a form it does not recognise is left exactly as it is
  assert.equal(enablePlugin('plugins:\n  enabled: godspeed-coach\n'), null);
  assert.equal(enablePlugin('plugins: {enabled: [godspeed-coach]}\n'), null);
}

testCase("the assistant's settings keep their private mode, and a native chat owned by someone else is restarted as that person, never as root");
{
  const workspace = tmp('forge-ws-mode-'), home = tmp('forge-hermes-mode-');
  fs.writeFileSync(path.join(home, 'config.yaml'), CONFIG, { mode: 0o600 });
  fs.chmodSync(path.join(home, 'config.yaml'), 0o600);
  const passwd = path.join(tmp('forge-passwd-'), 'passwd');
  fs.writeFileSync(passwd, 'root:x:0:0:root:/root:/bin/bash\nalice:x:1001:1001::/home/alice:/bin/bash\n');
  const gs = { ...bridge({ kind: 'native', workspace, home }), owner: { uid: 1001, gid: 1001 } };
  // A run as real root (the owner tests below) makes the account's folders its own, as they are on a server.
  if (process.getuid?.() === 0) execFileSync('chown', ['-R', '1001:1001', workspace, home]);
  const ran = [];
  const run = async (command, args, options) => { ran.push({ line: [command, ...args].join(' '), home: options.env.HOME, hermes: options.env.HERMES_HOME }); return { stdout: '' }; };
  assert.equal(await installAssistantPlugin(gs, SOURCE, { run, uid: 0, passwd }), 'installed');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(home, 'config.yaml')).mode & 0o777, 0o600, 'still readable only by its owner');
  assert.deepEqual(ran, [{ line: 'runuser -u alice -- /opt/hermes/bin/hermes gateway restart', home: '/home/alice', hermes: home }]);
}

testCase('on a native Godspeed the plugin is written beside the others, switched on, and the chat restarted once');
{
  const workspace = tmp('forge-ws-'), home = tmp('forge-hermes-');
  fs.writeFileSync(path.join(home, 'config.yaml'), CONFIG);
  const gs = bridge({ kind: 'native', workspace, home });
  const ran = [];
  const run = async (command, args, options) => { ran.push([command, ...args].join(' ')); assert.equal(options.env.HERMES_HOME, home); return { stdout: '' }; };
  assert.equal(await installAssistantPlugin(gs, SOURCE, { run }), 'installed');
  for (const name of ['plugin.yaml', '__init__.py']) assert.ok(fs.existsSync(path.join(home, 'plugins', PLUGIN, name)), name);
  assert.equal(fs.readFileSync(path.join(home, 'plugins', PLUGIN, 'workspace.txt'), 'utf8'), `${workspace}\n`);
  assert.match(fs.readFileSync(path.join(home, 'config.yaml'), 'utf8'), /"godspeed-forge"\]/);
  assert.deepEqual(ran, ['/opt/hermes/bin/hermes gateway restart']);
  assert.equal(await installAssistantPlugin(gs, SOURCE, { run }), 'unchanged', 'a second install changes nothing');
  assert.equal(ran.length, 1, 'and restarts nothing');
}

testCase("on a Docker Godspeed the assistant's home is found through the volume, and the Godspeed service is restarted");
{
  const data = tmp('forge-volume-');
  const workspace = path.join(data, 'workspace'), home = path.join(data, 'hermes');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.yaml'), CONFIG);
  const gs = bridge({ kind: 'docker', workspace, home: '/opt/data/full-candidate/hermes', inside: '/opt/data/full-candidate/workspace' });
  assert.equal(assistantHome(gs), home);
  const ran = [];
  assert.equal(await installAssistantPlugin(gs, SOURCE, { run: async (c, a) => { ran.push([c, ...a].join(' ')); return { stdout: '' }; } }), 'installed');
  assert.equal(fs.readFileSync(path.join(home, 'plugins', PLUGIN, 'workspace.txt'), 'utf8'), '/opt/data/full-candidate/workspace\n', 'the workspace as the assistant sees it');
  assert.deepEqual(ran, ['docker compose -f /opt/install/compose.yaml --project-directory /opt/install restart godspeed']);
  const outside = bridge({ kind: 'docker', workspace: path.join(tmp('forge-other-'), 'workspace'), home: '/somewhere/else', inside: '/opt/data/full-candidate/workspace' });
  assert.equal(await installAssistantPlugin(outside, SOURCE, { run: async () => { throw new Error('never'); } }), 'skipped', 'a home outside the volume is left alone');
}

testCase('before each turn the model reads what waits: a version ready for its go and a question with its handle, and nothing when nothing waits');
{
  const workspace = tmp('forge-plugin-ws-'), folder = tmp('forge-plugin-');
  for (const name of ['plugin.yaml', '__init__.py']) fs.copyFileSync(path.join(SOURCE, 'assistant-plugin', PLUGIN, name), path.join(folder, name));
  fs.writeFileSync(path.join(folder, 'workspace.txt'), `${workspace}\n`);
  fs.mkdirSync(path.join(workspace, '.godspeed', 'forge'), { recursive: true });
  const program = [
    'import importlib.util, json, sys',
    "spec = importlib.util.spec_from_file_location('p', sys.argv[1])",
    'm = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(m)',
    'print(json.dumps(m.on_pre_llm_call()))'
  ].join('\n');
  const ask = () => execFileSync('python3', ['-c', program, path.join(folder, '__init__.py')], { encoding: 'utf8' }).trim();
  assert.equal(ask(), 'null', 'no file: nothing');
  fs.writeFileSync(path.join(workspace, '.godspeed', 'forge', 'waiting.json'), JSON.stringify({ items: [
    { handle: 'go', kind: 'staged', project: 'acme/app', text: 'app 1.2.0 is ready to try at https://example.test/r. Reply go to make it public.' },
    { handle: 'F1', kind: 'question', project: 'acme/app', text: 'Should old recipes keep their address?' }
  ] }));
  const context = JSON.parse(ask()).context;
  assert.match(context, /^\[godspeed-forge\] The Forge waits for the owner\./);
  assert.match(context, /app 1\.2\.0 is ready to try .* A reply of just "go" or "make it public" is the go for this version\./);
  assert.match(context, /Question F1: Should old recipes keep their address\? A reply that starts with F1 answers it\./);
  fs.writeFileSync(path.join(workspace, '.godspeed', 'forge', 'waiting.json'), JSON.stringify({ items: [] }));
  assert.equal(ask(), 'null', 'nothing waits: nothing');
}

// --- root installs the plugin as the account that owns the workspace ----------------------------------------------------

const cleanups = [];
// The account's workspace and its assistant's home (config.yaml private), as on a server.
function ownersHome(w, { config = CONFIG } = {}) {
  const home = path.join(w.top, 'hermes');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'config.yaml'), config, { mode: 0o600 });
  fs.chmodSync(path.join(home, 'config.yaml'), 0o600);
  own.command('chown', ['-R', `${own.account.uid}:${own.account.gid}`, home]);
  return { home, gs: { ...bridge({ kind: 'native', workspace: w.workspace, home }), owner: w.owner } };
}
const quiet = async () => ({ stdout: '' });

testCase("as root, the plugin, its settings and the workspace note are the account's own, config.yaml keeps its private mode, and root is itself again");
await own.ownerCase('plugin own', async () => {
  const w = own.world(cleanups), { home, gs } = ownersHome(w);
  own.command('chown', ['-R', `${own.account.uid}:${own.account.gid}`, w.workspace]);
  const before = own.state();
  assert.equal(await installAssistantPlugin(gs, SOURCE, { run: quiet }), 'installed');
  assert.equal(own.command('find', [home, '!', '-uid', String(own.account.uid)]), '', 'nothing in the home is root\'s');
  assert.equal(fs.statSync(path.join(home, 'config.yaml')).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(path.join(home, 'config.yaml'), 'utf8'), /"godspeed-forge"\]/);
  assert.equal(fs.readFileSync(path.join(home, 'plugins', PLUGIN, 'workspace.txt'), 'utf8'), `${w.workspace}\n`);
  assert.equal(await installAssistantPlugin(gs, SOURCE, { run: quiet }), 'unchanged');
  assert.deepEqual(own.state(), before);
}, cleanups);

testCase('a link in the assistant\'s home leads nowhere root\'s: the plugin folder, the plugins folder and config.yaml as links to root\'s things, and a home that is root\'s');
await own.ownerCase('plugin links', async () => {
  const w = own.world(cleanups), before = own.state();
  fs.writeFileSync(path.join(w.secret, 'config.yaml'), 'model:\n  default: secret\n', { mode: 0o600 });
  const names = () => fs.readdirSync(w.secret).sort();
  // the plugin folder is a link to a folder of root's
  let t = ownersHome(w);
  fs.mkdirSync(path.join(t.home, 'plugins'));
  fs.symlinkSync(w.secret, path.join(t.home, 'plugins', PLUGIN));
  own.command('chown', ['-R', '-h', `${own.account.uid}:${own.account.gid}`, t.home]);
  assert.equal(await installAssistantPlugin(t.gs, SOURCE, { run: quiet }), 'skipped');
  assert.deepEqual(names(), ['config.yaml']);
  // the whole plugins folder is
  fs.rmSync(path.join(t.home, 'plugins'), { recursive: true });
  fs.symlinkSync(w.secret, path.join(t.home, 'plugins'));
  own.command('chown', ['-h', `${own.account.uid}:${own.account.gid}`, path.join(t.home, 'plugins')]);
  assert.equal(await installAssistantPlugin(t.gs, SOURCE, { run: quiet }), 'skipped');
  assert.deepEqual(names(), ['config.yaml']);
  // config.yaml is a link to a file of root's: neither read nor changed (the plugin itself still goes in)
  fs.rmSync(path.join(w.top, 'hermes'), { recursive: true });
  t = ownersHome(w);
  fs.rmSync(path.join(t.home, 'config.yaml'));
  fs.symlinkSync(path.join(w.secret, 'config.yaml'), path.join(t.home, 'config.yaml'));
  own.command('chown', ['-h', `${own.account.uid}:${own.account.gid}`, path.join(t.home, 'config.yaml')]);
  assert.equal(await installAssistantPlugin(t.gs, SOURCE, { run: quiet }), 'installed');
  assert.equal(fs.readFileSync(path.join(w.secret, 'config.yaml'), 'utf8'), 'model:\n  default: secret\n');
  assert.equal(fs.statSync(path.join(w.secret, 'config.yaml')).mode & 0o777, 0o600);
  assert.deepEqual(names(), ['config.yaml']);
  // an assistant whose home is a folder of root's is not worked in at all
  const rootsHome = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-roots-home-'));
  cleanups.push(() => fs.rmSync(rootsHome, { recursive: true, force: true }));
  fs.writeFileSync(path.join(rootsHome, 'config.yaml'), CONFIG);
  const foreign = { ...bridge({ kind: 'native', workspace: w.workspace, home: rootsHome }), owner: w.owner };
  assert.equal(await installAssistantPlugin(foreign, SOURCE, { run: quiet }), 'skipped');
  assert.deepEqual(fs.readdirSync(rootsHome), ['config.yaml']);
  assert.equal(fs.readFileSync(path.join(rootsHome, 'config.yaml'), 'utf8'), CONFIG);
  assert.deepEqual(own.state(), before);
}, cleanups);

testCase('all of it again as root, for a throwaway account, on GitHub\'s machines');
own.asRoot(import.meta.url);
