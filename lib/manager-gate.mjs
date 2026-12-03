import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { files } from './files.mjs';
import { run as runProcess } from './process.mjs';

export const MANAGER_STATE = '.factory/manager-gate.json';
export const MANAGER_LOG = '.factory/manager.log';
export const MANAGER_CONTEXT_LIMIT = 6000;
const ACTIVE = new Set(['pending', 'running', 'paused']);

const sorted = value => Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
const identity = value => createHash('sha256').update(JSON.stringify(sorted(value))).digest('hex');
const number = (value, fallback) => typeof value === 'number' && value > 0 ? value : fallback;

export function gateConfig(value = {}, python = 'python3') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('manager.json must hold one object.');
  const config = {
    nightlyHours: number(value.nightly_hours, 24),
    weeklyHours: number(value.weekly_hours, 168),
    activeAttentionMinutes: number(value.active_attention_minutes, 180),
    nightlyCommand: value.nightly_command ?? [python, 'harness/ci.py']
  };
  if (!Array.isArray(config.nightlyCommand) || !config.nightlyCommand.length || config.nightlyCommand.some(x => typeof x !== 'string' || !x)) {
    throw new Error('manager.json nightly_command must be a non-empty argument array.');
  }
  return config;
}

function fingerprintSnapshot(snapshot) {
  return { ...snapshot, active: (snapshot.active ?? []).filter(run => run.workflow !== 'archon-manager') };
}

export function managerDecision(snapshot, state, config, now) {
  const fingerprint = identity(fingerprintSnapshot(snapshot));
  const active = (snapshot.active ?? []).filter(run => run.workflow !== 'archon-manager');
  const managerActive = (snapshot.active ?? []).some(run => run.workflow === 'archon-manager');
  const candidate = (Array.isArray(snapshot.pullRequests) && snapshot.pullRequests.length > 0)
    || (Array.isArray(snapshot.releaseRefs) && snapshot.releaseRefs.length > 0);
  if (managerActive) return { launch: false, reason: 'a manager run is already active', fingerprint };
  if (!state.fingerprint) {
    if (snapshot.board?.workable?.length) return { launch: true, reason: 'work became workable', fingerprint };
    if (candidate) return { launch: true, reason: 'a release or pull request is in progress', fingerprint };
    if (active.length) return { launch: true, reason: 'factory work needs attention', fingerprint };
    return { launch: false, reason: 'idle baseline recorded', fingerprint };
  }
  if (fingerprint !== state.fingerprint) return { launch: true, reason: 'relevant factory state changed', fingerprint };
  if (active.length && now - (state.lastAttention ?? 0) >= config.activeAttentionMinutes * 60_000) {
    return { launch: true, reason: 'active factory work is due for attention', fingerprint };
  }
  if (now - (state.lastWeekly ?? now) >= config.weeklyHours * 3_600_000) {
    return { launch: true, reason: 'weekly judgment check is due', fingerprint };
  }
  if (now - (state.lastNightly ?? now) >= config.nightlyHours * 3_600_000) {
    return { launch: true, reason: 'nightly verification is due', fingerprint };
  }
  return { launch: false, reason: 'nothing workable or changed, and no check is due', fingerprint };
}

function lastJson(text) {
  for (let at = text.lastIndexOf('\n{'); at >= -1; at = text.lastIndexOf('\n{', at - 1)) {
    try { return JSON.parse(text.slice(at + 1)); } catch {}
    if (at < 0) break;
  }
  throw new Error('The factory returned no JSON answer.');
}

async function optional(run, command, args, options, fallback = 'unavailable') {
  try { return await run(command, args, options); } catch (error) {
    return { stdout: fallback, stderr: String(error?.stderr || error?.message || error).slice(-200), unavailable: true };
  }
}

function inputValues(args) {
  const values = {};
  for (let i = 0; i < args.length; i++) {
    const item = args[i] === '--input' ? args[++i] : args[i]?.startsWith('--input=') ? args[i].slice(8) : null;
    if (item?.includes('=')) values[item.slice(0, item.indexOf('='))] = item.slice(item.indexOf('=') + 1);
  }
  return values;
}

async function fileIdentity(path) {
  try { return createHash('sha256').update(await files.readFile(path)).digest('hex'); } catch { return null; }
}

