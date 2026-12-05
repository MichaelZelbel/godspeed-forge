// Hidden scenarios run once per release candidate (factory/consumer.py), never per lap and never twice on one commit.
// factory-holdout-check.py drives the real consumer against a throwaway git repository with a stand-in Archon
// CLI; nothing here starts a real AI or reaches the network.
// test cases: 3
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

testCase('a scheduled manager pass that fails gives its commit back, at most three passes in all; one that completed used it; while one runs, or its runs cannot be read, nothing starts');
{
  assert.equal(out.fifth_settled.settled, true, 'a pass that completed holds nothing back');
  assert.equal(out.fifth_settled.next, out.seventh, 'the next candidate is decided after it');
  assert.deepEqual(out.pass_running, { settled: false, said: `No launch: the manager pass for ${out.seventh.slice(0, 12)} still runs.`, next: 'none' });
  assert.equal(out.pass_unreadable.settled, false);
  assert.match(out.pass_unreadable.said, /^No launch: the manager's runs could not be read/);
  assert.deepEqual(out.pass_failed.map(p => [p.settled, p.next]), [[true, out.seventh], [true, out.seventh], [true, 'none']], 'failed, cancelled, never showed up: given back twice, then left');
  assert.match(out.pass_failed[0].said, /failed before it ended; the next pass runs its hidden tests/);
  assert.match(out.pass_failed[2].said, /failed 3 times on [0-9a-f]{12}, so the schedule no longer starts it .* take that commit's lines out of \.factory\/holdout-runs\.json/);
  assert.deepEqual(out.seventh_ledger, ['manager pass failed', 'manager pass failed', 'manager pass failed', 'left to the owner: 3 scheduled manager passes failed']);
  assert.equal(out.eighth_before, out.eighth, 'a commit left to the owner holds back no newer candidate');
  assert.deepEqual(out.pass_completed, { settled: true, said: '', next: 'none' });
  assert.deepEqual(out.eighth_ledger, ['run by the manager'], 'a used commit is not recorded again');
  assert.equal(out.pass_not_listed_yet.settled, false, 'a pass dispatched a moment ago that Archon does not list yet still counts as running');
  assert.deepEqual(out.outcomes, ['failed', 'completed', 'running', 'running'], 'a manager run by hand at the same time never makes a failed pass look completed');
  // the schedule's own fire, end to end
  assert.equal(out.fire_taken.fires, 0, 'a commit a manager run by hand took after the trigger was written is not dispatched again');
  assert.deepEqual(out.fire_taken.after, ['handed to a manager'], 'only the run by hand holds it');
  assert.match(out.fire_taken.said, /Another manager run took [0-9a-f]{12} just now; this tick starts no manager pass\./);
  assert.equal(out.fire_taken_first.fires, 0, 'a commit a manager run by hand took before the trigger was written: a manager without a candidate is not dispatched');
  assert.equal(out.fire_taken_first.inputs.holdout_run, 'none', 'the trigger was written without a candidate');
  assert.deepEqual(out.fire_taken_first.after, ['handed to a manager'], 'only the run by hand holds it');
  assert.match(out.fire_taken_first.said, /Another manager run took the waiting candidate just now; this tick starts no manager pass\./);
  assert.deepEqual(out.fire_failed.seen, ['handed to a manager'], 'the commit is in the ledger before the pass is dispatched');
  assert.deepEqual(out.fire_failed.after, [], 'a dispatch that failed takes it back out');
  assert.match(out.fire_failed.said, /The manager pass for [0-9a-f]{12} did not start; the next tick tries again\./);
  assert.deepEqual(out.fire_started.seen, ['handed to a manager']);
  assert.deepEqual(out.fire_started.after, ['handed to a manager'], 'a pass that started keeps it');
  assert.equal(out.fire_while_running.fires, 2, 'no second dispatch while that pass runs');
  assert.match(out.fire_while_running.said, /No launch: the manager pass for [0-9a-f]{12} still runs\./);
  assert.equal(out.manual_while_pass_open, "The schedule's manager pass has not ended, so the manager is not started by hand now; try again when it has ended", 'no manager by hand while a scheduled pass is open');
  assert.equal(out.manual_after_pass, 'none', 'once that pass ended, a run by hand starts, with nothing left to run');
  assert.deepEqual(out.tenth_after, ['run by the manager']);
}
