// `godspeed-forge holdout verify|write`: runs the holdout verifier or writer on Codex, for a factory that runs on Codex.
//
// WHY. Archon's manager names the two holdout agents inline, and Codex cannot run inline agents. A Codex manager
// therefore improvised: it started `claude -p` itself, with no model, and the hidden tests ran on Claude Opus. This
// command is the supported way: it starts one separate `codex exec` that carries the agent's own instructions, the
// scenarios stay in that process, and the manager gets back only the report lines.
//
// THE FENCE. The Claude Code hook that keeps other agents out of the scenarios cannot run under Codex. What this
// command keeps is the reading: the scenarios are read only by the process it starts, and any report line that
// quotes a scenario's title is withheld before the manager sees it. The scenario file itself belongs outside the
// repository, readable only by the factory's user.
//
// It never starts Claude. When Codex reports its usage limit it says so and exits with LIMIT_EXIT, so the caller
// can report the scenarios as not run (never a pass); the owner decides whether Claude may stand in.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
// The words a coding assistant ends with when the plan's allowance is used up for now (Claude, Codex, OpenRouter):
// such a run is not a verdict on the scenarios, it is said as the limit (LIMIT_EXIT).
const LIMIT_TEXTS = [
  /claude ai usage limit reached/i, /you've hit your (?:usage )?limit/i, /\b(?:5-hour|weekly|session|daily|opus|sonnet) limit\b/i,
  /rate_limit_error/i, /overloaded_error/i, /\b529\b/, /too many requests/i, /rate[- ]limit(?:ed)?/i,
  /free-models-per-day/i, /temporarily rate-limited upstream/i, /insufficient credits/i, /requires more credits/i, /credit balance is too low/i,
  /\b(?:429|quota|usage limit|limit reached|exceeded your|insufficient_quota|plan limit)\b/i,
];
export const exhausted = text => LIMIT_TEXTS.some(re => re.test(String(text || '')));

export const ROLES = { verify: 'holdout-verifier', write: 'holdout-writer' };
export const LIMIT_EXIT = 3;
// The same scenarios on the same commit run once: a second verify is refused with this code.
export const ALREADY_RAN_EXIT = 4;
export const USAGE = 'Usage: godspeed-forge holdout verify --commit <40-hex sha> --scenarios <file> (--brief <text> | --brief-file <file>) | holdout write --scenarios <file> (--brief <text> | --brief-file <file>) [--instructions <file>] [--model <name>] [--cwd <folder>] [--timeout-minutes <n>]';

export function parseArgs(argv) {
  const [role, ...rest] = argv;
  if (!ROLES[role]) throw new Error(USAGE);
  const opts = { role };
  const names = { '--scenarios': 'scenarios', '--brief': 'brief', '--brief-file': 'briefFile', '--instructions': 'instructions', '--model': 'model', '--cwd': 'cwd', '--timeout-minutes': 'minutes', '--commit': 'commit' };
  for (let i = 0; i < rest.length; i += 2) {
    const key = names[rest[i]];
    if (!key || rest[i + 1] === undefined) throw new Error(USAGE);
    opts[key] = rest[i + 1];
  }
  if (!opts.scenarios || (!opts.brief && !opts.briefFile)) throw new Error(USAGE);
  if (role === 'verify' && !/^[0-9a-f]{40}$/i.test(opts.commit || '')) throw new Error(`holdout verify needs --commit <the full 40-character commit SHA the scenarios run against>.\n${USAGE}`);
  return opts;
}

