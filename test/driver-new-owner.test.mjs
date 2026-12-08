// The factory driver for a new owner (driver/cli.mjs newOwnerSettings, written by setup when the server has no
// driver settings yet): only steps that work with a new owner's settings are on, nothing in it names an AI, and nothing
// it says names the first owner. A dry round and a real round run against the generated settings with GitHub and the
// server stood in for, and each step the settings turn off is shown to refuse them.
// test cases: 7
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NEW_OWNER_OFF, NEW_OWNER_ON, driverAfterSetup, newOwnerSettings, runDriverCommand } from '../driver/cli.mjs';
import { loadSettings } from '../driver/settings.mjs';
import { discoverSteps } from '../driver/steps.mjs';
import { testCase } from './cases.mjs';

const USER = { username: 'root', uid: 0, gid: 0, homedir: '/root' };
const WORKSPACE = '/var/lib/docker/volumes/godspeed-data/_data/workspace';
const found = await discoverSteps();

// The settings folder setup writes for acme/app, with the driver's own folders moved into a temporary folder so
// nothing here can touch the server's.
async function settingsFolder(edit = () => {}) {
  const root = await mkdtemp(join(tmpdir(), 'forge-new-owner-'));
  const dir = join(root, 'etc');
  await mkdir(join(dir, 'projects'), { recursive: true });
  const driver = newOwnerSettings('acme/app', { user: USER, godspeed: { workspace: WORKSPACE }, env: {} });
  Object.assign(driver.server, { state_dir: join(root, 'state'), driver_dir: join(root, 'driver') });
  driver.forge = { state_dir: join(root, 'forge') };
  edit(driver);
  await writeFile(join(dir, 'driver.json'), JSON.stringify(driver, null, 2));
  const checkout = join(root, 'projects', 'acme', 'app');
  await mkdir(join(checkout, '.factory'), { recursive: true });
  await writeFile(join(dir, 'projects', 'acme--app.json'), JSON.stringify({ repository: 'acme/app', project: 'app', checkout, apps: { builder: 'acme-builder', release: 'acme-release' }, trust: true }, null, 2));
  return { root, dir };
}
// gh, systemd and journalctl as programs, should anything reach for them: every gh call is written down, and they
// answer nothing and reach nothing.
async function standInPrograms(root) {
  const bin = join(root, 'bin'), ghLog = join(root, 'gh.log');
  await mkdir(bin);
  await writeFile(join(bin, 'gh'), `#!/bin/sh\necho "$*" >> "${ghLog}"\nexit 1\n`);
  for (const program of ['systemctl', 'systemd-run', 'journalctl']) await writeFile(join(bin, program), '#!/bin/sh\nexit 1\n');
  for (const program of ['gh', 'systemctl', 'systemd-run', 'journalctl']) await chmod(join(bin, program), 0o755);
  process.env.PATH = `${bin}:${process.env.PATH}`;
  return ghLog;
}

const refusal = fn => { try { fn(); } catch (error) { return error.message; } return null; };

testCase('a new owner\'s driver settings: only the general steps on, nothing of an AI, notices in Godspeed\'s workspace');
{
  const settings = newOwnerSettings('acme/app', { user: USER, godspeed: { workspace: WORKSPACE }, env: {} });
  assert.deepEqual(settings, {
    owner: { github_login: 'acme' },
    steps: { stage: { enabled: false }, trust: { enabled: false }, 'keep-main-green': { enabled: false }, 'owner-releases': { enabled: true }, 'owner-questions': { enabled: true }, 'workspace-cleanup': { enabled: true } },
    server: { factory_user: 'root', factory_uid: 0, factory_gid: 0, factory_home: '/root' },
    notices: { godspeed_notices_file: `${WORKSPACE}/.godspeed/notices.json` }
  });
  assert.deepEqual([NEW_OWNER_OFF, NEW_OWNER_ON], [['stage', 'trust', 'keep-main-green'], ['owner-releases', 'owner-questions', 'workspace-cleanup']]);
  assert.deepEqual([...NEW_OWNER_OFF, ...NEW_OWNER_ON].sort(), found.steps.map(s => s.name).sort(), 'every step of the driver is named, on or off');
  const bridged = newOwnerSettings('acme/app', { user: USER, godspeed: { workspace: WORKSPACE, noticesFile: () => '/srv/godspeed/notices.json' }, env: {} });
  assert.equal(bridged.notices.godspeed_notices_file, '/srv/godspeed/notices.json', 'the bridge names the notice file');
  const without = newOwnerSettings('acme/app', { user: USER, env: {} });
  assert.equal(without.notices.godspeed_notices_file, '/root/.godspeed/workspace/.godspeed/notices.json', 'without the bridge, the home folder\'s workspace');
  assert(!/Michael|MichaelZelbel|\bai\b|budget|helpers|watch_repo/.test(JSON.stringify(settings)), JSON.stringify(settings));
}

