import fs, { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultPaths, defaults, readConfig } from '../config.mjs';
import { GodspeedStop, openGodspeed } from '../godspeed.mjs';
import { InboxLockError, takeInboxLock } from '../inbox.mjs';
import { dispatch, SAY } from './index.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

async function readRegularText(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error();
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

function validPlanPayload(plan) {
  if (plan === undefined) return true;
  if (!object(plan)) return false;
  const { version, items, later } = plan;
  return (version === undefined || typeof version === 'string')
    && (!Array.isArray(items) || items.every(item => typeof item?.size === 'string'))
    && (later === undefined || typeof later === 'string' || (Array.isArray(later) && later.every(item => typeof item === 'string')));
}

export async function runOwnerCommand(kind, project, args) {
  const usage = `Run godspeed-forge ${kind} owner/repository ${kind === 'plan' ? '--request FILE' : '[--request FILE]'}.`;
  if (!project?.trim() || project.trimStart().startsWith('-') || (args.length && (args.length !== 2 || args[0] !== '--request' || !args[1]))) {
    console.error(usage);
    return 1;
  }

  const request = { kind, project };
  if (args.length) {
    let payload;
    try {
      payload = JSON.parse(await readRegularText(args[1]));
      if (!object(payload)) throw new Error();
    } catch {
      console.error(`The ${kind} request file must be a readable regular file containing a JSON object. ${usage}`);
      return 1;
    }
    const { words, plan } = payload;
    if (kind !== 'status' && words !== undefined && typeof words !== 'string') {
      console.error('The request must give your words as text.');
      return 1;
    }
    if (kind === 'plan' && !validPlanPayload(plan)) {
      console.error('Give the plan as a JSON object with a version and item sizes as text. Give later as text or a list of text entries.');
      return 1;
    }
    Object.assign(request, { words, plan });
  }

  let release;
  try {
    const paths = defaultPaths();
    let config = defaults();
    if (kind === 'go' || kind === 'take-back') {
      const saved = await readConfig(paths.config, { readText: readRegularText }).catch(() => null);
      if (saved?.state === 'readable') config = saved.value;
      else if (saved?.state !== 'missing') {
        console.log(`The Forge could not read its settings at ${paths.config}. Put the settings in a readable regular file and try again.`);
        return 1;
      }
    }
    if (kind !== 'status') {
      release = takeInboxLock(fs, join(paths.state, 'inbox.lock'));
      if (!release) {
        console.log('The Forge is handling another request. Try again in a moment.');
        return 1;
      }
    }
    const gs = await openGodspeed({ stateDir: paths.state });
    const result = await dispatch(request, { gs, config, paths, now: Date.now(), log: line => console.error(line) });
    console.log(result.say);
    return result.ok ? 0 : 1;
  } catch (error) {
    console.log(error instanceof GodspeedStop || error instanceof InboxLockError ? error.message : SAY.failed);
    return 1;
  } finally {
    release?.();
  }
}
