// The installed manager timer's deterministic admission gate. No network and no AI.
// test cases: 18
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { files } from '../lib/files.mjs';
import { MANAGER_CONTEXT_LIMIT, MANAGER_STATE, acquireProjectLock, collectManagerSnapshot, fireManagerGate, managerContext } from '../lib/manager-gate.mjs';
import { testCase } from './cases.mjs';

const NOW = Date.parse('2026-12-03T12:00:00Z');
const base = { format: 1, head: 'A', integration: 'pin', board: { workable: [], claims: [], updated: '' },
  pullRequests: [], releaseRefs: [], active: [], files: {}, tools: {} };
const testLocks = new Set();
const testLock = async root => {
  if (testLocks.has(root)) return null;
  testLocks.add(root); return async () => { testLocks.delete(root); };
};
const lockDependency = process.platform === 'linux' ? {} : { acquireLock: testLock };

async function scenario(changes = {}, failManager = false) {
  const root = await mkdtemp(join(tmpdir(), 'forge-manager-gate-'));
  await mkdir(join(root, '.factory'), { recursive: true });
  const snapshots = [base, { ...base, ...changes }]; let index = 0;
  const calls = [], output = [];
  const run = async (command, args) => {
    calls.push([command, ...args]);
    if (args.includes('archon-manager') && failManager) throw Object.assign(new Error('failed'), { code: 23 });
    return { stdout: '' };
  };
  const D = { root, now: () => NOW, snapshot: async () => snapshots[Math.min(index++, 1)], run, output: line => output.push(line), ...lockDependency };
  await fireManagerGate(['--input', 'runtime=.factory/runtime.json', '--detach', '--json'], D);
  return { root, calls, output, D, second: () => fireManagerGate(['--input', 'runtime=.factory/runtime.json', '--detach', '--json'], D) };
}

testCase('an idle first wake records a baseline, and an unchanged wake starts no model process');
{
  const s = await scenario(); await s.second();
  assert.deepEqual(s.calls, []);
  assert.match((await readFile(join(s.root, '.factory/manager.log'), 'utf8')), /idle baseline recorded[\s\S]*nothing workable or changed/);
}

testCase('an empty loop board starts no bookkeeping AI and its sweep never sees another workflow');
{
  const program = String.raw`
import contextlib, importlib.util, json, pathlib, sys, tempfile
repo=pathlib.Path(sys.argv[1]); spec=importlib.util.spec_from_file_location('consumer',repo/'factory/consumer.py')
c=importlib.util.module_from_spec(spec); spec.loader.exec_module(c); root=pathlib.Path(tempfile.mkdtemp())
c.shared_root=lambda _:root; source=root/'source'; gate=source/c.MANIFEST['source_directory']/c.MANIFEST['launch_gates']['archon-loop']; gate.parent.mkdir(parents=True); gate.write_text('//')
(root/c.TRIGGER).parent.mkdir(); (root/c.TRIGGER).write_text(json.dumps({'binding':{'launch':{'workflowName':'archon-loop','inputs':{}},'capacity':1}})); (root/c.SCHEDULE).write_text('{}')
runs=[{'id':'loop','workflow_name':'archon-loop','status':'completed'},{'id':'manager','workflow_name':'archon-manager','status':'running'}]
c.native_json=lambda *a,**k:{'runs':runs}; seen=[]
c.sweep_stuck=lambda r,s,so,items,w: seen.extend(x['workflow_name'] for x in items) or set(); c.sweep_silent=lambda *a,**k:set()
c.execute=lambda *a,**k:type('R',(),{'returncode':0,'stdout':json.dumps({'workable':[],'claims':[],'ended':[],'updated':''}),'stderr':''})()
lines=[]; launched=c.launch_decision(root,{'bun':'bun'},source,lines.append)
print(json.dumps({'launched':launched,'seen':seen,'log':''.join(lines)}))
`;
  const answer = spawnSync('python3', ['-c', program, process.cwd()], { encoding: 'utf8' });
  assert.equal(answer.status, 0, answer.stderr);
  const result = JSON.parse(answer.stdout.trim());
  assert.equal(result.launched, false);
  assert.deepEqual(result.seen, ['archon-loop']);
}

testCase('newly workable work starts exactly one foreground manager with detach removed');
{
  const s = await scenario({ board: { workable: ['issue:7'], claims: [], updated: 'now' } }); await s.second();
  assert.equal(s.calls.length, 1);
  assert(s.calls[0].includes('archon-manager'));
  assert(!s.calls[0].includes('--detach') && !s.calls[0].includes('--json'));
}

