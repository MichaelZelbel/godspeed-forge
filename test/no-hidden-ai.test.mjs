// No hidden AI (the Forge 0.4.0, D-466): the owner's rule is "scripts that are just not AI, and AI only for cases
// where we actually need it". This reads every file the Forge ships and fails when Claude, Codex, an Archon workflow,
// Godspeed's model or an AI's web address (an OpenRouter model included) can be started anywhere outside the list below, each with its job. A file
// on the list that no longer starts anything fails too, so the list stays the true list. It also fails when a unit
// starts another unit when it ends, when a workflow is switched back on, or when a part the release took away is back.
// test cases: 5
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testCase } from './cases.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// Every AI start the Forge has, and what it is for. Nothing else may start one.
export const ALLOWED = {
  'factory/consumer.py': 'Cole Medin\'s factory: its five-minute look starts a lap only for an approved item that is ready to build (the launch gate), and starts the workflow the owner names',
  'lib/factory-control.mjs': 'the owner\'s "run one lap" from the chat, through the same launch gate',
  'driver/factory-gate.py': "the Forge's plain check before Cole Medin's five-minute look: it starts nothing itself and stops a lap when GitHub cannot be read, after a mere comment, or with the hidden tests",
  'lib/factory-setup.mjs': 'setup, started by the owner from the chat: one run of the owner\'s coding assistant that writes the factory\'s files',
  'lib/holdout.mjs': 'the hidden tests: one Codex run per frozen release candidate, never per lap and never twice on one commit',
  'driver/steps/release/staging.mjs': 'the stage step\'s check of a staged release: one one-word request through Godspeed\'s own model connection, to prove the add-ons still reach their AI (off for a new owner)',
};

