import { readFile } from 'node:fs/promises';
import { defaultPaths, defaults, readConfig } from '../config.mjs';
import { GodspeedStop, openGodspeed } from '../godspeed.mjs';
import { dispatch, SAY } from './index.mjs';

async function ownerConfig(path) {
  try {
    const saved = await readConfig(path);
    if (saved.state === 'readable') return saved.value;
  } catch {}
  return defaults();
}

export async function runOwnerCommand(kind, project, args) {
  const usage = `Run godspeed-forge ${kind} owner/repository [--request FILE].`;
  if (!project || project.startsWith('-') || (args.length && (args.length !== 2 || args[0] !== '--request' || !args[1]))) {
    console.error(usage);
    return 1;
  }

  const request = { kind, project };
  if (args.length) {
    try {
      const payload = JSON.parse(await readFile(args[1], 'utf8'));
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error();
      const { words, plan } = payload;
      Object.assign(request, { words, plan });
    } catch {
      console.error(`The ${kind} request file must be a readable JSON object. ${usage}`);
      return 1;
    }
  }

  try {
    const paths = defaultPaths();
    const gs = await openGodspeed({ stateDir: paths.state });
    const config = await ownerConfig(paths.config);
    const result = await dispatch(request, { gs, config, paths, now: Date.now(), log: line => console.error(line) });
    console.log(result.say);
    return result.ok ? 0 : 1;
  } catch (error) {
    console.log(error instanceof GodspeedStop ? error.message : SAY.failed);
    return 1;
  }
}