export async function collectManagerSnapshot(root, args, D = {}) {
  const run = D.run ?? runProcess;
  const python = D.python ?? 'python3';
  const settings = JSON.parse(await files.readFile(join(root, '.factory/consumer.json'), 'utf8'));
  const runsAnswer = await optional(run, python, ['factory/consumer.py', 'runs', '--limit', '100', '--json'], { cwd: root });
  let runs = [];
  try { runs = runsAnswer.unavailable ? [] : lastJson(runsAnswer.stdout).runs ?? []; } catch {}
  const inputs = inputValues(args);
  const ended = runs.filter(row => ['completed', 'failed', 'cancelled'].includes(row.status)).map(row => row.id).filter(Boolean);
  const script = join(settings.source, '.archon/workflows/sdlc/loop/scripts/workable.ts');
  const boardAnswer = await optional(run, settings.bun ?? 'bun', [script], { cwd: root, env: {
    ...process.env, INPUTS_CLAIM_HOURS: String(inputs.claim_hours ?? ''), INPUTS_ENDED_RUNS: ended.join(',')
  }});
  let board = { workable: [], claims: [], updated: '', unavailable: true };
  try { if (!boardAnswer.unavailable) board = lastJson(boardAnswer.stdout); } catch {}
  const prFields = 'number,headRefOid,isDraft,mergeStateStatus,statusCheckRollup,updatedAt,labels';
  const prsAnswer = await optional(run, 'gh', ['pr', 'list', '--state', 'open', '--limit', '100', '--json', prFields], { cwd: root });
  let pullRequests = 'unavailable';
  try {
    if (!prsAnswer.unavailable) pullRequests = JSON.parse(prsAnswer.stdout).map(row => ({
      number: row.number, head: row.headRefOid, draft: row.isDraft, merge: row.mergeStateStatus, updated: row.updatedAt,
      labels: (row.labels ?? []).map(x => x.name).sort(),
      checks: (row.statusCheckRollup ?? []).map(x => `${x.name ?? x.context ?? ''}:${x.conclusion ?? x.state ?? x.status ?? ''}`).sort()
    })).sort((a, b) => a.number - b.number);
  } catch {}
  const refsAnswer = await optional(run, 'git', ['ls-remote', 'origin', 'HEAD', 'refs/heads/live', 'refs/heads/candidate/*'], { cwd: root });
  const releaseRefs = refsAnswer.unavailable ? 'unavailable' : refsAnswer.stdout.trim().split('\n').filter(Boolean).sort().slice(-50);
  const head = (await run('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim();
  const fileDigests = {};
  for (const name of ['MISSION.md', 'harness/harness.config.json', '.factory/holdout/HOLDOUT.md']) {
    const digest = await fileIdentity(join(root, name)); if (digest) fileDigests[name] = digest;
  }
  for (const [name, value] of Object.entries(inputs)) {
    const digest = await fileIdentity(isAbsolute(value) ? value : resolve(root, value)); if (digest) fileDigests[`input:${name}`] = digest;
  }
  const version = async command => {
    const answer = await optional(run, command, ['--version'], { cwd: root });
    return answer.unavailable ? 'unavailable' : answer.stdout.trim().split('\n')[0].slice(0, 200);
  };
  return {
    format: 1, head, integration: settings.revision,
    board: { workable: (board.workable ?? []).map(x => `${x.kind}:${x.number}`).sort(),
      claims: (board.claims ?? []).map(x => String(x.run)).sort(), updated: String(board.updated ?? ''), unavailable: !!board.unavailable },
    pullRequests, releaseRefs,
    active: runs.filter(row => ACTIVE.has(row.status)).map(row => ({ id: row.id, workflow: row.workflow_name, status: row.status, started: row.started_at }))
      .sort((a, b) => `${a.workflow}:${a.id}`.localeCompare(`${b.workflow}:${b.id}`)),
    files: fileDigests, tools: { bun: await version(settings.bun ?? 'bun'), gh: await version('gh') }
  };
}

export function managerContext(snapshot, reason) {
  const text = value => String(value ?? '').slice(0, 60);
  const list = (value, limit, map = item => item) => {
    const items = Array.isArray(value) ? value : [];
    return { count: items.length, identity: identity(value), items: items.slice(0, limit).map(map) };
  };
  const board = snapshot.board ?? {};
  const current = {
    head: text(snapshot.head),
    board: {
      workable: list(board.workable, 8, text), claims: list(board.claims, 8, text),
      updated: text(board.updated), unavailable: !!board.unavailable
    },
    pullRequests: list(snapshot.pullRequests, 5, row => ({ number: row.number, head: text(row.head), draft: !!row.draft,
      merge: text(row.merge), updated: text(row.updated), labels: (row.labels ?? []).slice(0, 5).map(text),
      checks: (row.checks ?? []).slice(0, 3).map(text) })),
    releaseRefs: list(snapshot.releaseRefs, 5, text),
    active: list(snapshot.active, 8, row => ({ id: text(row.id), workflow: text(row.workflow), status: text(row.status), started: text(row.started) })),
    files: { count: Object.keys(snapshot.files ?? {}).length, identity: identity(snapshot.files),
      items: Object.entries(snapshot.files ?? {}).slice(0, 8).map(([name, digest]) => [text(name), text(digest)]) },
    tools: Object.fromEntries(Object.entries(snapshot.tools ?? {}).map(([name, version]) => [text(name), text(version)]))
  };
  const context = JSON.stringify({
    instructions: 'Use only this compact current state as history. Fetch only current facts needed for one decision. Do not replay old issue, run, or log history. Finish one bounded manager pass.',
    reason: text(reason), current
  });
  if (context.length > MANAGER_CONTEXT_LIMIT) throw new Error('The compact manager context exceeded its hard limit.');
  return context;
}

async function save(path, value) {
  await files.mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await files.writeFile(temporary, `${JSON.stringify(value)}\n`);
  await files.rename(temporary, path);
}

export async function acquireProjectLock(root, options = {}) {
  const folder = join(root, '.factory'), path = join(folder, 'manager-gate.lock');
  await files.mkdir(folder, { recursive: true });
  const platform = options.platform ?? process.platform;
  if (platform === 'linux') {
    // flock is held by a helper whose stdin this process owns. The kernel releases
    // it on every exit path, so there is no stale path to delete or race to recover.
    const child = (options.spawn ?? spawn)('flock', ['-E', '75', '-n', path, process.execPath, '-e',
      "process.stdout.write('locked\\n');process.stdin.resume()"], { stdio: ['pipe', 'pipe', 'pipe'] });
    let ready = false, failure, closeCode;
    const closed = new Promise(resolve => child.once('close', code => { closeCode = code; resolve(code); }));
    const acquired = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.stdout.on('data', chunk => { if (!ready && String(chunk).includes('locked')) { ready = true; resolve(true); } });
      child.stderr.on('data', chunk => { failure = `${failure ?? ''}${chunk}`; });
      child.once('close', code => { if (!ready) resolve(code === 0); });
    });
    if (!acquired || !ready) {
      child.stdin.destroy();
      await closed;
      if (closeCode === 75) return null;
      throw new Error((failure || `flock exited ${closeCode}`).trim());
    }
    return async () => { child.stdin.end(); await closed; };
  }
  throw new Error('The scheduled manager gate requires Linux flock; no manager was started.');
}