testCase('a relevant repository state change starts exactly one manager');
{
  const s = await scenario({ head: 'B' }); await s.second();
  assert.equal(s.calls.length, 1);
}

testCase('the nightly ordinary check runs once without a model and does not mark the weekly judgment done');
{
  const s = await scenario();
  const statePath = join(s.root, MANAGER_STATE), state = JSON.parse(await readFile(statePath, 'utf8'));
  state.lastNightly = 0; state.lastWeekly = NOW; await writeFile(statePath, JSON.stringify(state));
  await s.second(); await s.second();
  assert.deepEqual(s.calls, [['python3', 'harness/ci.py']]);
  const after = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(after.lastWeekly, NOW);
}

testCase('ordinary state changes never postpone the nightly scripted check');
{
  const s = await scenario({ head: 'B' });
  const statePath = join(s.root, MANAGER_STATE), state = JSON.parse(await readFile(statePath, 'utf8'));
  state.lastNightly = 1; state.lastWeekly = NOW; await writeFile(statePath, JSON.stringify(state));
  await s.second();
  const after = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(after.lastNightly, 1);
}

testCase('the weekly judgment check starts once when due, then its completed identity suppresses a duplicate');
{
  const s = await scenario();
  const statePath = join(s.root, MANAGER_STATE), state = JSON.parse(await readFile(statePath, 'utf8'));
  state.lastWeekly = 0; state.lastNightly = NOW; await writeFile(statePath, JSON.stringify(state));
  await s.second(); await s.second();
  assert.equal(s.calls.filter(call => call.includes('archon-manager')).length, 1);
}

testCase('active factory work still gets manager attention while an active manager prevents overlap');
{
  const active = await scenario({ active: [{ id: 'r1', workflow: 'archon-loop', status: 'running' }] }); await active.second();
  assert.equal(active.calls.length, 1);
  const manager = await scenario({ active: [{ id: 'm1', workflow: 'archon-manager', status: 'running' }] }); await manager.second();
  assert.deepEqual(manager.calls, []);
}

testCase('an idle baseline does not suppress required pull request and release progress');
{
  const s = await scenario({ pullRequests: [{ number: 9, head: 'B', checks: [] }] }); await s.second();
  assert.equal(s.calls.length, 1);
}

testCase('a failed manager advances no fingerprint or due time, so the next timer retries it');
{
  const s = await scenario({ head: 'B' }, true);
  const before = JSON.parse(await readFile(join(s.root, MANAGER_STATE), 'utf8'));
  await s.second(); await s.second();
  assert.equal(s.calls.filter(call => call.includes('archon-manager')).length, 2);
  const state = JSON.parse(await readFile(join(s.root, MANAGER_STATE), 'utf8'));
  assert.equal(state.lastResult, 'no-op');
  assert.equal(state.lastWeekly, NOW);
  assert.equal(state.fingerprint, before.fingerprint);
}

testCase('two concurrent gate invocations admit only one foreground manager');
{
  const root = await mkdtemp(join(tmpdir(), 'forge-manager-concurrent-'));
  await mkdir(join(root, '.factory'), { recursive: true });
  await fireManagerGate([], { root, now: () => NOW, snapshot: async () => base, run: async () => ({ stdout: '' }), ...lockDependency });
  const calls = []; let release;
  const held = new Promise(resolve => { release = resolve; });
  const D = { root, now: () => NOW, snapshot: async () => ({ ...base, head: 'B' }), run: async (command, args) => {
    calls.push([command, ...args]); if (args.includes('archon-manager')) await held; return { stdout: '' };
  }, ...lockDependency };
  const first = fireManagerGate([], D);
  while (!calls.some(call => call.includes('archon-manager'))) await new Promise(resolve => setTimeout(resolve, 5));
  const second = fireManagerGate([], D);
  await second; release(); await first;
  assert.equal(calls.filter(call => call.includes('archon-manager')).length, 1);
}

testCase('only the distinct flock contention code is a no-op; operational errors surface and non-Linux is refused');
{
  const root = await mkdtemp(join(tmpdir(), 'forge-manager-flock-'));
  const fake = (code, error = '') => () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    queueMicrotask(() => { if (error) child.stderr.write(error); child.emit('close', code); });
    return child;
  };
  assert.equal(await acquireProjectLock(root, { platform: 'linux', spawn: fake(75) }), null);
  await assert.rejects(acquireProjectLock(root, { platform: 'linux', spawn: fake(66, 'permission denied') }), /permission denied/);
  await assert.rejects(acquireProjectLock(root, { platform: 'win32' }), /requires Linux flock/);
}

