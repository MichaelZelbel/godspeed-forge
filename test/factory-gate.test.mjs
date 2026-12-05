// The Forge's plain check (driver/factory-gate.py) runs before Cole Medin's own factory/consumer.py, which stays as his
// installer wrote it. factory-gate-check.py drives his real code through the check with a stand-in board and stand-in
// runs; nothing here starts a real AI or reaches the network.
// test cases: 6
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { testCase } from './cases.mjs';
import { gateTriggers, GATE_DROPIN } from '../driver/factory-gate.mjs';

const python = ['python3', 'python'].find(name => spawnSync(name, ['--version']).status === 0);
assert.ok(python, 'python is needed to run the factory consumer');
const checked = spawnSync(python, [new URL('./factory-gate-check.py', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')], { encoding: 'utf8' });
assert.equal(checked.status, 0, checked.stderr);
const out = JSON.parse(checked.stdout.trim().split('\n').at(-1));

testCase('GitHub that cannot be read starts no lap and records no launch, for the job board and for the run list');
{
  assert.equal(out.unreadable.launched, 'stopped 0');
  assert.match(out.unreadable.said, /^No launch: GitHub could not be read \(.*HTTP 502/);
  assert.equal(out.unreadable_recorded, false);
  assert.equal(out.runs_unreadable.launched, 'stopped 0');
  assert.match(out.runs_unreadable.said, /^No launch: GitHub could not be read \(.*could not reach GitHub/);
}

testCase('nothing workable starts no lap; a workable item starts one');
{
  assert.equal(out.nothing.launched, false);
  assert.equal(out.workable.launched, true);
}

testCase('after a lap that picked nothing, a comment starts no lap; a new workable item does');
{
  assert.equal(out.comment.launched, false);
  assert.match(out.comment.said, /^No launch: the last lap found nothing to start on this same board/);
  assert.equal(out.new_item.launched, true);
}

testCase('only work an approved release marked starts a lap; anything else waits, and marks that cannot be read start nothing');
{
  assert.equal(out.unapproved.launched, false);
  assert.match(out.unapproved.said, /Waiting for an approved release \(no `priority` mark\): #9\./);
  assert.equal(out.mixed.launched, true);
  assert.match(out.mixed.said, /^Launch: workable #8;/);
  assert.equal(out.pull_of_approved.launched, true);
  assert.equal(out.pull_of_other.launched, false);
  assert.equal(out.marks_unreadable.launched, 'stopped 0');
  assert.match(out.marks_unreadable.said, /^No launch: GitHub could not be read \(gh issue list: HTTP 502\)/);
}

testCase('a lap is never handed the hidden scenarios; a manager run keeps them');
{
  assert.deepEqual(out.lap_args, ['archon', 'workflow', 'run', 'archon-loop', '--input', 'merge=auto', '--detach']);
  assert.deepEqual(out.manager_args, ['archon', 'workflow', 'run', 'archon-manager', '--input', 'holdout=.factory/holdout/HOLDOUT.md']);
}

testCase("each project's timer runs the check through a drop-in, and Cole Medin's unit is left as it was");
{
  const units = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-units-'));
  const cole = '[Unit]\nDescription=Archon factory\n[Service]\nType=oneshot\nWorkingDirectory=/home/f/app\nExecStart=/usr/bin/python3 /home/f/app/factory/consumer.py schedule fire\n';
  fs.writeFileSync(path.join(units, 'archonfactory-app.service'), cole);
  fs.writeFileSync(path.join(units, 'archonfactory-app-manager.service'), cole.replace('schedule fire', 'run archon-manager'));
  const written = gateTriggers(units, '/opt/forge/driver/factory-gate.py');
  assert.deepEqual(written, [path.join(units, 'archonfactory-app.service.d', GATE_DROPIN)]);
  assert.equal(fs.readFileSync(written[0], 'utf8'), "[Service]\n# The Forge: a plain check of GitHub runs first; Cole Medin's consumer.py stays as his installer wrote it.\nExecStart=\nExecStart=/usr/bin/python3 /opt/forge/driver/factory-gate.py /home/f/app/factory/consumer.py schedule fire\n");
  assert.equal(fs.readFileSync(path.join(units, 'archonfactory-app.service'), 'utf8'), cole);
  assert.deepEqual(gateTriggers(units, '/opt/forge/driver/factory-gate.py', '/home/other'), []);
}