async function fireManagerGateLocked(args, D = {}) {
  const root = D.root ?? process.cwd(), run = D.run ?? runProcess, now = D.now?.() ?? Date.now();
  const statePath = join(root, MANAGER_STATE), logPath = join(root, MANAGER_LOG);
  for (const brake of ['.factory/STOP', '.factory/PAUSE']) {
    try { await files.readFile(join(root, brake)); D.output?.('Manager no-op: scheduled launches are paused.'); return 0; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  let state = {};
  try {
    state = JSON.parse(await files.readFile(statePath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      if (error instanceof SyntaxError) throw new Error(`The manager gate state is damaged: ${statePath}`);
      throw error;
    }
  }
  let local = {}; try { local = JSON.parse(await files.readFile(join(root, '.factory/manager.json'), 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const config = gateConfig(local, D.python ?? 'python3');
  const snapshot = await (D.snapshot ? D.snapshot() : collectManagerSnapshot(root, args, D));
  const decision = managerDecision(snapshot, state, config, now);
  const log = async line => {
    await files.mkdir(dirname(logPath), { recursive: true });
    let before = '';
    try { before = await files.readFile(logPath, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await files.writeFile(logPath, `${before}${new Date(now).toISOString()} ${line}\n`);
    D.output?.(line);
  };
  if (!decision.launch) {
    await save(statePath, { ...state, fingerprint: decision.fingerprint,
      lastNightly: state.lastNightly ?? now, lastWeekly: state.lastWeekly ?? now,
      lastAttention: state.lastAttention ?? now, lastResult: 'no-op', lastReason: decision.reason });
    await log(`Manager no-op: ${decision.reason}.`); return 0;
  }
  if (decision.reason === 'nightly verification is due') {
    try {
      await run(config.nightlyCommand[0], config.nightlyCommand.slice(1), { cwd: root });
      await save(statePath, { ...state, fingerprint: decision.fingerprint, lastNightly: now,
        lastResult: 'nightly-passed', lastReason: decision.reason });
      await log('Nightly verification passed without a model process.'); return 0;
    } catch { decision.reason = 'nightly verification failed'; }
  }
  const beforeMessage = args.indexOf('--');
  const options = (beforeMessage < 0 ? args : args.slice(0, beforeMessage)).filter(x => !['--detach', '-d', '--json'].includes(x));
  const context = managerContext(snapshot, decision.reason);
  await log(`Manager launch: ${decision.reason}.`);
  try {
    await run(D.python ?? 'python3', ['factory/consumer.py', 'run', 'archon-manager', ...options, '--', context], { cwd: root });
  } catch (error) {
    await log('Manager failed; its admission state was not advanced, so the next timer retries.');
    return Number.isInteger(error.code) ? error.code : 1;
  }
  // Only a completed foreground manager earns the new identity. A failed or killed
  // process leaves the old state and is retried by the next timer.
  await save(statePath, { ...state, fingerprint: decision.fingerprint, lastWeekly: now,
    lastAttention: now, lastResult: 'completed', lastReason: decision.reason });
  await log('Manager completed.'); return 0;
}

export async function fireManagerGate(args, D = {}) {
  const root = D.root ?? process.cwd();
  const release = await (D.acquireLock ? D.acquireLock(root) : acquireProjectLock(root));
  if (!release) { D.output?.('Manager no-op: another preflight or manager is running.'); return 0; }
  try { return await fireManagerGateLocked(args, D); }
  finally { await release(); }
}