testCase('manager gate file failures go through the shared fault-injection seam and surface');
{
  const root = await mkdtemp(join(tmpdir(), 'forge-manager-file-fault-'));
  const original = files.readFile;
  files.readFile = async () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); };
  try {
    await assert.rejects(fireManagerGate([], { root, ...lockDependency }), /permission denied/);
  } finally { files.readFile = original; }
}

testCase('an unreadable manager state fails closed before any model process');
{
  const root = await mkdtemp(join(tmpdir(), 'forge-manager-state-denied-'));
  await mkdir(join(root, '.factory'), { recursive: true });
  const original = files.readFile, calls = [];
  files.readFile = async (path, ...args) => {
    if (String(path).replaceAll('\\', '/').endsWith(MANAGER_STATE)) throw Object.assign(new Error('state permission denied'), { code: 'EACCES' });
    return original(path, ...args);
  };
  try {
    await assert.rejects(fireManagerGate([], { root, acquireLock: testLock,
      snapshot: async () => { calls.push('snapshot'); return { ...base, head: 'B' }; },
      run: async () => { calls.push('model'); return { stdout: '' }; } }), /state permission denied/);
  } finally { files.readFile = original; }
  assert.deepEqual(calls, []);
}

testCase('a corrupt manager state fails closed before any model process');
{
  const root = await mkdtemp(join(tmpdir(), 'forge-manager-state-corrupt-'));
  await mkdir(join(root, '.factory'), { recursive: true });
  await writeFile(join(root, MANAGER_STATE), '{not json');
  const calls = [];
  await assert.rejects(fireManagerGate([], { root, acquireLock: testLock,
    snapshot: async () => { calls.push('snapshot'); return { ...base, head: 'B' }; },
    run: async () => { calls.push('model'); return { stdout: '' }; } }), /state is damaged/);
  assert.deepEqual(calls, []);
}

testCase('the manager receives one compact current summary, never caller history, under the hard context cap');
{
  const huge = { ...base,
    pullRequests: Array.from({ length: 100 }, (_, i) => ({ number: i, head: 'x'.repeat(100), checks: Array(20).fill('y'.repeat(100)) })),
    releaseRefs: Array(50).fill('r'.repeat(100)), active: [{ id: 'hung-1', workflow: 'archon-loop', status: 'running', started: 'now' }],
    files: { test: 'digest' }, tools: { bun: '1', gh: '2' } };
  const text = managerContext(huge, 'changed');
  assert(text.length <= MANAGER_CONTEXT_LIMIT);
  assert.match(text, /Do not replay old issue, run, or log history/);
  const parsed = JSON.parse(text);
  for (const category of ['board', 'pullRequests', 'releaseRefs', 'active', 'files', 'tools']) assert(category in parsed.current, category);
  assert.equal(parsed.current.active.items[0].id, 'hung-1');
}

testCase('the deterministic probes cap run, pull request and candidate history before fingerprinting');
{
  const root = await mkdtemp(join(tmpdir(), 'forge-manager-snapshot-'));
  await mkdir(join(root, '.factory'), { recursive: true });
  await writeFile(join(root, '.factory/consumer.json'), JSON.stringify({ source: '/pin', revision: 'abc', bun: 'bun' }));
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === 'factory/consumer.py') return { stdout: JSON.stringify({ runs: [] }) };
    if (command === 'bun' && args[0] !== '--version') return { stdout: JSON.stringify({ workable: [], claims: [], updated: '' }) };
    if (command === 'gh' && args[0] === 'pr') return { stdout: '[]' };
    if (command === 'git' && args[0] === 'ls-remote') return { stdout: Array.from({ length: 60 }, (_, i) => `${i} refs/heads/candidate/${i}`).join('\n') };
    if (command === 'git') return { stdout: 'HEAD\n' };
    return { stdout: 'tool 1\n' };
  };
  const snapshot = await collectManagerSnapshot(root, [], { run, python: 'python3' });
  assert(calls.some(call => call.join(' ').includes('factory/consumer.py runs --limit 100 --json')));
  assert(calls.some(call => call.join(' ').includes('gh pr list --state open --limit 100')));
  assert.equal(snapshot.releaseRefs.length, 50);
}

testCase('a completed foreground manager alone earns the new fingerprint and weekly timestamp');
{
  const s = await scenario({ head: 'B' }); await s.second();
  const state = JSON.parse(await readFile(join(s.root, MANAGER_STATE), 'utf8'));
  assert.equal(state.lastResult, 'completed');
  assert.equal(state.lastWeekly, NOW);
}
