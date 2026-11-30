// The owner commands, including setup recovery through the installed executable.
// test cases: 13
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AFRESH_PARTS } from '../lib/setup.mjs';
import { credentialPath, defaultPaths, projectStatePath } from '../lib/config.mjs';
import { installAddon } from '../lib/install/install.mjs';
import { APP_RECORD } from '../lib/github-apps.mjs';
import { PROGRESS_FILE } from '../lib/factory-setup.mjs';
import { factsFile, forgePaths, releaseRecord, saveRelease, WAITING_FILE } from '../driver/steps/owner/records.mjs';
import { fakeGithub, standInGh } from './forge-owner-fakes.mjs';
import { testCase } from './cases.mjs';

const command = fileURLToPath(new URL('../bin/godspeed-forge.mjs', import.meta.url));
const home = await mkdtemp(join(tmpdir(), 'forge-cli-'));
const forge = (...args) => spawnSync(process.execPath, [command, ...args], {
  env: { ...process.env, HOME: home }, input: '', encoding: 'utf8', timeout: 30000
});

testCase('the command without a repository prints how to run it and exits 1');
const usage = forge();
assert.deepEqual([usage.status, usage.stdout, usage.stderr], [1, '', 'Run godspeed-forge setup owner/repository.\n']);

testCase('a repository name not in the form owner/repository stops plainly with exit 1');
const badName = forge('setup', 'bad name');
assert.deepEqual([badName.status, badName.stdout, badName.stderr], [1,
  'Setup stopped because the repository name is not in the form owner/repository. Try setup again with a name in that form.\n', '']);

testCase('an empty settings file stops plainly with exit 1');
const settings = join(home, '.godspeed/forge/config.json');
await mkdir(join(home, '.godspeed/forge'), { recursive: true });
await writeFile(settings, '', { mode: 0o600 });
const empty = forge('setup', 'owner/repo');
assert.deepEqual([empty.status, empty.stdout, empty.stderr], [1,
  'Setup stopped because the Forge\'s settings file on this server cannot be read. Ask me to start the Forge\'s settings afresh, and setup replaces only that file with the default settings.\n', '']);
assert.equal(await readFile(settings, 'utf8'), '');

testCase('--start-afresh names one file setup replaces, and anything else after the repository prints how to run it');
for (const extra of [['--start-afresh'], ['--start-afresh', 'everything'], ['--start-afresh', 'settings', 'mission'], ['settings']]) {
  const refused = forge('setup', 'owner/repo', ...extra);
  assert.deepEqual([refused.status, refused.stdout, refused.stderr], [1, '', 'Run godspeed-forge setup owner/repository.\n']);
}
assert.equal(await readFile(settings, 'utf8'), '');
// The settings are replaced before the repository name is looked at, which then stops setup.
const afresh = forge('setup', 'bad name', '--start-afresh', 'settings');
assert.deepEqual([afresh.status, afresh.stdout, afresh.stderr], [1,
  'Setup stopped because the repository name is not in the form owner/repository. Try setup again with a name in that form.\n', '']);
assert.equal(JSON.parse(await readFile(settings, 'utf8')).projectsRoot, join(home, 'projects'));

testCase('the forge skill maps the words of each stop to every part setup can start afresh, and to no other');
{
  const skill = await readFile(new URL('../skills/forge/SKILL.md', import.meta.url), 'utf8');
  const rows = [...skill.matchAll(/^ *\| (.+) \| `([\w-]+)` \|$/gm)].map(([, words, part]) => [part, words]);
  assert.deepEqual(rows, Object.entries(AFRESH_PARTS).map(([part, { words }]) => [part, words]));
}

await rm(home, { recursive: true, force: true });