// The shapes an AI start takes in this code.
const STARTS = [
  ['Claude in print mode', /['"`]claude['"`]\s*,\s*\[\s*['"`](?:-p|--print)['"`]|\bclaude\s+(?:-p|--print)\b/],
  ['codex exec', /['"`]codex['"`]\s*,\s*\[\s*['"`]exec['"`]|\bcodex\s+exec\b|\[\s*['"`]exec['"`]\s*,/],
  ['an Archon workflow run', /["'`]workflow["'`]\s*,\s*(?:action\b|["'`](?:run|resume|approve)["'`])|workflowName|consumer\.py['"`]\s*,\s*['"`](?:run|resume)['"`]|consumer\.py\s+(?:run|resume|schedule\s+fire)\b|cli\.ts['"`]?[^\n]*\bworkflow\s+(?:run|resume)\b/],
  ['a request to Godspeed\'s model', /\bMODEL_REQUEST\b|\/bin\/godspeed-model\b/],
  ['an AI\'s web address (Anthropic, OpenAI, OpenRouter)', /api\.(?:anthropic|openai)\.com|openrouter\.ai|\/v1\/messages\b|chat\/completions/],
];

// What the Forge ships: the add-on, the driver and the factory's files (tests and test scenarios are not shipped).
const SHIPPED_ROOTS = ['bin', 'lib', 'driver', 'factory', 'assistant-plugin', '.factory', '.github', 'install.sh'];
const CODE = /\.(?:mjs|cjs|js|ts|py|sh|ya?ml|service|timer|conf|path|json)$/;
function shippedFiles() {
  const out = [];
  const walk = rel => {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) return;
    const st = fs.statSync(abs);
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(abs)) {
        if (name === 'test' || name === 'node_modules') continue;
        walk(path.posix.join(rel, name));
      }
    } else if (CODE.test(rel) || rel === 'install.sh') out.push(rel);
  };
  for (const r of SHIPPED_ROOTS) walk(r);
  return out.sort();
}
// The file without its comment lines: a comment that tells why a start went away is not a start.
const codeOf = text => text.split('\n').filter(line => !/^\s*(?:\/\/|#|\*|\/\*)/.test(line)).join('\n');
const startsIn = text => STARTS.filter(([, re]) => re.test(codeOf(text))).map(([name]) => name);

testCase('nothing outside the list can start Claude, Codex, an Archon workflow, Godspeed\'s model or an AI\'s web address');
{
  const files = shippedFiles();
  assert.ok(files.length > 60, `the shipped files were found (${files.length})`);
  const found = {};
  for (const rel of files) {
    const hits = startsIn(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    if (hits.length) found[rel] = hits;
  }
  const outside = Object.keys(found).filter(rel => !(rel in ALLOWED));
  assert.deepEqual(outside.map(rel => `${rel}: ${found[rel].join(', ')}`), [], 'an AI start outside the list: give it a job on the list, or take it away');
  const stale = Object.keys(ALLOWED).filter(rel => !(rel in found));
  assert.deepEqual(stale, [], 'a file on the list starts no AI any more: take it off the list');
}

testCase('the scan sees each shape of a start, and a comment about one is not one');
{
  const seen = [
    "spawn('claude', ['-p', prompt])", 'claude -p "do it"', "['codex', ['exec', prompt]]", 'codex exec -',
    "args = ['exec', '--ephemeral']", 'native = ["workflow", action, "--cwd"]', '"workflowName": "archon-manager"',
    "['factory/consumer.py', 'run', 'archon-loop']", 'python3 factory/consumer.py schedule fire',
    'bun packages/cli/src/cli.ts workflow run archon-loop', 'printf %s "$MODEL_REQUEST" | $m', 'c=/usr/local/bin/godspeed-model',
    "fetch('https://api.anthropic.com/v1/messages')", "fetch('https://api.openai.com/v1/chat/completions')", "const base = 'https://openrouter.ai/api/v1'",
  ];
  for (const line of seen) assert.ok(startsIn(line).length, `not seen: ${line}`);
  for (const line of ['// codex exec was here until 0.4.0', '# claude -p ran from this timer', '  * workflowName archon-manager', 'codex login status', 'claude auth status', 'gh workflow run scenarios.yml', "run('systemctl', ['start', 'x'])"]) {
    assert.deepEqual(startsIn(line), [], `seen where there is none: ${line}`);
  }
}

testCase('no unit starts another when it ends, and nothing switches a workflow or a retired timer back on');
{
  const files = shippedFiles();
  const bad = [];
  for (const rel of files) {
    const text = codeOf(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    if (/^\s*(?:OnSuccess|OnFailure)\s*=/m.test(text) || /['"`]OnSuccess=|['"`]OnFailure=/.test(text)) bad.push(`${rel}: a unit that starts another when it ends`);
    if (/\bworkflow\s+enable\b|['"`]workflow['"`]\s*,\s*['"`]enable['"`]|\/actions\/workflows\/[^\s'"`]*\/enable\b/.test(text)) bad.push(`${rel}: switches a GitHub workflow back on`);
    if (/['"`](?:enable|start|restart)['"`][^\n]*(?:factory-deadman|factory-driver-keeper|factory-driver-repair|factory-driver-rollback|factory-watch|factory-act-|factory-helper-|auto-plan|test-machine|KEEP_UNIT|watch-keep)/.test(text)) bad.push(`${rel}: starts a retired unit`);
  }
  assert.deepEqual(bad, []);
  // every timer the Forge sets up, each a plain job; the hourly one that set the watching page up again and restarted
  // what it found stopped (godspeed-forge-watch-keep, before 0.4.0) is not among them
  const TIMERS = {
    'driver/units/factory-driver.timer': "the driver's plain round every five minutes",
    'lib/install/inbox-units.mjs': "reads the owner's requests from the chat once a minute, plain code",
    'factory/consumer.py': "the factory's trigger: the launch gate starts a lap only for an approved item that is ready to build",
  };
  const timers = files.filter(rel => /(?:OnCalendar|OnUnitActiveSec|OnBootSec|OnActiveSec|OnStartupSec)=/.test(codeOf(fs.readFileSync(path.join(ROOT, rel), 'utf8')))).sort();
  assert.deepEqual(timers, Object.keys(TIMERS).sort(), 'a timer that is not on the list: say what plain job it does, or take it away');
  // the driver's own two units: a timer and the plain round it starts, nothing else
  const units = fs.readdirSync(path.join(ROOT, 'driver', 'units')).sort();
  assert.deepEqual(units, ['factory-driver.service', 'factory-driver.timer']);
  const timer = fs.readFileSync(path.join(ROOT, 'driver', 'units', 'factory-driver.timer'), 'utf8');
  assert.ok(!/^Unit=/m.test(timer) || /^Unit=factory-driver\.service$/m.test(timer), 'the timer starts its own service and nothing else');
  const service = fs.readFileSync(path.join(ROOT, 'driver', 'units', 'factory-driver.service'), 'utf8');
  assert.equal((service.match(/^ExecStart=/gm) || []).length, 1, 'one command: the round');
  assert.match(service, /^ExecStart=.*\/driver\.mjs --settings-dir /m);
}

testCase('the GitHub workflows the Forge ships run on a pull request or a comment, never on a timer, and start no AI');
{
  const dir = path.join(ROOT, '.github', 'workflows');
  for (const name of fs.readdirSync(dir).filter(n => /\.ya?ml$/.test(n))) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.doesNotMatch(text, /^\s*schedule\s*:/m, `${name} runs on a timer`);
    assert.deepEqual(startsIn(text), [], `${name} starts an AI`);
  }
  assert.ok(!fs.existsSync(path.join(dir, 'drill.yml')), 'the standstill drill is gone');
}

testCase('the parts 0.4.0 took away are gone: the helpers and their ladder, the acting runs, the keeper, the dead-man, the outside watcher, the plan, question and test-machine steps');
{
  const gone = [
    'driver/ai.mjs', 'driver/act.mjs', 'driver/onduty.mjs', 'driver/briefs', 'driver/ladder.mjs', 'driver/obstacles.mjs', 'driver/inventory.mjs',
    'driver/world.mjs', 'driver/duties.mjs', 'driver/causes.mjs', 'driver/rescues.mjs', 'driver/facts.mjs', 'driver/gate.mjs', 'driver/journal.mjs',
    'driver/progress.mjs', 'driver/standstill.mjs', 'driver/clockpage.mjs', 'driver/pause.mjs', 'driver/owner-guard.mjs', 'driver/housekeeping.mjs',
    'driver/keeper.mjs', 'driver/deadman', 'driver/watcher', 'driver/release-driver',
    'driver/units/factory-deadman.service', 'driver/units/factory-deadman.timer', 'driver/units/factory-driver-keeper.service',
    'driver/units/factory-driver-keeper.conf', 'driver/units/factory-driver-repair.service', 'driver/units/factory-driver-rollback.service',
    'driver/steps/plan.mjs', 'driver/steps/release/auto-plan.mjs', 'driver/steps/questions.mjs', 'driver/steps/question-check.mjs',
    'driver/steps/questions/accountant.mjs', 'driver/steps/questions/pager.mjs', 'driver/steps/questions/factory-owner-questions.mjs',
    'driver/steps/test-machine.mjs', 'driver/steps/test-machine', 'driver/steps/owner/agent.mjs', 'lib/owner/questions.mjs',
    'scripts/drill-standstill.sh', 'scripts/drill-standstill-fast.mjs', '.github/workflows/drill.yml',
  ];
  assert.deepEqual(gone.filter(rel => fs.existsSync(path.join(ROOT, rel))), []);
  // the settings name no AI: no models, no budget of acting runs, no helpers, no coding assistant for the driver
  const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'driver', 'settings.example.json'), 'utf8'));
  const text = JSON.stringify(example);
  for (const key of ['"ai"', '"budget"', '"act_runs_per_day"', '"FD_MAX_HELPERS"', '"models"', '"agent"', '"watch_repo"', '"keeper_dir"', '"deadman_state_dir"', '"spool_dir"']) {
    assert.ok(!text.includes(key), `the example settings still name ${key}`);
  }
}
