// The owner commands, including setup recovery through the installed executable.
// test cases: 9
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AFRESH_PARTS } from '../lib/setup.mjs';
import { credentialPath, defaultPaths, projectStatePath } from '../lib/config.mjs';
import { installAddon } from '../lib/install/install.mjs';
import { APP_RECORD } from '../lib/github-apps.mjs';
import { PROGRESS_FILE } from '../lib/factory-setup.mjs';
import { dispatch } from '../lib/owner/index.mjs';
import { releaseRecord } from '../driver/steps/owner/records.mjs';
import { fakeGithub, standInBridge } from './forge-owner-fakes.mjs';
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
      const usage = `Run godspeed-forge ${verb} owner/repository [--request FILE].\n`;
      for (const args of [[], ['--request', requestFile], ['owner/repo', '--request'], ['owner/repo', '--other', requestFile], ['owner/repo', '--request', requestFile, 'extra']]) {
        const result = forge(verb, ...args);
        assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', usage]);
      }
      const unreadable = `The ${verb} request file must be a readable JSON object. ${usage}`;
      await rm(requestFile, { force: true });
      for (const json of [null, '{', 'null', '[]', '"text"']) {
        if (json !== null) await writeFile(requestFile, json);
        const result = forge(verb, 'owner/repo', '--request', requestFile);
        assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', unreadable]);
      }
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
    assert.match(stopped.stdout, /saved details of the builder App.*cannot be read/);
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

    testCase('the installed setup tells the owner to retry with the held App slug and keeps both Apps');
    const listPath = join(checkout, APP_RECORD);
    const list = await readJson(listPath);
    const other = { id: builder.id, slug: builder.slug, name: 'Other builder' };
    list.builder = other;
    const both = await readJson(worldFile);
    both.apps[other.slug] = other;
    await saveWorld(both);
    await writeFile(listPath, JSON.stringify(list));
    const wrong = await invoke(setup, 'yes\n');
    assert.equal(wrong.status, 1);
    assert.ok(wrong.stdout.includes(`Run \`godspeed-forge setup ${repository}\` again and enter ${replacement.slug} when prompted`));
    const right = await invoke(setup, replacement.slug + '\n');
    assert.equal(right.status, 0, right.stdout + right.stderr);
    assert.ok(right.stdout.includes(`already set up for ${repository}`));
    assert.equal((await readJson(listPath)).builder.slug, replacement.slug);
    assert.deepEqual(await readJson(worldFile), both);

    testCase('the installed owner commands return the dispatcher replies and file an approved plan');
    const context = { paths, config: {}, gs: standInBridge(), now: Date.now(), log: () => {} };
    for (const kind of ['status', 'plan', 'go', 'take-back']) {
      const reply = await dispatch({ kind, project: repository }, context);
      assert.deepEqual(await invoke([kind, repository]), {
        status: reply.ok ? 0 : 1, stdout: reply.say + '\n', stderr: '',
      });
    }

    const words = 'Yes, start this release.';
    const item = { title: 'Sort recipes by date', outcome: 'Cooks can find their newest recipes first.', size: 'light', why: 'Cooks often return to the last recipe they added.' };
    const plan = { version: '1.0.0', summary: item.outcome, items: [item] };
    const request = join(root, 'release request.json');
    await writeFile(request, JSON.stringify({ words, plan, kind: 'status', project: 'other/project' }));
    const started = await invoke(['plan', repository, '--request', request]);
    assert.equal(started.status, 0, started.stdout + started.stderr);
    assert.match(started.stdout, /Started.*recipes 1\.0\.0/);
    const record = releaseRecord(paths.state, repository, plan.version);
    assert.deepEqual([record.state, record.words, record.summary], ['building', words, plan.summary]);
    assert.deepEqual(gh.repo(repository).issues.map(issue => issue.title), [item.title]);
  } finally {
    await gh.close();
    await rm(root, { recursive: true, force: true });
  }
}
