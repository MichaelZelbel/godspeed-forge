// External setup services for the installed CLI test. Setup and its saved files are real.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.env.HOME;
const repository = process.env.FORGE_CLI_TEST_REPO;
const installed = pathToFileURL(join(root, '.godspeed/addons/godspeed-forge') + '/').href;
const { FACTORY_REVISION } = await import(new URL('lib/constants.mjs', installed));
const { SetupStop } = await import(new URL('lib/setup.mjs', installed));
const { createFactorySetup } = await import(new URL('lib/factory-setup.mjs', installed));
const worldFile = join(root, 'apps.json');
const readWorld = async () => JSON.parse(await readFile(worldFile, 'utf8'));

globalThis.forgeCliTest = {
  signIn: async () => 'claude',
  start: () => assert.fail('unexpected child start'),
  stopRunning: () => {},
  run: async (command, args, { cwd } = {}) => {
    if (command === 'gh' && args[0] === 'api') return { stdout: 'User' };
    if (command === 'gh' || (command === 'git' && args[0] === 'clone')) {
      await mkdir(join(args.at(-1), '.git'), { recursive: true });
    }
    if (command === 'git' && args[0] === 'remote') return { stdout: `https://github.com/${repository}.git\n` };
    if (command === 'git' && args[0] === 'rev-parse') return { stdout: FACTORY_REVISION };
    if (command === 'python3' && args[1] === 'init') {
      await mkdir(join(cwd, 'factory'), { recursive: true });
      await mkdir(join(cwd, '.factory'), { recursive: true });
      await writeFile(join(cwd, '.factory/consumer.json'), '{}');
      await writeFile(join(cwd, 'factory/consumer.py'), '# fixture\n');
      await writeFile(join(cwd, 'MISSION.md'), '# Mission\n', { flag: 'wx' }).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
    }
    return { stdout: '' };
  },
  createGithubAdapter: () => {
    let kind;
    return {
      begin: async (_manifest, options) => {
        kind = options.kind;
        return { url: `https://example.test/${kind}` };
      },
      callback: async () => kind,
      exchange: async role => {
        const world = await readWorld();
        const app = world.available[role].shift();
        assert.ok(app, `unexpected new ${role} App`);
        world.apps[app.slug] = app;
        await writeFile(worldFile, JSON.stringify(world));
        return app;
      },
      appExists: async ({ slug }) => Boolean((await readWorld()).apps[slug]),
      appStatus: async ({ credentials: { slug } }) => {
        const world = await readWorld();
        return world.appChecks?.[slug] ?? (world.apps[slug] ? 'installed' : 'app-missing');
      },
      install: async () => true,
    };
  },
  createFactorySetup: () => {
    const finish = createFactorySetup();
    return async context => {
      await finish(context);
      if (process.env.FORGE_CLI_TEST_PAUSE === '1') throw new SetupStop('Fixture paused after the factory checkpoint.', 'fixture');
    };
  },
  driverAfterSetup: async () => {},
  runDriverCommand: () => assert.fail('unexpected driver invocation'),
  watchLines: async () => ({ lines: [] }),
};

const replacements = new Map([
  ['lib/signin.mjs', ['signIn']],
  ['lib/process.mjs', ['run', 'start', 'stopRunning']],
  ['lib/github-adapter.mjs', ['createGithubAdapter']],
  ['lib/factory-setup.mjs', ['createFactorySetup']],
  ['driver/cli.mjs', ['driverAfterSetup', 'runDriverCommand']],
  ['lib/watch.mjs', ['watchLines']],
]);
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (resolved.url.startsWith(installed) && replacements.has(resolved.url.slice(installed.length))) {
      return { ...resolved, url: resolved.url + '?fixture' };
    }
    return resolved;
  },
  load(url, context, nextLoad) {
    if (!url.endsWith('?fixture')) return nextLoad(url, context);
    const original = url.slice(0, -'?fixture'.length);
    const names = replacements.get(original.slice(installed.length));
    const exports = names.map(name => `export const ${name} = globalThis.forgeCliTest.${name};`);
    return { format: 'module', source: [`export * from '${original}?original';`, ...exports].join('\n'), shortCircuit: true };
  },
});
