// The driver's two owner steps (driver/steps/owner-questions.mjs, driver/steps/owner-releases.mjs), with a stand-in
// GitHub on 127.0.0.1, a stand-in bridge to Godspeed, a stand-in for the factory's gh sign-in, project checkouts with
// an origin on this machine and a stand-in factory/consumer.py. The factory answering its own questions (the Forge
// 0.4.0: plain rules, nothing sent to the owner), ticket 04 of the Forge 0.1.0 plan (a finished release stages
// itself) and ticket 02's facts. No network, no AI.
// test cases: 21
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { testCase } from './cases.mjs';
import { fakeGithub, standInBridge, setUpProject, projectCheckout, standInGh, tmpDir, assertPlain } from './forge-owner-fakes.mjs';
import * as questionsStep from '../driver/steps/owner-questions.mjs';
import * as releasesStep from '../driver/steps/owner-releases.mjs';
import { plan, go, takeBack, status } from '../lib/owner/releases.mjs';
import { parseQuestions } from '../driver/steps/owner/questions.mjs';
import { releaseRecord, saveRelease, readQuestions, factsFile, WAITING_FILE } from '../driver/steps/owner/records.mjs';
import { loadSettings, CORE } from '../driver/settings.mjs';

const gh = await fakeGithub();
const root = tmpDir('forge-steps-');
const state = path.join(root, 'state');
const REPO = 'acme/my-app', SIDE = 'acme/side';
const appApps = setUpProject(state, gh, REPO);
setUpProject(state, gh, SIDE);
// the gh sign-in the factory runs as (its login is the-owner), in the process: `gh api [-X <method>] <path> [-f k=v] [--jq .login]`
// against the stand-in GitHub with the owner's token. A project's questions issue opened by it is trusted.
const ghRun = async (_settings, _cmd, args) => {
  let method = 'GET', target = '', jq = null;
  const body = {};
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '-X') method = args[++i];
    else if (args[i] === '--jq') jq = args[++i];
    else if (args[i] === '-f' || args[i] === '-F') { const raw = args[++i]; const at = raw.indexOf('='); body[raw.slice(0, at)] = raw.slice(at + 1); }
    else target = args[i];
  }
  const r = await fetch(`${gh.url}/${target}`, { method, headers: { authorization: 'Bearer owner-user-token', 'content-type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) return { status: 1, stdout: '', stderr: `gh: ${text} (HTTP ${r.status})` };
  return { status: 0, stdout: jq === '.login' ? `${JSON.parse(text).login}\n` : text, stderr: '' };
};
const bridge = standInBridge();
const T = Date.parse('2026-11-22T10:00:00Z');
const settings = (over = {}) => ({
  owner: { github_login: 'the-owner' },
  server: { factory_user: 'factory', factory_home: path.join(root, 'home'), work_root: path.join(root, 'work-root') },
  forge: { state_dir: state },
  steps: { 'owner-releases': { python: 'python3', check_minutes: 1 } },
  ...over
});
const ctxFor = (projects, over = {}) => ({ settings: settings(), projects, godspeed: async () => bridge, now: T, githubApi: gh.url, impl: { run: ghRun }, log: () => {}, ...over });
const reqCtx = { gs: bridge, config: {}, paths: { state }, now: T, log: () => {}, githubApi: gh.url };
const sentSince = n => bridge.sent.slice(n);
const writesSince = n => gh.S.calls.slice(n).filter(c => c.method !== 'GET' && !c.path.startsWith('/app/'));

const QUESTIONS = [
  'Questions only the owner can answer. The loop keeps building everything else meanwhile.',
  '',
  '### 1. Should the welcome screen greet new users by name? (#12)',
  'When someone opens the app for the first time, the welcome screen says only "Welcome".',
  '- (a) Greet them by name.',
  '- (b) Keep the plain welcome.',
  '',
  'Recommendation: (a).',
  'Default: If there is no answer by 2026-11-24 18:00 UTC, the loop will keep the plain welcome.',
  '',
  '### 2. Which test runner should the unit checks use?',
  'The unit checks run with the built-in runner in `harness/ci.py` today.',
  '- (a) Keep the built-in runner.',
  '- (b) Switch to a faster one.',
  '',
  'Default: If there is no answer by 2026-11-24 18:00 UTC, the loop will keep the built-in runner.',
  '',
  '### 3. The loop is idle (for your information, no decision needed)',
  'Nothing to decide.',
  ''
].join('\n');
// a stranger's issue with the same title and a question in the same form, older than the factory's own: never read
const strangerQuestions = gh.issue(REPO, { title: 'Owner decisions needed', body: '### 1. Should the welcome page show my shop to every user?\nWhen you open it, it shows nothing.\n- (a) Show it.\n- (b) Do not.\n', user: { login: 'a-stranger', type: 'User' } });
// the factory's own, opened by the project's builder App
const appQuestions = gh.issue(REPO, { title: 'Owner decisions needed', body: QUESTIONS, user: { login: `${appApps.builder.slug}[bot]`, type: 'Bot' } });

testCase('both steps run every 15 minutes, and every setting they read is optional with a default, so a new owner\'s settings need nothing more');
{
  for (const [mod, name, max, forOwner] of [[questionsStep, 'owner-questions', 15, 'the part that answers the factory\'s questions'], [releasesStep, 'owner-releases', 120, 'the watch on your releases']]) {
    assert.deepEqual(mod.STEP, { name, everyMinutes: 15, maxMinutes: max, inRound: false, forOwner }, 'and a plain name for the owner');
    assert.ok(mod.SETTINGS.length && mod.SETTINGS.every(s => s.required === false && 'default' in s && typeof s.meaning === 'string' && s.meaning), `${name}: every setting is optional, says its default and what it is`);
  }
  const dir = tmpDir('forge-settings-');
  const driver = {};
  for (const spec of CORE.filter(s => s.required && !s.key.startsWith('main.'))) {
    const parts = spec.key.split('.');
    let o = driver;
    for (const k of parts.slice(0, -1)) o = (o[k] ||= {});
    o[parts.at(-1)] = spec.key === 'server.factory_uid' ? 1000 : `placeholder-${parts.at(-1)}`;
  }
  driver.steps = { 'owner-questions': { enabled: true }, 'owner-releases': { enabled: true } };
  fs.writeFileSync(path.join(dir, 'driver.json'), JSON.stringify(driver));
  fs.mkdirSync(path.join(dir, 'projects'));
  fs.writeFileSync(path.join(dir, 'projects', 'acme--my-app.json'), JSON.stringify({ repository: REPO, checkout: '/srv/factory/my-app', apps: { builder: 'b', release: 'r' } }));
  const steps = [questionsStep, releasesStep].map(m => ({ name: m.STEP.name, SETTINGS: m.SETTINGS }));
  assert.doesNotThrow(() => loadSettings(dir, { steps }), 'the two steps ask for nothing a new owner\'s settings lack');
}

testCase('the factory answers its own questions at once by its fixed rules: the recommended option, posted once as a Manager decision on the item a question names (on the questions issue when it names none); a note is left alone, nothing reaches the owner and no AI is asked');
{
  const n = bridge.sent.length, w = gh.S.calls.length;
  const driverState = path.join(root, 'driver-state');
  const r = await questionsStep.run({ ...ctxFor([{ repository: REPO }]), settings: settings({ server: { ...settings().server, state_dir: driverState } }) });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(sentSince(n), [], 'the owner is told nothing');
  const posts = writesSince(w).filter(c => c.method === 'POST');
  assert.deepEqual(posts.map(c => c.path), ['/repos/acme/my-app/issues/12/comments', `/repos/acme/my-app/issues/${appQuestions.number}/comments`], 'one decision on the item question 1 names, one on the questions issue for question 2, none for the note');
  const [first, second] = posts.map(c => c.body.body);
  assert.ok(first.startsWith(`${questionsStep.decisionHeading()} on the question "Should the welcome screen greet new users by name?" (${appQuestions.html_url}): option (a): Greet them by name.\n`), first);
  assert.match(first, /\nWhy: it is the manager's recommendation, and taking it spends no money/);
  const [q1, q2] = parseQuestions(QUESTIONS);
  assert.ok(first.endsWith(questionsStep.decisionMarker(q1.key)));
  assert.match(second, /^Manager decision \(Mission Control, on the owner's standing instruction: the Forge's fixed rules for the factory's questions\) on the question "Which test runner should the unit checks use\?": option \(a\): Keep the built-in runner\.\nWhy: the question gives no recommendation, and this is the option that is easiest to undo\./);
  assert.ok(second.endsWith(questionsStep.decisionMarker(q2.key)));
  const recs = readQuestions(state).questions.filter(x => x.repository === REPO);
  assert.deepEqual(recs.map(x => [x.number, x.status, x.decided.how]), [[1, 'decided', 'recommended'], [2, 'decided', 'most reversible']]);
  const journal = fs.readFileSync(path.join(driverState, 'journal.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(journal.map(j => [j.t, j.repo, j.how, j.targets]), [['decision', REPO, 'recommended', [12]], ['decision', REPO, 'most reversible', [appQuestions.number]]]);
}

testCase('running the step again posts nothing, and a decision already on the item (a run that stopped half way, or the Forge 0.3.x) is never posted twice');
{
  const w = gh.S.calls.length;
  assert.equal((await questionsStep.run(ctxFor([{ repository: REPO }]))).ok, true);
  assert.deepEqual(writesSince(w), [], 'GitHub is only read');
  const HALF = 'acme/half-way';
  const apps = setUpProject(state, gh, HALF);
  const body = '### 1. Should the tour start by itself? (#5)\nWhen you open the app, nothing starts.\n- (a) Start it.\n- (b) Wait for a tap.\n\nRecommendation: (b).\n';
  gh.issue(HALF, { title: 'Owner decisions needed', body, user: { login: `${apps.builder.slug}[bot]`, type: 'Bot' } });
  const [q] = parseQuestions(body);
  gh.repo(HALF).comments['5'] = [{ id: 77, body: `Manager decision (Mission Control, not the owner): wait for a tap.\n${questionsStep.decisionMarker(q.key)}`, user: { login: 'the-owner' } }];
  const w2 = gh.S.calls.length;
  assert.equal((await questionsStep.run(ctxFor([{ repository: HALF }]))).ok, true);
  assert.deepEqual(writesSince(w2), [], 'the marker of the earlier decision is found, so nothing is posted');
  const rec = readQuestions(state).questions.find(x => x.repository === HALF);
  assert.equal(rec.status, 'decided');
  assert.equal(rec.decided.posted, false);
  // a run that stopped after posting, before needs-owner came off: the next run takes it off and posts nothing
  const STOPPED = 'acme/stopped-run';
  const sApps = setUpProject(state, gh, STOPPED);
  gh.issue(STOPPED, { title: 'The tour', labels: ['needs-owner'] });
  const sBody = '### 1. Should the tour start by itself? (#1)\nWhen you open the app, nothing starts.\n- (a) Start it.\n- (b) Wait for a tap.\n\nRecommendation: (b).\n';
  gh.issue(STOPPED, { title: 'Owner decisions needed', body: sBody, user: { login: `${sApps.builder.slug}[bot]`, type: 'Bot' } });
  const [sq] = parseQuestions(sBody);
  gh.repo(STOPPED).comments['1'] = [{ id: 78, body: `${questionsStep.decisionHeading()} on the question "${sq.heading}": wait for a tap.\n${questionsStep.decisionMarker(sq.key)}`, user: { login: `${sApps.builder.slug}[bot]` } }];
  const w3 = gh.S.calls.length;
  assert.equal((await questionsStep.run(ctxFor([{ repository: STOPPED }]))).ok, true);
  assert.deepEqual(writesSince(w3).map(c => `${c.method} ${c.path}`), [`DELETE /repos/${STOPPED}/issues/1/labels/needs-owner`], 'the park comes off, and the decision is not posted again');
  // a decision about two items, one of which a held question still names: the other one comes free all the same
  const TWO = 'acme/two-items';
  const tApps = setUpProject(state, gh, TWO);
  for (const title of ['The tour', 'The shop']) gh.issue(TWO, { title, labels: ['needs-owner'] });
  const tBody = ['### 1. Should the tour start by itself? (#1, #2)', 'Nothing starts.', '- (a) Start it.', '- (b) Wait for a tap.', '', 'Recommendation: (b).', '',
    '### 2. Should the shop use a paid plan? (#2)', 'It is free.', '- (a) Upgrade to the paid plan.', '- (b) Buy more credits.', '', 'Recommendation: (a).', ''].join('\n');
  gh.issue(TWO, { title: 'Owner decisions needed', body: tBody, user: { login: `${tApps.builder.slug}[bot]`, type: 'Bot' } });
  const w4 = gh.S.calls.length;
  assert.equal((await questionsStep.run(ctxFor([{ repository: TWO }]))).ok, true);
  assert.deepEqual(writesSince(w4).filter(c => c.method === 'DELETE').map(c => c.path), [`/repos/${TWO}/issues/1/labels/needs-owner`], 'the item no open question holds comes free; the held one stays parked');
}

testCase('a recommendation that spends money is never taken, the first harmless option is; when every option would, the item is held and stays parked; needs-owner comes off only an item no open question still holds');
{
  const MONEY = 'acme/money';
  const apps = setUpProject(state, gh, MONEY);
  for (const title of ['A paid plan', 'The next release', 'Prices and old orders']) gh.issue(MONEY, { title, labels: ['needs-owner'] });
  const body = [
    '### 1. Should the shop use a paid plan? (#1)', 'The shop runs on the free plan.', '- (a) Upgrade to the paid plan.', '- (b) Stay on the free plan.', '', 'Recommendation: (a).', '',
    '### 2. Should the release go out now? (#2)', 'It is ready.', '- (a) Publish the release now.', '- (b) Upgrade to the paid plan first.', '', 'Recommendation: (a).', '',
    '### 3. Should the shop show prices? (#3)', 'It shows none.', '- (a) Show them.', '- (b) Hide them.', '', 'Recommendation: (a).', '',
    '### 4. What happens to old orders? (#3)', 'They pile up.', '- (a) Permanently delete the old orders.', '- (b) Email all users about them first.', '', 'Recommendation: (a).', '',
  ].join('\n');
  gh.issue(MONEY, { title: 'Owner decisions needed', body, user: { login: `${apps.builder.slug}[bot]`, type: 'Bot' } });
  const w = gh.S.calls.length, n = bridge.sent.length;
  assert.equal((await questionsStep.run(ctxFor([{ repository: MONEY }]))).ok, true);
  const comments = num => (gh.repo(MONEY).comments[String(num)] || []).map(c => c.body);
  assert.match(comments(1)[0], /: option \(b\): Stay on the free plan\.\nWhy: the recommended option would spend money, publish, send something to other people or delete something/);
  assert.match(comments(2)[0], /: Held: the factory spends, publishes and deletes nothing here, so the item stays parked\.\nWhy: every way forward would spend money, publish, send something to other people or delete something/);
  assert.equal(comments(3).length, 2, 'both questions on the third item are answered there');
  const deletes = writesSince(w).filter(c => c.method === 'DELETE').map(c => c.path);
  assert.deepEqual(deletes, ['/repos/acme/money/issues/1/labels/needs-owner'], 'the held item and the item a held question still names stay parked');
  assert.deepEqual(sentSince(n), []);
  const recs = readQuestions(state).questions.filter(x => x.repository === MONEY);
  assert.deepEqual(recs.map(x => [x.number, x.status]), [[1, 'decided'], [2, 'held'], [3, 'decided'], [4, 'held']]);
  const w2 = gh.S.calls.length;
  await questionsStep.run(ctxFor([{ repository: MONEY }]));
  assert.deepEqual(writesSince(w2), [], 'a held question is not posted again, and nothing is lifted twice');
}

testCase('only the factory\'s own questions issue is read: one with that title and the same form opened by a stranger, older or newer, is never answered');
{
  const newer = gh.issue(REPO, { title: 'Owner decisions needed', body: '### 1. Should the welcome page show prices to every user?\nWhen you open it, it shows no prices.\n- (a) Show them.\n- (b) Do not.\n', user: { login: 'another-stranger', type: 'User' } });
  const w = gh.S.calls.length;
  assert.equal((await questionsStep.run(ctxFor([{ repository: REPO }]))).ok, true);
  assert.deepEqual(writesSince(w), []);
  for (const i of [strangerQuestions, newer]) assert.equal(gh.repo(REPO).comments[String(i.number)], undefined, 'nothing was ever posted on a stranger\'s issue');
  assert.ok(!readQuestions(state).questions.some(x => x.repository === REPO && /prices|my shop/.test(x.heading || '')));
  assert.equal(readQuestions(state).ghLogin, 'the-owner', 'the login of the gh sign-in the factory runs as');
}

testCase('a question settled on GitHub by the owner or the manager is not decided again, and a stranger\'s decision does not count');
{
  const DEC = 'acme/decided';
  const apps = setUpProject(state, gh, DEC);
  const bot = `${apps.builder.slug}[bot]`;
  const body = [
    '### 1. Should the welcome screen show a tour?', 'There is no tour.', '- (a) Show it.', '- (b) Do not.', '', 'Recommendation: (b).', '',
    '### 2. Should the welcome screen say good morning?', 'It says hello.', '- (a) Say it.', '- (b) Keep hello.', '', 'Recommendation: (b).', '',
    '### 3. Should the welcome screen use a photo?', 'It has none.', '- (a) Yes.', '- (b) No.', '', 'Recommendation: (b).', '',
  ].join('\n');
  const issue = gh.issue(DEC, { title: 'Owner decisions needed', body, user: { login: bot, type: 'Bot' } });
  gh.repo(DEC).comments[String(issue.number)] = [
    { id: 1, body: 'Manager decision (question 1: Should the welcome screen show a tour?)\n\nNo tour.', user: { login: bot } },
    { id: 2, body: 'Owner decision (question 2: Should the welcome screen say good morning?)\n\n> yes', user: { login: 'the-owner' } },
    { id: 3, body: 'Owner decision (question 3: Should the welcome screen use a photo?)\n\n> yes', user: { login: 'a-stranger' } },
  ];
  assert.equal((await questionsStep.run(ctxFor([{ repository: DEC }]))).ok, true);
  const recs = readQuestions(state).questions.filter(x => x.repository === DEC);
  assert.deepEqual(recs.map(x => [x.number, x.status]), [[1, 'answered-elsewhere'], [2, 'answered-elsewhere'], [3, 'decided']]);
  const mine = gh.repo(DEC).comments[String(issue.number)].filter(c => c.body.startsWith(questionsStep.DECISION_PREFIX));
  assert.equal(mine.length, 1);
  assert.match(mine[0].body, /use a photo\?": option \(b\): No\./);
}

testCase('a project not set up with the Forge is read and written with the factory\'s gh sign-in; with neither that nor App details it is skipped quietly');
{
  const PLAIN = 'acme/plain';
  gh.repo(PLAIN);
  gh.issue(PLAIN, { title: 'Needs a decision', labels: ['needs-owner'] });
  const issue = gh.issue(PLAIN, { title: 'Owner decisions needed', body: '### 1. Should the list be sorted by name? (#1)\nIt is sorted by date.\n- (a) By name.\n- (b) By date.\n\nRecommendation: (a).\n', user: { login: 'the-owner', type: 'User' } });
  const w = gh.S.calls.length;
  const r = await questionsStep.run(ctxFor([{ repository: PLAIN }]));
  assert.equal(r.ok, true, r.error);
  assert.match(r.summary, /acme\/plain: decided "Should the list be sorted by name\? \(#1\)" \(recommended\)/);
  assert.match(gh.repo(PLAIN).comments['1'][0].body, /: option \(a\): By name\./);
  assert.ok(writesSince(w).some(c => c.method === 'DELETE' && c.path === '/repos/acme/plain/issues/1/labels/needs-owner'), 'its item is freed');
  assert.equal(gh.repo(PLAIN).comments[String(issue.number)], undefined);
  const noFactory = settings({ server: {} });
  const calls = gh.S.calls.length;
  const skipped = await questionsStep.run({ ...ctxFor([{ repository: 'acme/never-set-up' }]), settings: noFactory });
  assert.deepEqual(skipped, { ok: true, summary: 'owner-questions: nothing new; skipped (no way to reach GitHub): acme/never-set-up' });
  assert.equal(gh.S.calls.length, calls, 'GitHub was not asked');
}

// ---------------------------------------------------------------- releases
const co = projectCheckout(path.join(root, 'app'), { unit: 'echo "3 of 3 pass"' });
const appProject = { repository: REPO, checkout: co.checkout };
const appRepo = gh.repo(REPO);
const DAY = 24 * 3600 * 1000;

testCase('the facts list the newest public release, what merged since, the open work with labels, age and author (bug reports first), the failing checks and what waits; reading files nothing until the yes');
{
  appRepo.refs['tags/v1.2.0'] = co.first;
  appRepo.releases.push({ id: 900, tag_name: 'v1.2.0', name: '1.2.0', body: '', prerelease: false, draft: false, html_url: 'https://github.example/acme/my-app/releases/900', published_at: '2026-11-01T00:00:00Z' });
  appRepo.latestId = 900;
  gh.issue(REPO, { title: 'Add a dark mode', labels: ['enhancement'], user: { login: 'the-owner', type: 'User' }, author_association: 'OWNER', created_at: new Date(T - 20 * DAY).toISOString() });
  gh.issue(REPO, { title: 'Sign-in forgets me', labels: ['bug'], created_at: new Date(T - 5 * DAY).toISOString() });
  gh.issue(REPO, { title: 'The list crashes when empty', labels: ['bug'], created_at: new Date(T - 2 * DAY).toISOString() });
  appRepo.pulls.push({ number: 90, title: 'Tidy the list', body: '', state: 'closed', merged_at: '2026-11-10T00:00:00Z', merge_commit_sha: co.first, base: { ref: 'main' }, user: { login: 'forge-builder[bot]', type: 'Bot' }, created_at: '2026-11-09T00:00:00Z' });
  appRepo.pulls.push({ number: 91, title: 'Try a new sort', body: '', state: 'open', base: { ref: 'main' }, labels: [{ name: 'needs-owner' }], user: { login: 'stranger', type: 'User' }, author_association: 'NONE', created_at: new Date(T - DAY).toISOString() });
  appRepo.checkRuns.push({ name: 'required', conclusion: 'failure' }, { name: 'lint', conclusion: 'success' });
  const w = gh.S.calls.length;
  const r = await releasesStep.run(ctxFor([appProject]));
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(writesSince(w), [], 'reading the project files nothing');
  const facts = bridge.json(factsFile(REPO));
  assert.deepEqual(facts.newestPublicRelease, { version: '1.2.0', tag: 'v1.2.0', name: '1.2.0', publishedAt: '2026-11-01T00:00:00Z', url: 'https://github.example/acme/my-app/releases/900' });
  assert.deepEqual(facts.openIssues.map(i => [i.title, i.labels, i.author, i.ageDays]), [
    ['Sign-in forgets me', ['bug'], 'stranger', 5],
    ['The list crashes when empty', ['bug'], 'stranger', 2],
    ['Add a dark mode', ['enhancement'], 'owner', 20]
  ], 'the two bug reports come before the feature request, and the questions issue is not work');
  assert.deepEqual(facts.openPullRequests.map(p => [p.title, p.labels, p.author]), [['Try a new sort', ['needs-owner'], 'stranger']]);
  assert.deepEqual(facts.mergedSince.map(p => p.title), ['Tidy the list']);
  assert.deepEqual(facts.failingChecksOnMain, ['required']);
  assert.equal(facts.status, 'public', 'nothing is being built or waits for the owner, and a version is public');
  assert.equal(facts.release, null);
}

testCase('a release with one item still open does nothing; once it closes with a merged pull request it is frozen on that merge, checked, put up to try and announced exactly once; go then makes it public');
{
  const yes = await plan({ id: 'p1', kind: 'plan', project: 'my-app', words: 'yes', at: '2026-11-22T10:00:00Z', version: '1.3.0', summary: 'Sign-in and the empty list are fixed.', items: [
    { title: 'Sign-in remembers you', outcome: 'People stay signed in.', size: 'light', why: 'Two bug reports.' },
    { title: 'The empty list opens', outcome: 'An empty list opens without an error.', size: 'light', why: 'A bug report.' }
  ], later: 'Dark mode waits.' }, reqCtx);
  assert.equal(yes.ok, true, yes.say);
  const record = releaseRecord(state, REPO, '1.3.0');
  const [one, two] = record.items.map(i => i.issue.number);
  const A = co.commit({ unit: 'echo "3 of 3 pass"' }, 'sign-in');
  gh.merge(REPO, one, A, { mergedAt: '2026-11-22T11:00:00Z' });
  const n = bridge.sent.length, w = gh.S.calls.length;
  await releasesStep.run(ctxFor([appProject]));
  assert.deepEqual(sentSince(n), [], 'one item is still open');
  assert.deepEqual(writesSince(w), []);
  assert.equal(appRepo.refs['tags/candidate/1.3.0'], undefined, 'nothing is frozen');
  assert.equal(releaseRecord(state, REPO, '1.3.0').items[0].done.commit, A);
  const B = co.commit({ unit: 'echo "4 of 4 pass"' }, 'empty list');
  gh.merge(REPO, two, B, { mergedAt: '2026-11-22T12:00:00Z' });
  const r = await releasesStep.run(ctxFor([appProject]));
  assert.equal(r.ok, true, r.error);
  assert.equal(appRepo.refs['tags/candidate/1.3.0'], B, 'frozen on the newest merge');
  assert.deepEqual(co.consumerLog(), [], 'the factory is never paused or unpaused: no program of the Forge does that (0.3.3, item 7)');
  assert.equal(fs.existsSync(path.join(co.checkout, '.factory', 'PAUSE')), false);
  const pre = appRepo.releases.find(x => x.tag_name === 'candidate/1.3.0');
  assert.deepEqual([pre.prerelease, pre.name], [true, '1.3.0 (to try)']);
  assert.equal(appRepo.latestId, 900, 'nothing public changed');
  assert.equal(appRepo.refs['heads/staging'], B, 'the branch staging is on the candidate');
  assert.ok(writesSince(w).every(c => c.role === 'release'), 'tags, releases and branches through the release App');
  const sent = sentSince(n);
  assert.deepEqual(sent.map(s => s.text), [`my-app 1.3.0 is ready to try: ${pre.html_url}. Shall I make it public? Reply go.`]);
  assertPlain(assert, sent[0].text);
  assert.deepEqual(bridge.json(WAITING_FILE).items, [{ handle: 'go', kind: 'staged', project: REPO, text: `my-app 1.3.0 is ready to try at ${pre.html_url}. Reply go to make it public.` }]);
  assert.equal(bridge.json(factsFile(REPO)).status, 'on staging');
  const again = gh.S.calls.length;
  await releasesStep.run(ctxFor([appProject]));
  assert.equal(sentSince(n).length, 1, 'announced once');
  assert.deepEqual(writesSince(again), [], 'and nothing is done twice');
  assert.deepEqual(co.consumerLog(), []);
  const public_ = await go({ id: 'g1', kind: 'go', project: 'my-app', words: 'go', at: '2026-11-22T13:00:00Z' }, reqCtx);
  assert.deepEqual(public_, { ok: true, say: `my-app 1.3.0 is public now: ${pre.html_url}` });
  assert.deepEqual([appRepo.refs['tags/v1.3.0'], appRepo.refs['heads/live'], appRepo.latestId], [B, B, pre.id]);
  assert.deepEqual(bridge.json(WAITING_FILE).items, []);
}

// One more project, set up and planned, with its own checkout. -> { co, project, record }
async function plannedProject(name, harness, profile) {
  const repository = `acme/${name}`;
  const c = projectCheckout(path.join(root, name), harness);
  setUpProject(state, gh, repository, { checkout: c.checkout });
  const r = await plan({ id: `p-${name}`, kind: 'plan', project: repository, words: 'yes', version: '0.1.0', summary: 'One fix.', items: [{ title: 'The page opens', outcome: 'The page opens.', size: 'light', why: 'A report.' }] }, reqCtx);
  assert.equal(r.ok, true, r.say);
  return { co: c, project: { repository, checkout: c.checkout, ...(profile ? { profile } : {}) }, issue: releaseRecord(state, repository, '0.1.0').items[0].issue.number };
}

testCase('a failing check gives one message naming it and its count, run once more alone, with no question about going public, and the factory runs again');
{
  const runs = path.join(root, 'failing-runs.txt');
  const { co: c, project, issue } = await plannedProject('failing', { unit: 'echo "3 of 3 pass"' });
  const bad = c.commit({ unit: `echo run >> "${runs}"; echo "2 of 3 pass"; exit 1` }, 'breaks');
  gh.merge('acme/failing', issue, bad);
  const n = bridge.sent.length;
  await releasesStep.run(ctxFor([project]));
  const text = 'failing 0.1.0 did not pass its own checks, so it is not ready to try. The tests failed, 2 of 3 passed. To fix it, ask me to plan the next failing release.';
  assert.deepEqual(sentSince(n).map(s => s.text), [text]);
  assert.doesNotMatch(text, /go\b/i, 'no question about going public');
  assertPlain(assert, text);
  assert.equal(fs.readFileSync(runs, 'utf8').trim().split('\n').length, 2, 'one run and one rerun of the failed check');
  assert.deepEqual(c.consumerLog(), []);
  const rel = gh.repo('acme/failing');
  assert.equal(rel.refs['tags/candidate/0.1.0'], bad, 'the candidate stays frozen, so a go with a reason can still make it public');
  assert.deepEqual(rel.releases, [], 'nothing is put up to try');
  assert.equal(rel.refs['heads/staging'], undefined);
  await releasesStep.run(ctxFor([project]));
  assert.equal(sentSince(n).length, 1, 'said once');
  // the owner may still make it public, and their words are recorded as the reason
  const anyway = await go({ id: 'g-anyway', kind: 'go', project: 'failing', words: 'go anyway, the failing test is a known flake', at: '2026-11-22T14:00:00Z' }, reqCtx);
  assert.deepEqual(anyway, { ok: true, say: `failing 0.1.0 is public now, although it did not pass its own checks: ${rel.releases.at(-1).html_url}` });
  const record = releaseRecord(state, 'acme/failing', '0.1.0');
  assert.deepEqual([record.state, record.go.despiteFailedChecks, record.go.words], ['public', true, 'go anyway, the failing test is a known flake']);
  assert.deepEqual([rel.refs['tags/v0.1.0'], rel.refs['heads/live'], rel.latestId], [bad, bad, rel.releases.at(-1).id]);
}

testCase('a ready-to-try message that could not leave is sent on the next run, and never twice');
{
  const { co: c, project, issue } = await plannedProject('resend', { unit: 'echo "1 of 1 pass"' });
  const good = c.commit({ unit: 'echo "1 of 1 pass"' }, 'works');
  gh.merge('acme/resend', issue, good);
  const n = bridge.sent.length;
  bridge.failNextSend();
  await releasesStep.run(ctxFor([project])).catch(() => null);
  assert.equal(releaseRecord(state, 'acme/resend', '0.1.0').state, 'staged', 'it is put up to try even though the message did not leave');
  assert.deepEqual(sentSince(n), [], 'nothing reached the owner yet');
  await releasesStep.run(ctxFor([project]));
  const pre = gh.repo('acme/resend').releases.find(x => x.tag_name === 'candidate/0.1.0');
  assert.deepEqual(sentSince(n).map(s => s.text), [`resend 0.1.0 is ready to try: ${pre.html_url}. Shall I make it public? Reply go.`]);
  await releasesStep.run(ctxFor([project]));
  assert.equal(sentSince(n).length, 1, 'and never twice');
}

testCase('when GitHub refuses a step of putting a checked release up to try, the next run finishes it without running the checks again or saying anything twice');
{
  const { co: c, project, issue } = await plannedProject('refused', { unit: 'true' });
  gh.merge('acme/refused', issue, c.commit({ unit: 'true' }, 'change'));
  gh.S.fail.push({ method: 'POST', path: /^\/repos\/acme\/refused\/releases$/, status: 502, times: 1 });
  const n = bridge.sent.length;
  const first = await releasesStep.run(ctxFor([project]));
  assert.equal(first.ok, false, 'the step says it did not finish');
  assert.deepEqual(sentSince(n), []);
  assert.equal(releaseRecord(state, 'acme/refused', '0.1.0').state, 'checked');
  assert.deepEqual((await go({ id: 'g-early', kind: 'go', project: 'refused', words: 'go' }, reqCtx)).say, 'refused 0.1.0 is still being checked, so there is nothing to make public yet.');
  const second = await releasesStep.run(ctxFor([project]));
  assert.equal(second.ok, true, second.error);
  assert.equal(releaseRecord(state, 'acme/refused', '0.1.0').state, 'staged');
  assert.equal(sentSince(n).length, 1);
  assert.match(sentSince(n)[0].text, /^refused 0\.1\.0 is ready to try: https:\/\/github\.example\/acme\/refused\/releases\/\d+\. Shall I make it public\? Reply go\.$/);
  assert.deepEqual(c.consumerLog(), [], 'the checks ran once, the factory was left alone');
}

testCase('a move of staging GitHub refuses the release App because it brings in a workflow change is made once with the owner\'s own sign-in; any other refusal is retried by the App and never uses it');
{
  const ownerGh = standInGh(gh);
  const withGh = { settings: settings({ steps: { 'owner-releases': { python: 'python3', check_minutes: 1, gh: ownerGh.command } } }) };
  const { co: c, project, issue } = await plannedProject('workflows', { unit: 'true' });
  const sha = c.commit({ unit: 'true' }, 'changes a workflow');
  gh.merge('acme/workflows', issue, sha);
  gh.S.workflowShas.add(sha);
  const n = bridge.sent.length;
  const r = await releasesStep.run({ ...ctxFor([project]), ...withGh });
  assert.equal(r.ok, true, r.error);
  assert.equal(gh.repo('acme/workflows').refs['heads/staging'], sha);
  assert.deepEqual(ownerGh.calls(), [['api', '-X', 'POST', 'repos/acme/workflows/git/refs', '-f', 'ref=refs/heads/staging', '-f', `sha=${sha}`]]);
  assert.equal(sentSince(n).length, 1);
  assert.match(sentSince(n)[0].text, /^workflows 0\.1\.0 is ready to try: /);
  await releasesStep.run({ ...ctxFor([project]), ...withGh });
  assert.equal(ownerGh.calls().length, 1, 'once');
  assert.equal(sentSince(n).length, 1);
  // another refusal: the App's own failure, retried by the next run, and the owner's sign-in is never used
  const other = await plannedProject('other-refusal', { unit: 'true' });
  gh.merge('acme/other-refusal', other.issue, other.co.commit({ unit: 'true' }, 'change'));
  gh.S.fail.push({ method: 'POST', path: /^\/repos\/acme\/other-refusal\/git\/refs$/, status: 403, times: 1, skip: 1 });
  const m = bridge.sent.length;
  assert.equal((await releasesStep.run({ ...ctxFor([other.project]), ...withGh })).ok, false);
  assert.equal(releaseRecord(state, 'acme/other-refusal', '0.1.0').state, 'checked');
  assert.equal((await releasesStep.run({ ...ctxFor([other.project]), ...withGh })).ok, true);
  assert.equal(releaseRecord(state, 'acme/other-refusal', '0.1.0').state, 'staged');
  assert.equal(sentSince(m).length, 1);
  assert.equal(ownerGh.calls().length, 1, 'the owner\'s sign-in was not used for it');
}

testCase('an item closed without a merged pull request gives one sentence to the owner and no freeze');
{
  const { project, issue } = await plannedProject('closed', { unit: 'true' });
  gh.repo('acme/closed').issues.find(i => i.number === issue).state = 'closed';
  const n = bridge.sent.length;
  await releasesStep.run(ctxFor([project]));
  await releasesStep.run(ctxFor([project]));
  assert.deepEqual(sentSince(n).map(s => s.text), ['closed 0.1.0 cannot be finished, because "The page opens" was closed without the change being made.']);
  assert.equal(gh.repo('acme/closed').refs['tags/candidate/0.1.0'], undefined, 'nothing is frozen');
  assert.equal(releaseRecord(state, 'acme/closed', '0.1.0').state, 'building');
}

testCase('the factory runs again after a check that hangs, after a run that was stopped in the middle, and a pause the owner made stays');
{
  const { co: c, project, issue } = await plannedProject('slow', { unit: 'true' });
  gh.merge('acme/slow', issue, c.commit({ unit: 'sleep 30' }, 'hangs'));
  const n = bridge.sent.length;
  await releasesStep.run({ ...ctxFor([project]), settings: settings({ steps: { 'owner-releases': { python: 'python3', check_minutes: 0.02 } } }) });
  assert.deepEqual(sentSince(n).map(s => s.text), ['slow 0.1.0 did not pass its own checks, so it is not ready to try. The tests did not finish within 0.02 minutes. To fix it, ask me to plan the next slow release.']);
  assert.deepEqual(c.consumerLog(), []);
  assert.equal(fs.existsSync(path.join(c.checkout, '.factory', 'PAUSE')), false);
  // a run stopped in the middle of its checks: the next one says so once, and a saved pausedByUs of an older version is read by nothing
  const stopped = await plannedProject('stopped', { unit: 'true' });
  const record = releaseRecord(state, 'acme/stopped', '0.1.0');
  Object.assign(record, { state: 'checking', pausedByUs: true, candidate: { commit: stopped.co.first, tag: 'candidate/0.1.0', at: '2026-11-22T09:00:00Z' } });
  await saveRelease(state, record);
  fs.mkdirSync(path.join(stopped.co.checkout, '.factory'), { recursive: true });
  fs.writeFileSync(path.join(stopped.co.checkout, '.factory', 'PAUSE'), 'paused\n');
  const m = bridge.sent.length;
  await releasesStep.run(ctxFor([stopped.project]));
  await releasesStep.run(ctxFor([stopped.project]));
  assert.deepEqual(sentSince(m).map(s => s.text), ['stopped 0.1.0 did not pass its own checks, so it is not ready to try. The checks did not finish. To fix it, ask me to plan the next stopped release.']);
  assert.deepEqual(stopped.co.consumerLog(), [], 'no unpause either');
  assert.equal(fs.existsSync(path.join(stopped.co.checkout, '.factory', 'PAUSE')), true, 'a PAUSE that is there stays: the driver raises it, this step lifts nothing');
  // the owner paused the factory: the checks run, and the pause stays
  const held = await plannedProject('held', { unit: 'true' });
  gh.merge('acme/held', held.issue, held.co.commit({ unit: 'true' }, 'fine'));
  fs.mkdirSync(path.join(held.co.checkout, '.factory'), { recursive: true });
  fs.writeFileSync(path.join(held.co.checkout, '.factory', 'PAUSE'), 'the owner paused it\n');
  await releasesStep.run(ctxFor([held.project]));
  assert.equal(releaseRecord(state, 'acme/held', '0.1.0').state, 'staged');
  assert.deepEqual(held.co.consumerLog(), [], 'neither paused nor unpaused');
  assert.equal(fs.readFileSync(path.join(held.co.checkout, '.factory', 'PAUSE'), 'utf8'), 'the owner paused it\n');
}

testCase('item 7 (the Forge 0.3.3): an owner release check never creates the factory\'s PAUSE or STOP, not while its checks run, and a leftover steps.owner-releases.python is ignored');
{
  const probe = 'd=$(git rev-parse --git-common-dir); test ! -e "$d/../.factory/PAUSE" && test ! -e "$d/../.factory/STOP" && echo "1 of 1 pass"';
  const lap = await plannedProject('lapgoeson', { unit: probe });
  gh.merge('acme/lapgoeson', lap.issue, lap.co.commit({ unit: probe }, 'fine'));
  const n = bridge.sent.length;
  await releasesStep.run({ ...ctxFor([lap.project]), settings: settings({ steps: { 'owner-releases': { python: 'python3', check_minutes: 5 } } }) });
  assert.equal(releaseRecord(state, 'acme/lapgoeson', '0.1.0').state, 'staged', 'the checks, which fail if PAUSE or STOP exists while they run, passed');
  assert.match(sentSince(n)[0].text, /is ready to try/);
  assert.deepEqual(lap.co.consumerLog(), [], 'consumer.py was never asked for anything');
  for (const f of ['PAUSE', 'STOP']) assert.equal(fs.existsSync(path.join(lap.co.checkout, '.factory', f)), false, f);
}

testCase('a project profile sends its staging address as the link, after its deploy and health commands saw the candidate');
{
  const deployed = path.join(root, 'deployed.txt');
  const { co: c, project, issue } = await plannedProject('hosted', { unit: 'true' }, { staging_url: 'https://staging.example', deploy: `echo "$FORGE_VERSION $FORGE_CANDIDATE_COMMIT" > "${deployed}"`, health: `cat "${deployed}"` });
  const commit = c.commit({ unit: 'true' }, 'hosted change');
  gh.merge('acme/hosted', issue, commit);
  const n = bridge.sent.length;
  await releasesStep.run(ctxFor([project]));
  assert.deepEqual(sentSince(n).map(s => s.text), ['hosted 0.1.0 is ready to try: https://staging.example. Shall I make it public? Reply go.']);
  assert.equal(fs.readFileSync(deployed, 'utf8').trim(), `0.1.0 ${commit}`);
  const broken = await plannedProject('broken', { unit: 'true' }, { deploy: 'exit 3' });
  gh.merge('acme/broken', broken.issue, broken.co.commit({ unit: 'true' }, 'change'));
  const m = bridge.sent.length;
  await releasesStep.run(ctxFor([broken.project]));
  assert.deepEqual(sentSince(m).map(s => s.text), ['broken 0.1.0 passed its own checks, but it could not be put on your staging copy, so it is not ready to try.']);
  assert.equal((await status({ id: 'st', kind: 'status', project: 'broken' }, reqCtx)).say, 'broken 0.1.0 could not be put on your staging copy. Nothing is public yet.');
  const g = await go({ id: 'g-broken', kind: 'go', project: 'broken', words: 'go, I will fix the staging copy myself' }, reqCtx);
  assert.match(g.say, /^broken 0\.1\.0 is public now: https:\/\/github\.example\/acme\/broken\/releases\/\d+$/, 'its checks passed, so no "although"');
}

testCase('a profile with build, extra checks and a staging command runs them at their places, and a failing staging command stops staging with its output as the cause');
{
  const { co: c, project, issue } = await plannedProject('ownsteps', { unit: 'true' }, {
    build: { commands: ['mkdir -p dist && echo built > dist/app.txt'], produces: ['dist'] },
    checks: [{ name: 'links', run: 'test -f dist/app.txt' }],
    deploy: 'echo "$FORGE_VERSION"; cat "$FORGE_BUILD_DIR/dist/app.txt"; echo "disk is full" >&2; exit 4'
  });
  gh.merge('acme/ownsteps', issue, c.commit({ unit: 'true' }, 'owned change'));
  const n = bridge.sent.length;
  await releasesStep.run(ctxFor([project]));
  const record = releaseRecord(state, 'acme/ownsteps', '0.1.0');
  assert.deepEqual(record.checks.map(x => [x.name, x.ok]), [['build', true], ['unit', true], ['links', true]]);
  assert.equal(fs.readFileSync(path.join(state, 'projects', 'acme', 'ownsteps', 'releases', '0.1.0', 'build', 'dist', 'app.txt'), 'utf8'), 'built\n');
  assert.equal(record.state, 'failed');
  assert.equal(record.failed.staging, true);
  const text = 'ownsteps 0.1.0 passed its own checks, but it could not be put on your staging copy, so it is not ready to try. It said: 0.1.0\nbuilt\ndisk is full';
  assert.deepEqual(sentSince(n).map(x => x.text), [text]);
  assert.equal(gh.repo('acme/ownsteps').refs['heads/staging'] !== undefined, true, 'the staging branch moved first, as before');
  const bad = await plannedProject('badbuild', { unit: 'true' }, { build: { commands: ['echo no compiler >&2; exit 2'] }, checks: ['true'] });
  gh.merge('acme/badbuild', bad.issue, bad.co.commit({ unit: 'true' }, 'change'));
  const m = bridge.sent.length;
  await releasesStep.run(ctxFor([bad.project]));
  assert.deepEqual(sentSince(m).map(x => x.text), ['badbuild 0.1.0 did not pass its own checks, so it is not ready to try. The build failed. It said: no compiler To fix it, ask me to plan the next badbuild release.']);
  const extra = await plannedProject('badcheck', { unit: 'true' }, { checks: ['echo "missing alt text" >&2; exit 1'] });
  gh.merge('acme/badcheck', extra.issue, extra.co.commit({ unit: 'true' }, 'change'));
  const k = bridge.sent.length;
  await releasesStep.run(ctxFor([extra.project]));
  assert.match(sentSince(k)[0].text, /The check "check 1" failed\. It said: missing alt text /);
}

testCase('a profile that is not valid fails the release with a sentence, and a profile named by path is read from that file');
{
  const wrong = await plannedProject('wrongprofile', { unit: 'true' }, { build: { commands: ['true'], produces: ['../outside'] } });
  gh.merge('acme/wrongprofile', wrong.issue, wrong.co.commit({ unit: 'true' }, 'change'));
  const n = bridge.sent.length;
  await releasesStep.run(ctxFor([wrong.project]));
  assert.match(sentSince(n)[0].text, /The project's own steps could not be used: what its build produces must be a list of paths inside the project, none going up out of it\./);
  const file = path.join(root, 'kept-profile.json');
  fs.writeFileSync(file, JSON.stringify({ staging_url: 'https://kept.example' }));
  const kept = await plannedProject('keptprofile', { unit: 'true' }, file);
  gh.merge('acme/keptprofile', kept.issue, kept.co.commit({ unit: 'true' }, 'change'));
  const m = bridge.sent.length;
  await releasesStep.run(ctxFor([kept.project]));
  assert.deepEqual(sentSince(m).map(x => x.text), ['keptprofile 0.1.0 is ready to try: https://kept.example. Shall I make it public? Reply go.']);
}

testCase('the public step runs on go before anything is made public on GitHub, and the undo runs on take-back before anything is taken back');
{
  const settingsDir = path.join(root, 'settings');
  fs.mkdirSync(path.join(settingsDir, 'projects'), { recursive: true });
  const marker = path.join(root, 'public-ran.txt');
  const write = profile => fs.writeFileSync(path.join(settingsDir, 'projects', 'acme--twoway.json'), JSON.stringify({ repository: 'acme/twoway', profile }));
  const { co: c, project, issue } = await plannedProject('twoway', { unit: 'true' });
  gh.merge('acme/twoway', issue, c.commit({ unit: 'true' }, 'change'));
  await releasesStep.run(ctxFor([project]));
  const repo = gh.repo('acme/twoway');
  repo.refs['heads/live'] = repo.refs['tags/candidate/0.1.0'];
  const before = repo.refs['heads/live'];
  const ctx = { ...reqCtx, settingsDir };
  write({ public: 'echo "cannot reach the server" >&2; exit 5', undo: `echo undone >> "${marker}"` });
  const refused = await go({ id: 'g-pub1', kind: 'go', project: 'twoway', words: 'go' }, ctx);
  assert.deepEqual(refused, { ok: false, say: 'I did not make twoway 0.1.0 public: the project\'s own public step failed, so nothing changed on GitHub. It said: cannot reach the server Say go again once it is fixed.' });
  assert.equal(repo.refs['tags/v0.1.0'], undefined, 'no tag');
  assert.equal(repo.refs['heads/live'], before, 'live did not move');
  assert.equal(releaseRecord(state, 'acme/twoway', '0.1.0').state, 'staged');
  write({ public: `echo "$FORGE_VERSION $FORGE_CANDIDATE_COMMIT" > "${marker}"`, undo: 'echo "cannot undo" >&2; exit 6' });
  const done = await go({ id: 'g-pub2', kind: 'go', project: 'twoway', words: 'go' }, ctx);
  assert.equal(done.ok, true, done.say);
  assert.match(fs.readFileSync(marker, 'utf8'), /^0\.1\.0 [0-9a-f]{40}\n$/);
  const keptLive = repo.refs['heads/live'];
  const stuck = await takeBack({ id: 'tb1', kind: 'take-back', project: 'twoway', words: 'back' }, ctx);
  assert.deepEqual(stuck.ok, false);
  assert.match(stuck.say, /^I did not take back twoway 0\.1\.0: the project's own undo step failed, so nothing changed on GitHub\. It said: cannot undo /);
  assert.equal(repo.refs['heads/live'], keptLive, 'live did not move');
  assert.equal(releaseRecord(state, 'acme/twoway', '0.1.0').state, 'public');
}

testCase('the add-on finds the profile in the folder the driver was given (FD_SETTINGS_DIR), and a profile file it cannot read stops go');
{
  const settingsDir = path.join(root, 'driver-settings');
  fs.mkdirSync(path.join(settingsDir, 'projects'), { recursive: true });
  const file = path.join(settingsDir, 'projects', 'acme--elsewhere.json');
  const marker = path.join(root, 'elsewhere-ran.txt');
  const { co: c, project, issue } = await plannedProject('elsewhere', { unit: 'true' });
  gh.merge('acme/elsewhere', issue, c.commit({ unit: 'true' }, 'change'));
  await releasesStep.run(ctxFor([project]));
  const repo = gh.repo('acme/elsewhere');
  repo.refs['heads/live'] = repo.refs['tags/candidate/0.1.0'];
  const was = process.env.FD_SETTINGS_DIR;
  process.env.FD_SETTINGS_DIR = settingsDir;
  try {
    fs.writeFileSync(file, '{ not json');
    const stopped = await go({ id: 'g-el1', kind: 'go', project: 'elsewhere', words: 'go' }, reqCtx);
    assert.equal(stopped.ok, false);
    assert.match(stopped.say, /the project's own public step failed, so nothing changed on GitHub/);
    assert.equal(repo.refs['tags/v0.1.0'], undefined, 'no tag');
    fs.writeFileSync(file, JSON.stringify({ repository: 'acme/elsewhere', profile: { public: `echo ran > "${marker}"` } }));
    const done = await go({ id: 'g-el2', kind: 'go', project: 'elsewhere', words: 'go' }, reqCtx);
    assert.equal(done.ok, true, done.say);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'ran\n');
  } finally {
    if (was === undefined) delete process.env.FD_SETTINGS_DIR; else process.env.FD_SETTINGS_DIR = was;
  }
}

await gh.close();