testCase('owner commands give their own usage for malformed arguments and request files');
{
  const root = await mkdtemp(join(tmpdir(), 'forge-request-'));
  try {
    const requestFile = join(root, 'request.json');
    for (const verb of ['status', 'plan', 'go', 'take-back']) {
      const usage = `Run godspeed-forge ${verb} owner/repository ${verb === 'plan' ? '--request FILE' : '[--request FILE]'}.\n`;
      for (const args of [[], ['   '], ['--request', requestFile], ['owner/repo', '--request'], ['owner/repo', '--other', requestFile], ['owner/repo', '--request', requestFile, 'extra']]) {
        const result = forge(verb, ...args);
        assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', usage]);
      }
      const unreadable = `The ${verb} request file must be a readable regular file containing a JSON object. ${usage}`;
      await rm(requestFile, { force: true });
      for (const json of [null, '{', 'null', '[]', '"text"']) {
        if (json !== null) await writeFile(requestFile, json);
        const result = forge(verb, 'owner/repo', '--request', requestFile);
        assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', unreadable]);
      }
      await rm(requestFile);
      assert.equal(spawnSync('mkfifo', [requestFile]).status, 0);
      const fifo = forge(verb, 'owner/repo', '--request', requestFile);
      assert.deepEqual([fifo.status, fifo.stdout, fifo.stderr], [1, '', unreadable]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

testCase('the installed setup prints a recovery command that resumes the same project with saved answers');
{
  const root = await mkdtemp(join(tmpdir(), 'forge-installed-cli-'));
  const gh = await fakeGithub();
  try {
    const repository = 'fixture-owner/recipes';
    const checkout = join(root, 'projects', repository);
    const paths = defaultPaths({ home: root });
    const workspace = join(root, 'workspace');
    await mkdir(dirname(paths.config), { recursive: true });
    await writeFile(paths.config, JSON.stringify({ projectsRoot: join(root, 'projects') }));
    await mkdir(join(workspace, '.godspeed'), { recursive: true });
    await installAddon({ source: fileURLToPath(new URL('..', import.meta.url)), paths });
    const state = projectStatePath(paths.state, repository);
    const credentials = credentialPath(paths.state, repository);
    const builder = gh.addApp(repository, 'builder');
    const replacement = gh.addApp(repository, 'builder');
    const release = gh.addApp(repository, 'release');
    const worldFile = join(root, 'apps.json');
    const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
    const saveWorld = world => writeFile(worldFile, JSON.stringify(world));
    await saveWorld({ apps: {}, available: { builder: [builder, replacement], release: [release] } });

    const env = {
      ...process.env,
      HOME: root,
      PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${new URL('./fixtures/cli-setup.mjs', import.meta.url)}`,
      FORGE_CLI_TEST_REPO: repository,
      FORGE_GITHUB_API_URL: gh.url,
      GODSPEED_WORKSPACE: workspace,
      GODSPEED_VERSION: '2.0.0-beta.24',
    };
    const invoke = (args, input = '', pause = false) => new Promise((resolve, reject) => {
      const child = execFile(paths.executable, args, {
        env: { ...env, FORGE_CLI_TEST_PAUSE: pause ? '1' : '0' }, timeout: 10000,
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') reject(error);
        else resolve({ status: error?.code ?? 0, stdout, stderr });
      });
      child.stdin.on('error', reject);
      child.stdin.end(input);
    });

    const setup = ['setup', repository];
    const factory = join(state, PROGRESS_FILE);
    const checkpoint = JSON.stringify({ proposed: ['A hosted service'], kept: ['A hosted service'], approved: true, pushed: true });
    await mkdir(state, { recursive: true });
    await writeFile(factory, checkpoint);
    const seed = await invoke(setup, 'A recipe box.\nHome cooks.\n', true);
    assert.equal(seed.status, 1, seed.stdout + seed.stderr);
    assert.match(seed.stdout, /Fixture paused after the factory checkpoint/);
    const mission = join(state, 'mission.json');
    const answers = await readFile(mission, 'utf8');
    assert.deepEqual(JSON.parse(answers), { purpose: 'A recipe box.', users: 'Home cooks.' });
    const details = join(credentials, 'builder-app.json');
    const releaseDetails = join(credentials, 'release-app.json');
    const savedRelease = await readFile(releaseDetails, 'utf8');
    await writeFile(details, '');
    const stopped = await invoke(setup);
    assert.equal(stopped.status, 1);
    assert.equal(stopped.stdout.trim().split('\n').at(-1),
      `Setup stopped because the saved details of the builder App for ${repository} on this server cannot be read. Run \`godspeed-forge setup ${repository} --start-afresh builder-app\`, and setup replaces only unreadable copies of those details it can access and then says what else the builder App needs.`);
    assert.equal(await readFile(details, 'utf8'), '');
    const recoveryCommand = stopped.stdout.match(/`(godspeed-forge setup [^`]+)`/)?.[1];
    assert.equal(recoveryCommand, `godspeed-forge setup ${repository} --start-afresh builder-app`);
    const recovery = await invoke(recoveryCommand.split(' ').slice(1));
    assert.equal(recovery.status, 1);
    assert.match(recovery.stdout, /delete the builder App for fixture-owner\/recipes in your GitHub App settings, then try setup again/);
    const world = await readJson(worldFile);
    assert.deepEqual(Object.keys(world.apps).sort(), [builder.slug, release.slug].sort());
    delete world.apps[builder.slug];
    await saveWorld(world);

    const complete = await invoke(setup);
    assert.equal(complete.status, 0, complete.stdout + complete.stderr);
    assert.ok(complete.stdout.includes(`Setup is complete for ${repository}`));
    assert.doesNotMatch(complete.stdout, /What is this software for|Who uses it|Type the numbers|Type yes to add/);
    assert.equal(await readFile(mission, 'utf8'), answers);
    assert.equal(await readFile(factory, 'utf8'), checkpoint);
    assert.equal(await readFile(releaseDetails, 'utf8'), savedRelease);
    assert.equal((await readJson(details)).slug, replacement.slug);
    const registration = await readJson(join(state, 'registration.json'));
    assert.deepEqual([registration.completed, registration.repository, registration.checkout], [true, repository, checkout]);

    testCase('the installed retry keeps each confirmed App choice during finished and unfinished setup');
    const listPath = join(checkout, APP_RECORD);
    const list = await readJson(listPath);
    const otherBuilder = { id: builder.id, slug: builder.slug, name: 'Other builder' };
    const otherRelease = { id: 9999, slug: 'other-release', name: 'Other release' };
    const both = await readJson(worldFile);
    both.apps[otherBuilder.slug] = otherBuilder;
    both.apps[otherRelease.slug] = otherRelease;
    await saveWorld(both);
    for (const finished of [true, false]) {
      if (!finished) await rm(join(state, 'registration.json'));
      await writeFile(listPath, JSON.stringify({ ...list, builder: otherBuilder, release: otherRelease }));
      const wrong = await invoke(setup, replacement.slug + '\nyes\n');
      assert.equal(wrong.status, 1);
      assert.equal(wrong.stdout.trim().split('\n').at(-1),
        `Setup stopped because your GitHub account holds two release Apps for ${repository}: "${release.name}" (${release.slug}), whose key this server holds, and "${otherRelease.name}" (${otherRelease.slug}). Setup kept both and deleted nothing. Run \`godspeed-forge setup ${repository}\` again and enter ${release.slug} when prompted to use it from now on; delete the other in your GitHub App settings whenever you like.`);
      assert.equal((await readJson(listPath)).builder.slug, replacement.slug);
      const right = await invoke(setup, release.slug + '\n');
      assert.equal(right.status, 0, right.stdout + right.stderr);
      assert.doesNotMatch(right.stdout, /Two builder Apps exist/);
      assert.equal((await readJson(listPath)).release.slug, release.slug);
      assert.deepEqual(await readJson(worldFile), both);
      assert.equal((await readJson(join(state, 'registration.json'))).completed, true);
    }

    testCase('a rejected or vanished replacement keeps the original App guard for either role');
    const replacementReply = (role, held, original, failure) => {
      const app = `"${held.name}" (${held.slug})`;
      const problem = failure === 'key-rejected'
        ? `GitHub no longer accepts the saved key of the ${role} App ${app}`
        : `the ${role} App ${app} is no longer on your GitHub account`;
      const check = failure === 'key-rejected'
        ? `Restore working credentials on this server for ${app}`
        : `Check which ${role} Apps are still on your GitHub account`;
      return `Setup stopped because ${problem}. Setup kept "${original.name}" (${original.slug}) on its saved App list. ${check}, then try setup again.`;
    };
    for (const [role, held, original, file] of [
      ['builder', replacement, otherBuilder, details], ['release', release, otherRelease, releaseDetails],
    ]) {
      const keys = await readFile(file);
      for (const failure of ['key-rejected', 'app-missing']) {
        await rm(join(state, 'registration.json'), { force: true });
        await writeFile(listPath, JSON.stringify({ ...list, [role]: original }));
        await saveWorld({ ...both, appChecks: { [held.slug]: failure } });
        const failed = await invoke(setup, held.slug + '\n');
        assert.equal(failed.status, 1);
        assert.equal(failed.stdout.trim().split('\n').at(-1), replacementReply(role, held, original, failure));
        assert.deepEqual((await readJson(listPath))[role], original);
        const after = await readJson(worldFile);
        delete after.apps[held.slug];
        await saveWorld(after);
        const retry = await invoke(setup);
        assert.equal(retry.status, 1);
        assert.match(retry.stdout, /still on your GitHub account, but this server no longer has what setup needs to use it/);
        assert.deepEqual(await readJson(worldFile), after);
        await writeFile(file, keys);
      }
    }
    const heldKeys = await Promise.all([readFile(details), readFile(releaseDetails)]);
    const retained = { ...list, builder: otherBuilder, release: otherRelease };
    await writeFile(listPath, JSON.stringify(retained));
    await saveWorld({ ...both, appChecks: { [replacement.slug]: 'key-rejected', [release.slug]: 'app-missing' } });
    const failedBoth = await invoke(setup, replacement.slug + '\n' + release.slug + '\n');
    assert.equal(failedBoth.status, 1);
    assert.equal(failedBoth.stdout.trim().split('\n').at(-1), [
      replacementReply('builder', replacement, otherBuilder, 'key-rejected'),
      replacementReply('release', release, otherRelease, 'app-missing'),
    ].join(' '));
    assert.deepEqual(await readJson(listPath), retained);
    await Promise.all([writeFile(details, heldKeys[0]), writeFile(releaseDetails, heldKeys[1])]);
    await saveWorld(both);
    await writeFile(listPath, JSON.stringify(list));
    const resumed = await invoke(setup);
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);

    testCase('the installed owner commands reach their handlers and file an approved plan');
    const idleReplies = {
      status: 'Nothing new of recipes is being built. Nothing is public yet.',
      plan: 'I did not start recipes: I need your own yes to start it. Nothing was started.',
      go: 'Nothing of recipes is waiting for your go right now.',
      'take-back': 'I have not made any version of recipes public, so there is nothing to take back.',
    };
    for (const [kind, say] of Object.entries(idleReplies)) {
      assert.deepEqual(await invoke([kind, repository]), {
        status: kind === 'status' ? 0 : 1, stdout: say + '\n', stderr: '',
      });
    }

    const words = 'Yes, start this release.';
    const item = { title: 'Sort recipes by date', outcome: 'Cooks can find their newest recipes first.', size: 'light', why: 'Cooks often return to the last recipe they added.' };
    const plan = { version: '1.0.0', summary: item.outcome, items: [item] };
    const request = join(root, 'release request.json');
    const send = (kind, file = request) => invoke([kind, repository, '--request', file]);
    for (const kind of ['plan', 'go', 'take-back']) {
      await writeFile(request, JSON.stringify({ words: ['Yes'], plan }));
      assert.deepEqual(await send(kind), { status: 1, stdout: '', stderr: 'The request must give your words as text.\n' });
    }
    for (const malformed of [[], { ...plan, version: ['1.0.0'] }, { ...plan, items: [{ ...item, size: ['light'] }] },
      { ...plan, later: { wait: 'A dark theme' } }, { ...plan, later: [2] }]) {
      await writeFile(request, JSON.stringify({ words, plan: malformed }));
      assert.deepEqual(await send('plan'), { status: 1, stdout: '', stderr: 'Give the plan as a JSON object with a version and item sizes as text. Give later as text or a list of text entries.\n' });
    }
    assert.equal(gh.repo(repository).issues.length, 0);
    plan.later = ['A dark theme.', 'A larger recipe box.'];
    await writeFile(request, JSON.stringify({ words, plan, kind: 'status', project: 'other/project' }));
    const lock = join(paths.state, 'inbox.lock');
    await mkdir(lock, { recursive: true });
    await writeFile(join(lock, 'pid'), 'broken');
    try {
      const lockProblem = `The Forge could not read the lock at ${lock}. Check that no Forge run is using it before clearing it and trying again.`;
      for (const kind of ['plan', 'go', 'take-back']) {
        assert.deepEqual(await send(kind), { status: 1, stdout: lockProblem + '\n', stderr: '' });
      }
      assert.deepEqual(await invoke(['inbox']), { status: 1, stdout: `The chat requests could not be handled: ${lockProblem}\n`, stderr: '' });
      assert.equal((await send('status')).status, 0);
    } finally {
      await rm(lock, { recursive: true });
    }
    const startedRequest = Promise.withResolvers();
    const continueRequest = Promise.withResolvers();
    gh.S.beforeRequest = async call => {
      if (call.method === 'POST' && call.path.endsWith('/issues')) {
        startedRequest.resolve();
        await continueRequest.promise;
      }
    };
    const pending = send('plan');
    try {
      await Promise.race([startedRequest.promise, pending.then(result => assert.fail(result.stdout + result.stderr)),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Plan never reached GitHub')), 5000).unref())]);
      const second = join(root, 'second.json');
      await writeFile(second, JSON.stringify({ words, plan: { ...plan, version: '2.0.0' } }));
      for (const aged of [false, true]) {
        if (aged) {
          const old = new Date(Date.now() - 31 * 60000);
          await utimes(lock, old, old);
        }
        for (const [kind, file] of [['plan', request], ['plan', second], ['go', request], ['take-back', request]]) {
          assert.deepEqual(await send(kind, file), {
            status: 1, stdout: 'The Forge is handling another request. Try again in a moment.\n', stderr: '',
          });
        }
        assert.match((await invoke(['inbox'])).stdout, /Another run is handling the chat requests/);
      }
      assert.equal((await invoke(['status', repository])).status, 0);
    } finally {
      delete gh.S.beforeRequest;
      continueRequest.resolve();
      await pending;
    }
    const started = await pending;
    assert.equal(started.status, 0, started.stdout + started.stderr);
    assert.match(started.stdout, /Started.*recipes 1\.0\.0/);
    const record = releaseRecord(paths.state, repository, plan.version);
    assert.deepEqual([record.state, record.words, record.summary], ['building', words, plan.summary]);
    assert.deepEqual(gh.repo(repository).issues.map(issue => issue.title), [item.title]);
    assert.equal(record.later, plan.later.join(' '));

    testCase('every installed owner command refuses unreadable release history');
    const releaseFile = join(forgePaths(paths.state).releaseDir(repository, record.version), 'release.json');
    const historyCalls = gh.S.calls.length;
    for (const inaccessible of [releaseFile, dirname(dirname(releaseFile))]) {
      const originalMode = inaccessible === releaseFile ? 0o600 : 0o700;
      await chmod(inaccessible, 0);
      try {
        for (const kind of ['status', 'plan', 'go', 'take-back']) {
          assert.deepEqual(await send(kind), {
            status: 1, stdout: `The Forge could not read the release history for ${repository} at ${inaccessible}. Restore access to the release history and try again.\n`, stderr: '',
          });
        }
      } finally {
        await chmod(inaccessible, originalMode);
      }
    }
    const savedHistory = await readFile(releaseFile);
    const staged = { ...record, state: 'staged', candidate: { commit: '1'.repeat(40) }, staging: { link: ' ' } };
    await saveRelease(paths.state, staged);
    assert.equal((await send('status')).status, 0);
    const allRefuseDamage = async path => {
      for (const kind of ['status', 'plan', 'go', 'take-back']) {
        assert.deepEqual(await send(kind), {
          status: 1, stdout: `The Forge could not read the release history for ${repository} at ${path}. Restore a known-good copy of the release history and try again.\n`, stderr: '',
        });
      }
    };
    for (const invalid of ['{', JSON.stringify({ ...record, repository: 'other/project' }),
      JSON.stringify({ ...record, state: 'unknown' }), JSON.stringify({ ...record, items: [null] }),
      JSON.stringify({ ...record, state: 'staged', candidate: {} }),
      JSON.stringify({ ...staged, state: 'public', public: {} }),
      JSON.stringify({ ...staged, go: { despiteFailedChecks: false }, previous: null }),
      JSON.stringify({ ...staged, go: { despiteFailedChecks: false }, liveBefore: null })]) {
      await writeFile(releaseFile, invalid);
      await allRefuseDamage(releaseFile);
    }
    await rm(releaseFile);
    assert.equal(spawnSync('mkfifo', [releaseFile]).status, 0);
    await allRefuseDamage(releaseFile);
    await rm(releaseFile);
    assert.equal((await send('status')).stdout, idleReplies.status + '\n');
    await writeFile(releaseFile, savedHistory, { mode: 0o600 });
    const linked = join(dirname(dirname(releaseFile)), '9.9.9');
    await symlink(dirname(releaseFile), linked);
    await allRefuseDamage(linked);
    await rm(linked);
    assert.equal(gh.S.calls.length, historyCalls);

    testCase('installed publication and take-back keep exact approval words and preserve unreadable facts');
    const githubRepo = gh.repo(repository);
    const commit = '1'.repeat(40);
    const previous = '2'.repeat(40);
    record.state = 'staged';
    record.candidate = { commit };
    githubRepo.refs['tags/candidate/1.0.0'] = commit;
    githubRepo.refs['heads/live'] = previous;
    gh.S.workflowShas.add(commit);
    gh.S.workflowShas.add(previous);
    const ghCommand = standInGh(gh, root);
    const settingsText = JSON.stringify({ projectsRoot: join(root, 'projects'), commands: { gh: ghCommand.command } });
    await saveRelease(paths.state, record);
    await writeFile(paths.config, settingsText);
    const settingsMessage = `The Forge could not read its settings at ${paths.config}. Put the settings in a readable regular file and try again.\n`;
    const withDeniedFile = async (file, run) => {
      await chmod(file, 0);
      try { return await run(); }
      finally { await chmod(file, 0o600); }
    };
    const refusesSettings = async kind => {
      const before = gh.S.calls.length;
      assert.deepEqual(await withDeniedFile(paths.config, () => send(kind)), { status: 1, stdout: settingsMessage, stderr: '' });
      assert.equal(gh.S.calls.length, before);
    };
    await rm(paths.config);
    assert.equal(spawnSync('mkfifo', [paths.config]).status, 0);
    for (const kind of ['go', 'take-back']) {
      assert.deepEqual(await send(kind), { status: 1, stdout: settingsMessage, stderr: '' });
    }
    assert.equal((await send('status')).status, 0);
    assert.equal((await invoke(['plan', repository])).stdout, idleReplies.plan + '\n');
    await rm(paths.config);
    await writeFile(paths.config, settingsText, { mode: 0o600 });
    assert.equal((await invoke(['inbox'])).status, 0);
    await refusesSettings('go');
    await writeFile(request, JSON.stringify({ words: '  Make it public, please.  ' }));
    const stagedHistory = await readFile(releaseFile);
    gh.S.beforeRequest = async call => {
      if (call.method === 'GET' && call.path.endsWith('/git/ref/tags/candidate/1.0.0')) {
        await writeFile(releaseFile, JSON.stringify({ ...record, repository: 'other/project' }));
      }
    };
    try {
      const refused = await send('go');
      assert.equal(refused.status, 1);
      assert.equal(refused.stdout, `The Forge could not read the release history for ${repository} at ${releaseFile}. Restore a known-good copy of the release history and try again.\n`);
      assert.deepEqual(githubRepo.releases, []);
      assert.equal(githubRepo.refs['heads/live'], previous);
    } finally {
      delete gh.S.beforeRequest;
      await writeFile(releaseFile, stagedHistory);
    }
    const facts = join(workspace, factsFile(repository));
    const savedFacts = await readFile(facts, 'utf8');
    const factsProblem = `The Forge could not update the project facts at ${factsFile(repository)}. Restore access to the project facts so the Forge can refresh them.`;
    const waiting = join(workspace, WAITING_FILE);
    await mkdir(waiting);
    const waitingProblem = `The Forge could not update the list of requests waiting for you at ${WAITING_FILE}. Restore access so the Forge can refresh it.`;
    const published = await withDeniedFile(facts, () => send('go'));
    await rm(waiting, { recursive: true });
    assert.equal(published.status, 1);
    const [publicRelease] = githubRepo.releases;
    assert.equal(published.stdout, `recipes 1.0.0 is public now: ${publicRelease.html_url} ${factsProblem} ${waitingProblem}\n`);
    assert.equal(await readFile(facts, 'utf8'), savedFacts);
    assert.equal(releaseRecord(paths.state, repository, record.version).go.words, '  Make it public, please.  ');
    assert.equal(githubRepo.refs['heads/live'], commit);
    assert.equal(ghCommand.calls().length, 1);

    await writeFile(request, JSON.stringify({ words: '  Take this one back.  ' }));
    await refusesSettings('take-back');
    const staleFacts = JSON.stringify({ public: { version: '1.0.0' }, newestPublicRelease: { version: 'v1.0.0' } });
    await writeFile(facts, staleFacts);
    const undone = await withDeniedFile(facts, () => send('take-back'));
    assert.equal(undone.status, 1);
    assert.equal(undone.stdout, `recipes 1.0.0 is taken back. No version was public before it, so none is public now, and the live copy is back where it was before. ${factsProblem}\n`);
    assert.equal(await readFile(facts, 'utf8'), staleFacts);
    assert.equal((await send('status')).stdout, idleReplies.status + '\n');
    await writeFile(facts, JSON.stringify({ ...JSON.parse(staleFacts), newestPublicRelease: { version: '0.9.0' } }));
    assert.equal((await send('status')).stdout, 'Nothing new of recipes is being built. 0.9.0 is public.\n');
    assert.equal(releaseRecord(paths.state, repository, record.version).takenBack.words, '  Take this one back.  ');
    assert.equal(githubRepo.refs['heads/live'], previous);
    assert.equal(ghCommand.calls().length, 2);

    await writeFile(request, JSON.stringify({ words, plan: { ...plan, version: '2.0.0', later: 'A dark theme.' } }));
    await writeFile(facts, '{');
    const nextPlan = await send('plan');
    assert.equal(nextPlan.status, 1);
    const damagedFacts = `The Forge could not update the project facts at ${factsFile(repository)}. The file is damaged. The next successful full driver refresh will rebuild it.`;
    assert.equal(nextPlan.stdout, `Started. recipes 2.0.0 is planned, with 1 change. I will tell you when it is ready to try. Automatic work is off, so nothing is built yet: say "run one lap" to watch the first change being made, then "turn on automatic work". ${damagedFacts}\n`);
    assert.equal(await readFile(facts, 'utf8'), '{');
    assert.equal(releaseRecord(paths.state, repository, '2.0.0').later, 'A dark theme.');
    assert.equal(githubRepo.issues.length, 2);

    testCase('go and take-back report completed remote changes when final history cannot be read');
    const next = releaseRecord(paths.state, repository, '2.0.0');
    Object.assign(next, { state: 'staged', candidate: { commit } });
    await saveRelease(paths.state, next);
    githubRepo.refs['tags/candidate/2.0.0'] = commit;
    const nextFile = join(forgePaths(paths.state).releaseDir(repository, next.version), 'release.json');
    let beforeDamage;
    async function damageDuring(method, route, kind) {
      gh.S.beforeRequest = async call => {
        if (call.method !== method || !call.path.endsWith(route)) return;
        beforeDamage = releaseRecord(paths.state, repository, next.version);
        await writeFile(nextFile, '{');
      };
      try { return await send(kind); }
      finally { delete gh.S.beforeRequest; }
    }
    const updateProblem = `The Forge could not update the release history at ${nextFile}. Reconcile the local release history with GitHub before retrying.`;
    const goWithDamage = await damageDuring('POST', '/releases', 'go');
    const versionTwo = githubRepo.releases.find(release => release.tag_name === 'v2.0.0');
    assert.equal(goWithDamage.status, 1);
    assert.equal(goWithDamage.stdout, `recipes 2.0.0 is public now: ${versionTwo.html_url} ${updateProblem}\n`);
    assert.equal(githubRepo.refs['heads/live'], commit);
    assert.equal(await readFile(nextFile, 'utf8'), '{');
    await saveRelease(paths.state, { ...beforeDamage, state: 'public', public: {
      releaseId: versionTwo.id, url: versionTwo.html_url
    } });
    const undoWithDamage = await damageDuring('PATCH', `/releases/${versionTwo.id}`, 'take-back');
    assert.equal(undoWithDamage.status, 1);
    assert.equal(undoWithDamage.stdout, `recipes 2.0.0 is taken back. No version was public before it, so none is public now, and the live copy is back where it was before. ${updateProblem}\n`);
    assert.equal(githubRepo.refs['heads/live'], previous);
    assert.equal(githubRepo.releases.find(release => release.id === versionTwo.id).prerelease, true);
    assert.equal(await readFile(nextFile, 'utf8'), '{');

  } finally {
    await gh.close();
    await rm(root, { recursive: true, force: true });
  }
}
