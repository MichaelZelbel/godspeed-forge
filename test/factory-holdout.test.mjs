// Hidden scenarios run once per release candidate (factory/consumer.py), never per lap and never twice on one commit.
// factory-holdout-check.py drives the real consumer against a throwaway git repository with a stand-in Archon
// CLI; nothing here starts a real AI or reaches the network.
// test cases: 2
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { testCase } from './cases.mjs';

const python = ['python3', 'python'].find(name => spawnSync(name, ['--version']).status === 0);
assert.ok(python, 'python is needed to run the factory consumer');
const checked = spawnSync(python, [new URL('./factory-holdout-check.py', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')], { encoding: 'utf8' });
assert.equal(checked.status, 0, checked.stderr);
const out = JSON.parse(checked.stdout.trim().split('\n').at(-1));

testCase('a lap never gets the holdout input, through every way of launching it (run with --input, run with --input=, a light lap, the schedule trigger, a stale trigger)');
{
  assert.equal(out.laps.length, 4);
  for (const argv of out.laps) {
    const options = argv.slice(0, argv.includes('--') ? argv.indexOf('--') : undefined);
    assert.ok(!options.some(a => a.startsWith('holdout=') || a.startsWith('--input=holdout=')), `a lap was launched with a holdout input: ${argv.join(' ')}`);
  }
  assert.deepEqual(out.laps[2].slice(-2), ['--input', 'merge=approve'], 'the lap\'s other inputs stay');
  assert.ok(out.laps[3].includes('talk about --input holdout=/m'), 'message text after -- is not touched');
  assert.ok(!('holdout' in out.trigger_inputs), 'schedule install baked the holdout into the trigger');
  assert.ok(!('holdout' in out.cleaned_trigger_inputs), 'a trigger baked earlier still carried the holdout when it fired');
  assert.equal(out.cleaned_trigger_inputs.merge, 'auto');
}

testCase('the manager is handed a commit to run hidden scenarios on once: the same commit a second time gets holdout_run=none');
{
  assert.equal(out.seeded_none, 'none', 'installing must not start a run on the existing candidate');
  assert.equal(out.seeded_ledger[0].sha, out.first);
  assert.match(out.seeded_ledger[0].state, /seeded at install, not run/);
  assert.deepEqual(out.manager_launches, [out.second, 'none', 'none', 'none'], 'two launches on the same candidate: first the commit, then none; a caller cannot force a repeat');
  assert.deepEqual(out.caller_commit_twice, [out.third, 'none'], 'a commit the caller names goes through the ledger too');
  assert.deepEqual(out.requested_twice, [out.fourth, 'none'], 'a requested commit runs once');
  assert.equal(out.explicit_none, 'none');
  assert.equal(out.handed_before_dispatch, out.fifth, 'the schedule\'s manager is handed the new candidate');
  assert.equal(out.handed_again, out.fifth, 'a pass whose dispatch failed did not use the candidate up');
  assert.equal(out.handed_after_dispatch, 'none', 'once a pass started, the candidate is never handed again');
  assert.equal(out.fifth_ledger.length, 1); assert.equal(out.fifth_ledger[0].ref, 'v1.2.0'); assert.equal(out.fifth_ledger[0].state, 'handed to a manager');
  assert.equal(out.manual_failed, out.sixth, 'a manager run by hand is handed the new candidate');
  assert.match(out.manual_failed_said, /did not succeed, so the hidden tests of [0-9a-f]{12} are left to the next manager pass/);
  assert.deepEqual(out.manual_after_failure, [out.sixth, 'none'], 'a run that failed gave its commit back; the next one used it');
  assert.ok(out.exclude.includes('.factory/holdout-runs.json'), 'the ledger is machine-local and never committed by a lap');
}