testCase('the settings name nothing the driver lacks, and say "the owner" in messages');
{
  const { dir } = await settingsFolder();
  const loaded = loadSettings(dir, { steps: found.steps });
  assert.equal(loaded.env.FD_OWNER_NAME, 'the owner', 'messages say the owner, never a name of someone else');
  assert.equal(loaded.env.FD_NOTICES_FILE, `${WORKSPACE}/.godspeed/notices.json`);
  assert(!Object.keys(loaded.env).some(k => /^(FD_ACT|FD_MAX_HELPERS|DM_|KEEPER|WATCH_)/.test(k)), Object.keys(loaded.env).join(' '));
}

testCase('setup writes these settings once, with the notice file the bridge to Godspeed names, and never over the owner\'s');
{
  const root = await mkdtemp(join(tmpdir(), 'forge-after-setup-'));
  const paths = { config: join(root, 'etc', 'config.json') };
  const bridge = { workspace: WORKSPACE, noticesFile: () => `${WORKSPACE}/.godspeed/notices.json` };
  const said = [];
  const notRoot = { deps: { isRoot: () => false, hasSystemd: () => true } }; // the install stops before it changes anything
  await driverAfterSetup('acme/app', { paths, config: { projectsRoot: join(root, 'projects') }, godspeed: bridge, platform: 'linux', uid: 0, systemd: () => true, output: line => said.push(line), install: notRoot });
  const written = JSON.parse(await readFile(join(root, 'etc', 'driver.json'), 'utf8'));
  assert.equal(written.notices.godspeed_notices_file, `${WORKSPACE}/.godspeed/notices.json`);
  assert.deepEqual(Object.keys(written).sort(), ['notices', 'owner', 'server', 'steps']);
  // The install's own lines never follow setup's last sentence; a failed install is one plain sentence.
  assert.equal(said.length, 1, said.join(' | '));
  assert.match(said[0], /^Setup finished, but the part of the Forge that keeps the factory moving could not be installed: .+ Run godspeed-forge driver install to try again\.$/);
  await writeFile(join(root, 'etc', 'driver.json'), JSON.stringify({ ...written, owner: { github_login: 'kept', name: 'Kept' } }));
  await driverAfterSetup('acme/app', { paths, config: { projectsRoot: join(root, 'projects') }, godspeed: null, platform: 'linux', uid: 0, systemd: () => true, install: notRoot });
  assert.equal(JSON.parse(await readFile(join(root, 'etc', 'driver.json'), 'utf8')).owner.name, 'Kept');
}

testCase('each step the settings turn off refuses a new owner\'s settings when turned on; trust lacks nothing and is off by choice');
{
  for (const name of NEW_OWNER_OFF) {
    const { dir } = await settingsFolder(driver => { driver.steps[name] = { enabled: true }; });
    const step = found.steps.find(s => s.name === name);
    assert(step, `the step ${name} is in the driver`);
    if (name === 'trust') {
      // since 0.4.0 the guard reads and writes with the factory account's gh sign-in, which a new owner's settings name;
      // on a new owner's server that is the owner's own account, so it stays off (driver/cli.mjs)
      assert.equal(refusal(() => loadSettings(dir, { steps: found.steps })), null, 'trust lacks no setting');
      continue;
    }
    const refused = refusal(() => loadSettings(dir, { steps: found.steps }));
    if (refused) {
      assert.match(refused, /lack: /, `${name}: ${refused}`);
      continue;
    }
    const lines = [];
    assert.equal(await runDriverCommand(['step', name, '--dry-run', '--settings-dir', dir], { output: line => lines.push(line) }), 0);
    const result = JSON.parse(lines.at(-1));
    assert.equal(result.ok, false, `${name} ran with a new owner's settings`);
    assert.match(`${result.summary} ${result.error}`, /settings missing|has no value for/, name);
  }
}

