// `godspeed-forge driver ...`: the factory driver's commands (bin/godspeed-forge.mjs hands them over). This file only
// reads the command line and says plain sentences.
//   driver install [--settings-dir <dir>]
//   driver round [--dry-run] [--settings-dir <dir>]      (a dry run reads only: it starts nothing and writes nothing)
//   driver status [--settings-dir <dir>] [--decisions [--days N]]
//   driver step <name> [--clear-halt] [--settings-dir <dir>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const driverFile = name => pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), name)).href;
const option = (args, name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
export const DRIVER_USAGE = 'Run godspeed-forge driver install, round, status or step <name>.';

// -> the exit code
export async function runDriverCommand(args, io = {}) {
  const say = io.output || (line => console.log(line));
  const [sub, ...rest] = args;
  try {
    if (sub === 'install') {
      const { installDriver, InstallStop } = await import(driverFile('install.mjs'));
      try {
        const lines = await installDriver({ settingsDir: option(rest, '--settings-dir'), ...(io.install || {}) });
        for (const l of lines) say(l);
        return 0;
      } catch (e) { if (e instanceof InstallStop) { say(e.message); return 1; } throw e; }
    }
    if (sub === 'round' || sub === 'step') {
      const { cli } = await import(driverFile('driver.mjs'));
      const argv = sub === 'step' ? ['--step', rest[0] ?? '', ...rest.slice(1)] : rest;
      return await cli(argv, { log: say, err: say, ...(io.round || {}) }); // io.round: a test's stand-ins for the round (deps, found)
    }
    if (sub === 'status') return rest.includes('--decisions') ? await decisions(option(rest, '--settings-dir'), Number(option(rest, '--days') || 7), say, io.now) : await status(option(rest, '--settings-dir'), say);
  } catch (e) { say(e.message); return 1; }
  say(DRIVER_USAGE);
  return 1;
}

async function status(settingsDir, say) {
  const { loadSettings, defaultSettingsDir } = await import(driverFile('settings.mjs'));
  const { discoverSteps } = await import(driverFile('steps.mjs'));
  const found = await discoverSteps();
  const loaded = loadSettings(settingsDir || defaultSettingsDir(), { steps: found.steps });
  let s;
  try { s = JSON.parse(fs.readFileSync(path.join(loaded.get('server.state_dir'), 'status.json'), 'utf8')); } catch { say('The driver has not written its status yet.'); return 0; }
  const age = Math.round((Date.now() - Date.parse(s.at)) / 60000);
  say(`The driver's last round was ${Number.isFinite(age) ? `${age} minutes ago` : 'at a time it did not say'}.`);
  for (const [name, st] of Object.entries(s.steps || {})) say(`step ${name}: ${st.enabled === false ? 'off' : st.running ? 'running' : st.lastOk === null ? 'never ran' : st.lastOk ? 'last run fine' : `failing (${st.failuresInRow} in a row)`}${st.halt && st.halt.length ? `, stopped itself: ${st.halt.join(', ')}` : ''}`);
  for (const text of s.told || []) say(`told the owner: ${text}`);
  return 0;
}

// `driver status --decisions [--days N]`: what the factory decided for the owner (the owner-questions step), from the driver's
// journal, so the chat can answer "what did you decide for me?". Nothing here is sent anywhere.
export function decisionLines(journalFile, days = 7, now = Date.now()) {
  let text = '';
  try { text = fs.readFileSync(journalFile, 'utf8'); } catch { return ['No decisions are recorded yet.']; }
  const since = now - Math.max(0, Number.isFinite(days) ? days : 7) * 24 * 3600 * 1000;
  const rows = text.split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(e => e && e.t === 'decision' && Date.parse(e.at) >= since);
  if (!rows.length) return [`No decisions in the last ${days} day${days === 1 ? '' : 's'}.`];
  return [`${rows.length} decision${rows.length === 1 ? '' : 's'} in the last ${days} day${days === 1 ? '' : 's'}:`,
    ...rows.map(e => `${String(e.at).slice(0, 16).replace('T', ' ')} UTC, ${e.repo}: "${String(e.question || '').replace(/\s+/g, ' ').slice(0, 140)}" -> ${String(e.choice || '').replace(/\s+/g, ' ').slice(0, 200)} (${e.how || 'decided'}${(e.targets || []).length ? `, on ${e.targets.map(n => `#${n}`).join(', ')}` : ''})`)];
}
async function decisions(settingsDir, days, say, now) {
  const { loadSettings, defaultSettingsDir } = await import(driverFile('settings.mjs'));
  const { discoverSteps } = await import(driverFile('steps.mjs'));
  const found = await discoverSteps();
  const loaded = loadSettings(settingsDir || defaultSettingsDir(), { steps: found.steps });
  for (const line of decisionLines(path.join(loaded.get('server.state_dir'), 'journal.jsonl'), days, now || Date.now())) say(line);
  return 0;
}

// The steps a new owner's settings turn off: the first owner's own release path, each of which refuses or misbehaves with
// a new owner's settings (test/driver-new-owner.test.mjs runs each against them). stage needs a release-records
// repository; keep-main-green needs an App-token program and keys file the Forge does not make, and reverts commits on
// main by a check named "required" that a new owner's project does not have; trust reads and writes with the factory
// account's gh sign-in, which on a new owner's server is the owner's own account. A new owner's releases go through
// owner-releases instead.
export const NEW_OWNER_OFF = ['stage', 'trust', 'keep-main-green'];
// The general steps for any owner (part of the same release): on from the start.
export const NEW_OWNER_ON = ['owner-releases', 'owner-questions', 'workspace-cleanup'];

// driver.json for a new owner, from what setup knows: only the steps that work with it, and, when the bridge to Godspeed
// found it (godspeed: its notice file, noticesFile(), or its workspace on this server), Godspeed's own notice file, which
// on a Godspeed in Docker is not under this server's home folders.
export function newOwnerSettings(repository, { user = os.userInfo(), godspeed = null, env = process.env } = {}) {
  const [owner] = repository.split('/');
  const workspace = godspeed && typeof godspeed.workspace === 'string' && godspeed.workspace ? godspeed.workspace : null;
  let notices = null;
  try { notices = typeof godspeed?.noticesFile === 'function' ? godspeed.noticesFile() : null; } catch { notices = null; }
  if (!notices && workspace) notices = path.join(workspace, '.godspeed', 'notices.json');
  return {
    owner: { github_login: owner },
    steps: Object.fromEntries([...NEW_OWNER_OFF.map(name => [name, { enabled: false }]), ...NEW_OWNER_ON.map(name => [name, { enabled: true }])]),
    server: { factory_user: user.username, factory_uid: user.uid, factory_gid: user.gid, factory_home: user.homedir },
    notices: { godspeed_notices_file: notices || path.join(env.GODSPEED_WORKSPACE || path.join(user.homedir, '.godspeed', 'workspace'), '.godspeed', 'notices.json') }
  };
}

// The bridge to the Godspeed on this server (lib/godspeed.mjs openGodspeed), or null when there is no bridge or it finds no
// Godspeed it can use; the driver's settings then fall back to the home folder's workspace.
async function godspeedBridge() {
  try {
    const { openGodspeed } = await import(new URL('../lib/godspeed.mjs', import.meta.url).href);
    return typeof openGodspeed === 'function' ? await openGodspeed() : null;
  } catch {
    return null;
  }
}

// What setup does when it has finished, as root on a Linux server with systemd: it writes this project's settings file (and the
// server's, for a new owner, when there is none) when it has none yet, installs the driver, and writes the project's facts file once into Godspeed's workspace, so the owner's first
// "plan release" finds the project before the driver's first round. Whatever stops it is said plainly and never fails
// setup. Returns the lines it said. godspeed: the bridge to Godspeed; when it is not given, it is opened here.
// githubApi and fetch point a test at a stand-in GitHub.
export async function driverAfterSetup(repository, { paths, config, output = () => {}, install, godspeed, githubApi, fetch: fetchImpl, platform = process.platform, uid = process.getuid?.(), systemd = () => fs.existsSync('/run/systemd/system') } = {}) {
  if (platform !== 'linux' || uid !== 0 || !systemd()) return [];
  let bridge = godspeed;
  const openBridge = async () => (bridge === undefined ? (bridge = await godspeedBridge()) : bridge);
  let said = [];
  try {
    const dir = path.dirname(paths.config);
    const [owner, name] = repository.split('/');
    const checkout = path.resolve(config?.projectsRoot ?? path.join(os.homedir(), 'projects'), repository);
    let apps = {};
    try { apps = JSON.parse(fs.readFileSync(path.join(checkout, '.git', 'godspeed-forge-apps.json'), 'utf8')); } catch { /* no list: the install names what is missing */ }
    fs.mkdirSync(path.join(dir, 'projects'), { recursive: true });
    const projectFile = path.join(dir, 'projects', `${owner}--${name}.json`);
    // the driver starts no coding assistant, so the file names none; a file that is there already is left as it is
    if (!fs.existsSync(projectFile)) {
      fs.writeFileSync(projectFile, JSON.stringify({ repository, project: name, checkout, apps: { builder: apps.builder?.slug ?? '', release: apps.release?.slug ?? '' }, trust: true }, null, 2) + '\n');
    }
    const serverFile = path.join(dir, 'driver.json');
    if (!fs.existsSync(serverFile)) {
      fs.writeFileSync(serverFile, JSON.stringify(newOwnerSettings(repository, { godspeed: await openBridge() }), null, 2) + '\n');
    }
    // Quiet on success: setup's own last sentence (what to say in the chat next) stays the last thing the owner sees.
    // The install's own lines are shown only when it fails.
    const lines = [];
    const code = await runDriverCommand(['install', '--settings-dir', dir], { output: line => lines.push(line), install });
    if (code === 0) said = ['The factory driver is installed.'];
    else output(`Setup finished, but the part of the Forge that keeps the factory moving could not be installed: ${lines.at(-1) ?? 'it gave no reason'} Run godspeed-forge driver install to try again.`);
  } catch (error) {
    output(`The factory driver could not be installed (${error.message}). Run godspeed-forge driver install when that is put right.`);
  }
  await writeFirstFacts(repository, { paths, openBridge, githubApi, fetch: fetchImpl });
  return said;
}

// The project's facts file, written once at the end of setup with the same refresh the owner-releases step makes. When
// the bridge cannot be opened or anything fails, nothing is said: the driver's next round writes it.
async function writeFirstFacts(repository, { paths, openBridge, githubApi, fetch: fetchImpl }) {
  try {
    if (!paths?.state || !paths?.config) return;
    const gs = await openBridge();
    if (!gs || typeof gs.writeWorkspaceFile !== 'function' || typeof gs.readWorkspaceFile !== 'function') return;
    const dir = path.dirname(paths.config);
    const [owner, name] = repository.split('/');
    const project = JSON.parse(fs.readFileSync(path.join(dir, 'projects', `${owner}--${name}.json`), 'utf8'));
    let settings = {};
    try { settings = JSON.parse(fs.readFileSync(path.join(dir, 'driver.json'), 'utf8')); } catch { /* the facts need no server settings */ }
    const { refreshFacts } = await import(driverFile('steps/owner-releases.mjs'));
    await refreshFacts({ settings, githubApi, fetch: fetchImpl }, gs, paths.state, { ...project, repository });
  } catch { /* the driver writes it on its next round */ }
}
