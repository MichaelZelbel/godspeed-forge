// What the review of the parts together found, each with its test: the settings file setup writes for a project names
// no coding assistant, because since the Forge 0.4.0 nothing in the driver starts one (the factory answers its own
// questions by plain rules); the project's facts file is written at the end of setup, so the owner's first "plan
// release" finds the project; and a step that is not working is told to the owner once, in plain words, never by its
// internal name. With a stand-in GitHub on 127.0.0.1 and a stand-in bridge. No network, no AI.
// test cases: 3
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { testCase } from './cases.mjs';
import { fakeGithub, standInBridge, setUpProject, tmpDir, assertPlain } from './forge-owner-fakes.mjs';
import * as questionsStep from '../driver/steps/owner-questions.mjs';
import * as releasesStep from '../driver/steps/owner-releases.mjs';
import * as trustStep from '../driver/steps/trust.mjs';
import * as stageStep from '../driver/steps/stage.mjs';
import * as greenStep from '../driver/steps/keep-main-green.mjs';
import { factsFile } from '../driver/steps/owner/records.mjs';
import { driverAfterSetup } from '../driver/cli.mjs';
import { ownerNotes, round, FAILURES_TO_TELL } from '../driver/driver.mjs';

const gh = await fakeGithub();
const root = tmpDir('forge-final-');
const state = path.join(root, 'state');
const T = Date.parse('2026-11-23T10:00:00Z');
const notRoot = { deps: { isRoot: () => false, hasSystemd: () => true } };

testCase('the settings file setup writes for a project names its checkout and Apps and no coding assistant, and a file that is there already is left as it is');
{
  const repository = 'acme/codex-app';
  setUpProject(state, gh, repository);
  const etc = path.join(root, 'etc-codex');
  const paths = { config: path.join(etc, 'config.json'), state };
  await driverAfterSetup(repository, { paths, config: { projectsRoot: path.join(root, 'projects') }, godspeed: null, platform: 'linux', uid: 0, systemd: () => true, install: notRoot });
  const projectFile = path.join(etc, 'projects', 'acme--codex-app.json');
  const project = JSON.parse(fs.readFileSync(projectFile, 'utf8'));
  assert.deepEqual(Object.keys(project).sort(), ['apps', 'checkout', 'project', 'repository', 'trust']);
  assert.equal(project.agent, undefined, 'no coding assistant: the driver starts none');
  const older = { ...project, agent: 'claude', trust: false };
  fs.writeFileSync(projectFile, JSON.stringify(older));
  await driverAfterSetup(repository, { paths, config: { projectsRoot: path.join(root, 'projects') }, godspeed: null, platform: 'linux', uid: 0, systemd: () => true, install: notRoot });
  assert.deepEqual(JSON.parse(fs.readFileSync(projectFile, 'utf8')), older, 'an older file is not touched');
}

testCase('at the end of setup the project\'s facts file is written once through the bridge, so the first "plan release" finds the project; without a bridge nothing is said');
{
  const repository = 'acme/fresh';
  setUpProject(state, gh, repository);
  gh.issue(repository, { title: 'The list crashes', labels: ['bug'] });
  const etc = path.join(root, 'etc-fresh');
  const workspace = tmpDir('forge-fresh-workspace-');
  const fresh = standInBridge(workspace);
  const said = [];
  await driverAfterSetup(repository, { paths: { config: path.join(etc, 'config.json'), state }, config: { projectsRoot: path.join(root, 'projects') }, godspeed: fresh, githubApi: gh.url, platform: 'linux', uid: 0, systemd: () => true, install: notRoot, output: l => said.push(l) });
  const facts = fresh.json(factsFile(repository));
  assert.ok(facts, 'the facts file is there right after setup');
  assert.deepEqual([facts.repository, facts.name, facts.status, facts.newestPublicRelease, facts.openIssues.map(i => i.title)], [repository, 'fresh', 'idle', null, ['The list crashes']]);
  assert.deepEqual(fresh.sent, [], 'nothing was said to the owner');
  assert.ok(said.every(l => !/facts/i.test(l)));
  const quiet = [];
  await driverAfterSetup('acme/fresh', { paths: { config: path.join(root, 'etc-quiet', 'config.json'), state }, config: { projectsRoot: path.join(root, 'projects') }, godspeed: null, githubApi: gh.url, platform: 'linux', uid: 0, systemd: () => true, install: notRoot, output: l => quiet.push(l) });
  assert.ok(quiet.every(l => !/facts|Godspeed(?!-forge)/i.test(l)), 'without a bridge nothing is said about it');
}

testCase('a step that is not working is told to the owner once, in plain words, never by its internal name; a step that names no phrase is "one of the Forge\'s jobs"');
{
  const steps = [questionsStep, releasesStep, trustStep, stageStep, greenStep, { STEP: { name: 'extra', everyMinutes: 15, maxMinutes: 60 } }];
  for (const mod of steps.slice(0, 5)) assert.ok(typeof mod.STEP.forOwner === 'string' && mod.STEP.forOwner.trim(), `${mod.STEP.name} says what it is for the owner`);
  const failing = { failuresInRow: FAILURES_TO_TELL, lastRunAt: T - 3600000, failingSince: T - 7200000, lastError: 'GitHub answered 502' };
  const stepState = { steps: { 'owner-questions': { ...failing }, 'owner-releases': { lastRunAt: T, halts: { unreadable: { words: 'its record of the release could not be read', since: T - 3600000 } } }, extra: { ...failing }, trust: { failuresInRow: FAILURES_TO_TELL - 1, lastError: 'x' } } };
  const settings = { steps: Object.fromEntries(steps.map(m => [m.STEP.name, { enabled: true }])) };
  const notes = ownerNotes(stepState, steps, settings);
  assert.deepEqual(notes.map(n => n.text), [
    'The part that answers the factory\'s questions has failed 3 times in a row. The last error: GitHub answered 502.',
    'The watch on your releases stopped: its record of the release could not be read.',
    'One of the Forge\'s jobs has failed 3 times in a row. The last error: GitHub answered 502.',
  ], 'a step that failed fewer times is not said yet');
  for (const n of notes) {
    assert.doesNotMatch(n.text, /owner-releases|owner-questions|keep-main-green|\bextra\b|\bstep\b/i, `no internal name: ${n.text}`);
    assert.doesNotMatch(n.text, /Mission Control|nothing is (?:needed|required) from you/i, n.text);
    assertPlain(assert, n.text);
  }
  // through a round: each note reaches the owner once, and once more only after it ended and came back
  const dir = tmpDir('forge-final-driver-');
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(stepState));
  const sent = [];
  const bridge = async () => ({ sendToOwner: async (text, { id }) => { sent.push({ text, id }); return { sent: true }; } });
  // every step is running already, so the rounds start nothing and only tell
  const stepDeps = { isActive: () => true, readJson: () => null };
  const ctx = { settings: { ...settings, server: { state_dir: dir } }, steps, log: () => {} };
  await round(ctx, { now: () => T, godspeed: bridge, stepDeps });
  await round(ctx, { now: () => T + 300000, godspeed: bridge, stepDeps });
  assert.deepEqual(sent.map(s => s.text), notes.map(n => n.text), 'told once each, across two rounds');
  assert.ok(sent.every(s => /^forge-driver-/.test(s.id)));
}

await gh.close();