// Every (scenario file, commit) pair handed to a verifier. A second verify of the same pair is refused.
export const ledgerPath = (env = process.env) => env.FORGE_HOLDOUT_LEDGER || path.join(homedir(), '.archon', 'holdout-verified.json');
const ledgerKey = (scenarios, commit) => { let real = scenarios; try { real = realpathSync(scenarios); } catch { /* read fails later, with its own message */ } return `${real}@${commit.toLowerCase()}`; };
function readLedger(file) { try { const data = JSON.parse(readFileSync(file, 'utf8')); return data && typeof data === 'object' ? data : {}; } catch { return {}; } }
// Check-and-reserve under one lock (a directory is made atomically; a lock older than a minute is a dead process's).
function withLedgerLock(file, fn) {
  const lock = `${file}.lock`;
  mkdirSync(path.dirname(file), { recursive: true });
  for (let tries = 0; ; tries += 1) {
    try { mkdirSync(lock); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - statSync(lock).mtimeMs > 60000) rmSync(lock, { recursive: true, force: true }); } catch { /* gone already */ }
      if (tries > 200) throw new Error('the holdout ledger is locked by another process');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try { return fn(); } finally { rmSync(lock, { recursive: true, force: true }); }
}
function writeLedger(file, data) { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`); }

// The agent's own instructions: --instructions, else the copy Archon's workflow put into this run's artifacts.
export function findInstructions(role, opts, env = process.env) {
  const candidates = [opts.instructions, env.ARTIFACTS_DIR && path.join(env.ARTIFACTS_DIR, 'agents', `${ROLES[role]}.md`)].filter(Boolean);
  const found = candidates.find(file => existsSync(file));
  if (!found) throw new Error(`The ${ROLES[role]} instructions were not found (looked in: ${candidates.join(', ') || 'nowhere: pass --instructions or run inside the manager workflow'}).`);
  return found;
}

export const SETUP_FAILURE_RULE = 'If the shared setup every scenario needs fails (building or starting the app, the browser, a fixture or a login), stop at once and report every remaining scenario INCOMPLETE with that one cause, instead of trying them one by one.';
export const promptFor = (instructions, scenarios, brief, { role, commit } = {}) => `${instructions.trim()}\n\n## Dispatch (from the agent that called you)\n\nScenarios: ${scenarios}\n${commit ? `Commit: ${commit}\n` : ''}\n${brief.trim()}\n${role === 'verify' ? `\n${SETUP_FAILURE_RULE}\n` : ''}`;

// Report lines that quote a scenario's title are withheld. -> { text, withheld }
export function withholdTitles(report, scenarioText) {
  const flat = text => String(text).toLowerCase().replace(/\s+/g, ' ').trim();
  const titles = [...String(scenarioText || '').matchAll(/^##\s+(?:H-\d+[:.\s-]*)?(.+?)\s*$/gm)].map(m => flat(m[1].replace(/\s+#+\s*$/, ''))).filter(t => t.length >= 3);
  const kept = [];
  let withheld = 0;
  for (const line of String(report || '').split(/\r?\n/)) {
    if (titles.some(t => (t.length >= 6 ? flat(line).includes(t) : flat(line).split('|').some(field => field.trim() === t)))) withheld += 1; else kept.push(line);
  }
  return { text: kept.join('\n').trim(), withheld };
}

// Runs codex with the prompt on stdin. -> { code, last, stderr }
export function runCodex({ bin, model, cwd, prompt, timeoutMs, spawnFn = spawn }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'forge-holdout-'));
  const last = path.join(dir, 'last.txt');
  // the folder goes however the run ends: when it cannot start (spawn throws or fails), when it ends, or when it is killed
  const gone = () => rmSync(dir, { recursive: true, force: true });
  const args = ['exec', '--ephemeral', '--skip-git-repo-check', '-s', 'danger-full-access', ...(model ? ['-m', model] : []), '-C', cwd, '-o', last, '-'];
  return new Promise(resolve => {
    let child;
    try { child = spawnFn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] }); } catch (e) { gone(); resolve({ code: 127, last: '', stderr: String(e.message) }); return; }
    let out = '', err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    try {
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
    } catch (e) { clearTimeout(timer); gone(); resolve({ code: 127, last: '', stderr: String(e.message) }); return; }
    child.on('error', e => { clearTimeout(timer); gone(); resolve({ code: 127, last: '', stderr: String(e.message) }); });
    child.on('close', code => {
      clearTimeout(timer);
      let final = '';
      try { final = readFileSync(last, 'utf8'); } catch { /* no answer */ }
      gone();
      resolve({ code: code ?? 1, last: final, stderr: `${err}\n${out}` });
    });
    child.stdin.end(prompt);
  });
}

export async function runHoldoutCommand(argv, { env = process.env, out = s => console.log(s), err = s => console.error(s), run = runCodex } = {}) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { err(e.message); return 1; }
  let prompt, before = '';
  try {
    const brief = opts.brief ?? readFileSync(opts.briefFile, 'utf8');
    prompt = promptFor(readFileSync(findInstructions(opts.role, opts, env), 'utf8'), opts.scenarios, brief, opts);
    before = readFileSync(opts.scenarios, 'utf8');
  } catch (e) { err(`holdout ${opts.role}: ${e.message}`); return 1; }
  // Once per commit: reserve the pair before the run (two at once cannot both start); give it back if nothing ran.
  const file = ledgerPath(env);
  const key = opts.role === 'verify' ? ledgerKey(opts.scenarios, opts.commit) : null;
  if (key) {
    const earlier = withLedgerLock(file, () => {
      const ledger = readLedger(file);
      if (ledger[key]) return ledger[key].at;
      writeLedger(file, { ...ledger, [key]: { at: new Date().toISOString() } });
      return null;
    });
    if (earlier) { err(`holdout verify: these scenarios already ran on commit ${opts.commit.toLowerCase()} at ${earlier}, so they are not run again. Use the earlier result.`); return ALREADY_RAN_EXIT; }
  }
  const release = () => { if (key) withLedgerLock(file, () => { const ledger = readLedger(file); delete ledger[key]; writeLedger(file, ledger); }); };
  const model = opts.model || env.FORGE_HOLDOUT_MODEL || '';
  const result = await run({ bin: env.FORGE_CODEX_BIN || 'codex', model, cwd: opts.cwd || process.cwd(), prompt, timeoutMs: Number(opts.minutes || 120) * 60000 });
  if (result.code === 127 && !result.last.trim()) release();
  if (!result.last.trim() && exhausted(result.stderr)) {
    release();
    err('Codex has reported its usage limit, so the holdout scenarios were not run. Report them as not run, never as passed.');
    return LIMIT_EXIT;
  }
  // titles from before the run and after it (a writer adds scenarios; a file it removed still counts), and a failure message is filtered like a report
  let titles = before;
  try { titles += `
${readFileSync(opts.scenarios, 'utf8')}`; } catch { /* unreadable now: the earlier titles still count */ }
  if (result.code !== 0 || !result.last.trim()) { err(`holdout ${opts.role}: codex ended without an answer (exit ${result.code}).\n${withholdTitles(result.stderr.slice(-500), titles).text}`); return 1; }
  const { text, withheld } = withholdTitles(result.last, titles);
  if (!text) { err(`holdout ${opts.role}: every line of the report quoted a scenario title and was withheld, so there is no usable report. Report the scenarios as not run.`); return 1; }
  out(text);
  if (withheld) err(`${withheld} line(s) of the report quoted a scenario title and were withheld.`);
  return 0;
}
