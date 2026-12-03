// `godspeed-forge holdout verify|write` (lib/holdout.mjs): the hidden scenarios run on Codex, in their own process, and the
// caller gets only the report. The codex program is a stand-in: nothing here starts a real AI or reaches the network.
// test cases: 10
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { testCase } from './cases.mjs';
import { ALREADY_RAN_EXIT, LIMIT_EXIT, SETUP_FAILURE_RULE, findInstructions, parseArgs, promptFor, runCodex, runHoldoutCommand, withholdTitles } from '../lib/holdout.mjs';

const tmp = await mkdtemp(path.join(tmpdir(), 'forge-holdout-'));
const write = (name, text) => { const file = path.join(tmp, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
const SCENARIOS = write('holdouts/HOLDOUT.md', '# Scenarios\n\n## H-01 A shared link stops working after it is revoked\nSteps: secret steps.\n\n## H-02 Short\nSteps.\n');
const INSTRUCTIONS = write('agents/holdout-verifier.md', 'You are the holdout verifier. Report one line per scenario.\n');
const WRITER = write('agents/holdout-writer.md', 'You are the holdout writer.\n');
const capture = () => { const c = { out: [], err: [] }; c.say = s => c.out.push(s); c.warn = s => c.err.push(s); return c; };
const SHA = 'a'.repeat(40);
// Every call gets its own once-per-commit ledger unless the test names one.
let ledgers = 0;
const runCommand = (argv, opts) => runHoldoutCommand(argv, { ...opts, env: { FORGE_HOLDOUT_LEDGER: path.join(tmp, `ledger-${ledgers++}.json`), ...opts.env } });
const base = ['verify', '--commit', SHA, '--scenarios', SCENARIOS, '--brief', 'Target: /work/checkout. Scope: all.', '--instructions', INSTRUCTIONS];

testCase('the command takes verify or write, the scenario file and a brief, and nothing else');
{
  assert.equal(parseArgs(base).role, 'verify');
  assert.equal(parseArgs(['write', '--scenarios', 'a', '--brief-file', 'b']).briefFile, 'b');
  for (const bad of [[], ['run'], ['verify'], ['verify', '--scenarios', 'a', '--brief', 'x'], ['verify', '--commit', 'abc123', '--scenarios', 'a', '--brief', 'x'], ['verify', '--scenarios', 'a'], ['verify', '--scenarios'], ['verify', '--scenarios', 'a', '--brief', 'x', '--model']]) assert.throws(() => parseArgs(bad), /Usage/, bad.join(' '));
}

testCase('the agent instructions come from --instructions, else from the run\'s artifacts folder, else the command says what is missing');
{
  assert.equal(findInstructions('verify', { instructions: INSTRUCTIONS }, {}), INSTRUCTIONS);
  assert.equal(findInstructions('write', {}, { ARTIFACTS_DIR: path.join(tmp) }), WRITER);
  assert.throws(() => findInstructions('verify', {}, {}), /instructions were not found/);
  const prompt = promptFor('INSTR', '/h/HOLDOUT.md', 'Target: /x');
  assert.match(prompt, /^INSTR\n\n## Dispatch[\s\S]*Scenarios: \/h\/HOLDOUT\.md[\s\S]*Target: \/x/);
}

testCase('a report line that quotes a scenario title is withheld, the other lines pass; a short title only as a whole field');
{
  const report = 'H-01 | FAIL | the link A shared link stops working after it is revoked still opens | evidence: /e\nH-02 | PASS | a user sees the page | evidence: /e';
  const { text, withheld } = withholdTitles(report, fs.readFileSync(SCENARIOS, 'utf8'));
  assert.equal(withheld, 1);
  assert.equal(text, 'H-02 | PASS | a user sees the page | evidence: /e');
  assert.equal(withholdTitles('H-02 | PASS | a short wait, then the page', fs.readFileSync(SCENARIOS, 'utf8')).withheld, 0);
}

testCase('a run: codex is started once with the instructions and the dispatch on its stdin, the chosen model, and only the report is printed');
{
  const c = capture(); const calls = [];
  const run = async options => { calls.push(options); return { code: 0, last: 'H-01 | PASS | it works | evidence: /e | pre-existing: none\nSkipped: H-02', stderr: '' }; };
  const code = await runCommand([...base, '--model', 'gpt-test', '--cwd', '/work/checkout'], { env: {}, out: c.say, err: c.warn, run });
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, 'codex');
  assert.equal(calls[0].model, 'gpt-test');
  assert.equal(calls[0].cwd, '/work/checkout');
  assert.ok(calls[0].prompt.includes(SETUP_FAILURE_RULE) && calls[0].prompt.includes(`Commit: ${SHA}`), 'the verifier stops at the first shared-setup failure');
  assert.match(calls[0].prompt, /You are the holdout verifier\.[\s\S]*Scenarios: .*HOLDOUT\.md[\s\S]*Scope: all\./);
  assert.doesNotMatch(calls[0].prompt, /secret steps/, 'the scenario text is not in the prompt: the Codex process reads the file itself');
  assert.deepEqual(c.out, ['H-01 | PASS | it works | evidence: /e | pre-existing: none\nSkipped: H-02']);
  // the model and the program can come from the environment; Claude is never an option
  const e = capture();
  await runCommand(base, { env: { FORGE_HOLDOUT_MODEL: 'from-env', FORGE_CODEX_BIN: '/opt/codex' }, out: e.say, err: e.warn, run });
  assert.equal(calls[1].model, 'from-env');
  assert.equal(calls[1].bin, '/opt/codex');
  assert.doesNotMatch(fs.readFileSync(new URL('../lib/holdout.mjs', import.meta.url), 'utf8'), /spawn\w*\([^)]*claude/i);
}

testCase('when Codex reports its usage limit the scenarios are not run, the exit code says so, and nothing falls back to Claude');
{
  const c = capture(); let calls = 0;
  const run = async () => { calls += 1; return { code: 1, last: '', stderr: "ERROR: You've hit your usage limit. Try again at 3:05 PM." }; };
  assert.equal(await runCommand(base, { env: {}, out: c.say, err: c.warn, run }), LIMIT_EXIT);
  assert.equal(calls, 1);
  assert.deepEqual(c.out, []);
  assert.match(c.err.join('\n'), /not run, never as passed/);
  const d = capture();
  assert.equal(await runCommand(base, { env: {}, out: d.say, err: d.warn, run: async () => ({ code: 1, last: '', stderr: 'boom' }) }), 1);
  const f = capture();
  assert.equal(await runCommand(['verify', '--scenarios', path.join(tmp, 'missing.md'), '--brief', 'x', '--instructions', INSTRUCTIONS], { env: {}, out: f.say, err: f.warn, run }), 1);
  assert.equal(await runCommand(['nonsense'], { env: {}, out: f.say, err: f.warn, run }), 1);
}

testCase('runCodex starts `codex exec` with the prompt on stdin and reads the final answer from the file codex was told to write');
{
  let seen;
  const spawnFn = (bin, args) => {
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
    let input = ''; child.stdin = new PassThrough(); child.stdin.on('data', d => { input += d; });
    seen = { bin, args, get input() { return input; } };
    child.stdin.on('end', () => { fs.writeFileSync(args[args.indexOf('-o') + 1], 'H-01 | PASS | fine'); child.emit('close', 0); });
    return child;
  };
  const result = await runCodex({ bin: 'codex', model: 'm1', cwd: tmp, prompt: 'PROMPT', timeoutMs: 5000, spawnFn });
  assert.equal(result.last, 'H-01 | PASS | fine');
  assert.equal(seen.input, 'PROMPT');
  assert.deepEqual(seen.args.slice(0, 2), ['exec', '--ephemeral']);
  assert.equal(seen.args[seen.args.indexOf('-m') + 1], 'm1');
  assert.equal(seen.args.at(-1), '-');
  const none = await runCodex({ bin: 'codex', cwd: tmp, prompt: 'P', timeoutMs: 5000, spawnFn: (b, a) => { seen = { args: a }; return spawnFn(b, a); } });
  assert.equal(seen.args.includes('-m'), false, 'no model named: Codex uses its own default');
  assert.equal(none.code, 0);
}

testCase('titles the writer added during the run, a title in a failure message, and a report with every line withheld never reach the caller');
{
  const own = write('holdouts/own/HOLDOUT.md', '## H-01 An old scenario title here\nSteps.\n');
  const args = ['write', '--scenarios', own, '--brief', 'why', '--instructions', INSTRUCTIONS];
  const added = async () => { fs.appendFileSync(own, '\n## H-02 A brand new scenario the writer made\nSteps.\n'); return { code: 0, last: 'H-01 | WRITTEN | ok\nH-02 | WRITTEN | A brand new scenario the writer made', stderr: '' }; };
  const c = capture();
  assert.equal(await runCommand(args, { env: {}, out: c.say, err: c.warn, run: added }), 0);
  assert.deepEqual(c.out, ['H-01 | WRITTEN | ok'], 'the title the writer just added is withheld too');
  const failed = capture();
  assert.equal(await runCommand(args, { env: {}, out: failed.say, err: failed.warn, run: async () => ({ code: 1, last: '', stderr: 'crashed\nreading: An old scenario title here' }) }), 1);
  assert.doesNotMatch(failed.err.join('\n'), /old scenario title/i);
  const all = capture();
  assert.equal(await runCommand(args, { env: {}, out: all.say, err: all.warn, run: async () => ({ code: 0, last: 'An old scenario title here', stderr: '' }) }), 1);
  assert.deepEqual(all.out, []);
  assert.match(all.err.join('\n'), /no usable report/);
}

testCase('short titles are withheld too, and a scenario file the run removed still has its earlier titles withheld');
{
  const short = write('holdouts/short/HOLDOUT.md', '## H-01 Sign in\nSteps.\n');
  const args = ['verify', '--commit', SHA, '--scenarios', short, '--brief', 'x', '--instructions', INSTRUCTIONS];
  const c = capture();
  assert.equal(await runCommand(args, { env: {}, out: c.say, err: c.warn, run: async () => { fs.rmSync(short); return { code: 0, last: 'H-01 | FAIL | Sign in is broken\nH-01 | FAIL | the page shows an error', stderr: '' }; } }), 0);
  assert.deepEqual(c.out, ['H-01 | FAIL | the page shows an error']);
}
{
  const odd = '## H-03 Sign in ##\n## H-04 Two   spaces here\n';
  assert.equal(withholdTitles('H-03 | FAIL | sign in', odd).withheld, 1, 'a closing heading marker is not part of the title');
  assert.equal(withholdTitles('H-04 | FAIL | two spaces here', odd).withheld, 1, 'runs of spaces are one space');
  const login = '## H-05 Login\n';
  assert.equal(withholdTitles('H-05 | FAIL | Login | evidence: /e', login).withheld, 1, 'a short title as a whole field is withheld');
  assert.equal(withholdTitles('H-05 | FAIL | the login page shows an error', login).withheld, 0, 'a short title inside a sentence is not');
}

testCase('hidden scenarios run once per commit: a second verify of the same scenarios on the same commit is refused (exit 4) and Codex is not started again');
{
  const ledger = path.join(tmp, 'once.json'); let started = 0;
  const run = async () => { started += 1; return { code: 0, last: 'H-02 | PASS | ok', stderr: '' }; };
  const first = capture(), second = capture(), other = capture();
  assert.equal(await runHoldoutCommand(base, { env: { FORGE_HOLDOUT_LEDGER: ledger }, out: first.say, err: first.warn, run }), 0);
  assert.equal(await runHoldoutCommand(base, { env: { FORGE_HOLDOUT_LEDGER: ledger }, out: second.say, err: second.warn, run }), ALREADY_RAN_EXIT);
  assert.equal(ALREADY_RAN_EXIT, 4);
  assert.equal(started, 1, 'the second verify never started Codex');
  assert.match(second.err.join(' '), /already ran on commit a{40} at \d{4}-/);
  // another commit is a new candidate; the writer is never limited
  const next = ['verify', '--commit', 'b'.repeat(40), ...base.slice(3)];
  assert.equal(await runHoldoutCommand(next, { env: { FORGE_HOLDOUT_LEDGER: ledger }, out: other.say, err: other.warn, run }), 0);
  const w = ['write', '--scenarios', SCENARIOS, '--brief', 'why', '--instructions', WRITER];
  assert.equal(await runHoldoutCommand(w, { env: { FORGE_HOLDOUT_LEDGER: ledger }, out: other.say, err: other.warn, run }), 0);
  assert.equal(await runHoldoutCommand(w, { env: { FORGE_HOLDOUT_LEDGER: ledger }, out: other.say, err: other.warn, run }), 0);
  assert.equal(started, 4);
}

testCase('a verify that could not run (Codex limit) does not use up the commit');
{
  const ledger = path.join(tmp, 'limit.json');
  const limited = async () => ({ code: 1, last: '', stderr: 'You have hit your usage limit' });
  const ok = async () => ({ code: 0, last: 'H-02 | PASS | ok', stderr: '' });
  assert.equal(await runHoldoutCommand(base, { env: { FORGE_HOLDOUT_LEDGER: ledger }, out() {}, err() {}, run: limited }), LIMIT_EXIT);
  assert.equal(await runHoldoutCommand(base, { env: { FORGE_HOLDOUT_LEDGER: ledger }, out() {}, err() {}, run: ok }), 0);
}

await rm(tmp, { recursive: true, force: true });