testCase('a dry round on a new owner\'s settings starts nothing, shows the first owner\'s steps off and names nobody');
{
  const { dir, root } = await settingsFolder();
  await standInPrograms(root);
  const started = [];
  const stepDeps = { isActive: () => false, unitResult: () => '', readJson: () => null, systemdRun: argv => { started.push(argv); return { status: 1, stderr: 'the stand-in starts nothing' }; } };
  const lines = [];
  const code = await runDriverCommand(['round', '--dry-run', '--settings-dir', dir], { output: line => lines.push(line), round: { deps: { stepDeps } } });
  assert.equal(code, 0, lines.join('\n'));
  const said = lines.join('\n');
  for (const name of NEW_OWNER_OFF) assert(said.includes(`step ${name}: off: the settings turn it off`), `${name}\n${said}`);
  for (const name of NEW_OWNER_ON) assert(said.includes(`step ${name}: never ran; would launch forge-step-${name}`), `${name}\n${said}`);
  assert.deepEqual(started, [], 'a dry round starts nothing');
  assert(!/Michael/.test(said), said);
  testCase('every step that is on runs dry without refusing a new owner\'s settings');
  for (const step of found.steps) {
    if (NEW_OWNER_OFF.includes(step.name)) continue;
    const out = [];
    await runDriverCommand(['step', step.name, '--dry-run', '--settings-dir', dir], { output: line => out.push(line) });
    const result = JSON.parse(out.at(-1) ?? '{}');
    assert(!/settings missing|has no value for|lack: /.test(`${result.summary} ${result.error}`), `${step.name}: ${out.join(' ')}`);
    assert(!/Michael/.test(out.join('\n')), step.name);
  }
}

// Every call that would put something on GitHub: an issue, a comment, an edit, a workflow run, a file.
const WRITE = /-X\s+(?:POST|PATCH|PUT|DELETE)|--method\s+(?:POST|PATCH|PUT|DELETE)|\bworkflow run\b|\bissue (?:create|comment|edit|close|reopen)\b|\/comments\b/i;
const asText = c => (Array.isArray(c) ? c.join(' ') : String(c));

testCase('a new owner\'s dry round and a real round open no issue and post no comment anywhere, and tell the owner nothing');
{
  const { dir, root } = await settingsFolder(driver => { driver.notices.godspeed_notices_file = join(driver.server.state_dir, '..', 'notices.json'); });
  const ghLog = await standInPrograms(root);
  const calls = [], sent = [];
  const deps = {
    stepDeps: { isActive: () => false, unitResult: () => '', systemdRun: argv => { calls.push(['systemd-run', ...argv]); return { status: 1, stderr: 'the stand-in starts nothing' }; }, readJson: (file, fallback) => fallback },
    godspeed: async () => ({ sendToOwner: async text => { sent.push(text); return { sent: true }; } })
  };
  for (const argv of [['round', '--dry-run', '--settings-dir', dir], ['round', '--settings-dir', dir]]) {
    const lines = [];
    const code = await runDriverCommand(argv, { output: line => lines.push(line), round: { deps } });
    assert.equal(code, 0, `${argv.join(' ')}:\n${lines.join('\n')}`);
  }
  let logged = [];
  try { logged = (await readFile(ghLog, 'utf8')).trim().split('\n').filter(Boolean); } catch { logged = []; }
  assert.deepEqual([...calls, ...logged].map(asText).filter(s => WRITE.test(s)), [], 'nothing was written to GitHub');
  assert.deepEqual(sent, [], 'one failed start of each step is not yet something to tell');
  assert.deepEqual(calls.map(c => c.find(a => /^--unit=/.test(a))).sort(), ['--unit=forge-step-owner-questions', '--unit=forge-step-owner-releases', '--unit=forge-step-workspace-cleanup'], 'the real round tried to start the three general steps, and nothing else');
  const state = JSON.parse(await readFile(join(root, 'state', 'state.json'), 'utf8'));
  assert.ok(state && state.steps && state.steps['owner-releases'], 'the real round ran and kept its state');
}
