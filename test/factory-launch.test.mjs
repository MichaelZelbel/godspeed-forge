// A lap is an AI run, so the five-minute look (factory/consumer.py launch_decision) starts one only when an approved
// item is workable. factory-launch-check.py drives the real gate with a stand-in board and stand-in runs; nothing here
// starts a real AI or reaches the network.
// test cases: 5
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { testCase } from './cases.mjs';

const python = ['python3', 'python'].find(name => spawnSync(name, ['--version']).status === 0);
assert.ok(python, 'python is needed to run the factory consumer');
const checked = spawnSync(python, [new URL('./factory-launch-check.py', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')], { encoding: 'utf8' });
assert.equal(checked.status, 0, checked.stderr);
const out = JSON.parse(checked.stdout.trim().split('\n').at(-1));

testCase('a board the launch gate cannot read starts no lap and records no launch; the next tick reads it again');
{
  assert.equal(out.unreadable.launched, false);
  assert.match(out.unreadable.said, /^No launch: the launch gate could not read the board \(.*HTTP 502/);
  assert.ok(!('last_launch' in out.unreadable_state), 'an unreadable board was recorded as a launch');
  assert.equal(out.unreadable_later.launched, false);
  assert.match(out.unreadable_later.said, /^No launch: the launch gate could not read the board/);
  assert.equal(out.unreadable_kept, true, 'an unreadable board changed the record of the last launch');
}

testCase('nothing workable for longer than the old idle time starts no lap, also when the schedule still carries idle_pick_minutes');
{
  assert.equal(out.idle.launched, false);
  assert.equal(out.idle.said, 'No launch: workable nothing; 0 lap(s) active, 0 still choosing.');
  assert.equal(out.idle_bad_value.launched, false, 'a schedule with an old idle_pick_minutes value is still read without error');
  assert.equal(out.idle_bad_value.said, 'No launch: workable nothing; 0 lap(s) active, 0 still choosing.');
}

testCase('after a lap that picked nothing, a comment starts no lap; a new workable item, or items that were parked and came back, do');
{
  assert.equal(out.comment_after_empty_lap.launched, false);
  assert.equal(out.comment_after_empty_lap.said, 'No launch: the last lap found nothing to start on this same board (workable #7).');
  assert.equal(out.comment_again.launched, false);
  assert.equal(out.new_item.launched, true);
  assert.equal(out.new_item.said, 'Launch: workable #7, #8; no lap still choosing.');
  assert.equal(out.parked.launched, false);
  assert.equal(out.unparked.launched, true, 'items that were parked and came back did not start a lap');
  assert.equal(out.old_record.launched, false, 'a launch record from before the update (with the board\'s updated time) read as a changed board');
  assert.equal(out.old_record.said, 'No launch: the last lap found nothing to start on this same board (workable #5).');
}

testCase('a workflow without a launch gate starts no AI on a tick: the manager only for a frozen candidate whose hidden tests have not run, nothing else ever; a trigger or a gate that cannot be read starts nothing');
{
  assert.equal(out.bad_trigger.launched, false);
  assert.equal(out.bad_trigger.said, 'No launch: the trigger binding could not be read; run factory schedule install again.');
  assert.equal(out.manager_idle.launched, false);
  assert.equal(out.manager_idle.said, 'No launch: no frozen release candidate waits for its hidden tests, and the manager starts for nothing else.');
  assert.equal(out.manager_candidate.launched, true);
  assert.equal(out.manager_candidate.said, 'Launch: the hidden tests have not run on the frozen candidate aaaaaaaaaaaa.');
  assert.equal(out.manager_asked_without_recording, true, 'the look only asks; the launch itself records the candidate (clean_trigger)');
  assert.deepEqual(out.manager_pass_running, { launched: false, said: 'No launch: the manager pass for bbbbbbbbbbbb still runs.' }, 'no second manager while the last scheduled pass runs');
  assert.equal(out.no_gate.launched, false);
  assert.equal(out.no_gate.said, 'No launch: archon-improve has no launch gate, so the schedule never starts it; run it by hand when it has a job.');
  assert.equal(out.gate_missing.launched, false);
  assert.match(out.gate_missing.said, /^No launch: the launch gate of archon-loop \(.*\) is missing from the pinned source/);
}

testCase('a workable item still starts a lap on the first tick that sees it, and the parallel limit still holds');
{
  assert.equal(out.workable.launched, true);
  assert.equal(out.workable.said, 'Launch: workable #7; no lap still choosing.');
  assert.equal(out.slot_busy.launched, false);
  assert.equal(out.slot_busy.said, 'No launch: all 1 slot(s) busy; workable #9.');
}
