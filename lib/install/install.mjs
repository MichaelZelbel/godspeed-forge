import { cp, mkdir, rename, rm, symlink } from 'node:fs/promises';
import nodeFs from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { defaultPaths, installDefaults } from '../config.mjs';
import { DONE, INBOX, OUTBOX, PROJECTS } from '../inbox.mjs';
import { installAssistantPlugin } from './assistant-plugin.mjs';

// The setup skill of releases before 0.2.0. The forge skill does its job now, and two skills that both answer "set up
// the Forge" would leave the assistant unsure which to use, so the old one goes when it is the one the Forge put there.
const OLD_SETUP_SKILL = 'skills/forge-setup';
export function removeOldSetupSkill(gs, fs = nodeFs) {
  const folder = gs.workspacePath(OLD_SETUP_SKILL);
  let names;
  try { names = fs.readdirSync(folder); } catch { return false; }
  const text = gs.readWorkspaceFile(`${OLD_SETUP_SKILL}/SKILL.md`);
  const ours = names.length === 1 && names[0] === 'SKILL.md' && typeof text === 'string'
    && /^---\r?\nname: forge-setup\r?\n/.test(text) && text.includes('godspeed-forge setup owner/repository');
  if (!ours) return false;
  fs.rmSync(folder, { recursive: true, force: true });
  return true;
}

// Puts a fresh copy of one of the add-on's folders in place of the old one, so a file an earlier release had and this one
// dropped is gone (0.4.0 removed the driver's AI helpers, keeper and dead-man: a copy over the old folder would leave them
// there, and the driver install copies the add-on's driver folder onto the server). The copy is made next to the old
// folder and swapped in, so the folder is never missing for longer than two renames.
export async function replaceFolder(from, to, filter) {
  if (resolve(from) === resolve(to)) return;
  const fresh = `${to}.new-${process.pid}`, old = `${to}.old-${process.pid}`;
  await rm(fresh, { recursive: true, force: true });
  await cp(from, fresh, { recursive: true, force: true, ...(filter ? { filter: file => filter(file) } : {}) });
  let moved = false;
  try { await rename(to, old); moved = true; } catch (error) { if (error.code !== 'ENOENT') { await rm(fresh, { recursive: true, force: true }); throw error; } }
  try { await rename(fresh, to); } catch (error) { if (moved) await rename(old, to).catch(() => {}); await rm(fresh, { recursive: true, force: true }); throw error; }
  if (moved) await rm(old, { recursive: true, force: true });
}

// Copies the add-on into paths.addon, links its command, writes the default settings once, and, through the bridge to
// Godspeed (gs), gives the owner's Godspeed the forge skill and the folders the chat and the Forge talk through.
export async function installAddon({ source, paths = defaultPaths(), gs, run }) {
  await mkdir(paths.addon, { recursive: true });
  for (const directory of ['bin', 'lib', 'skills']) await replaceFolder(join(source, directory), join(paths.addon, directory));
  // the factory driver, without its tests
  const driverTests = join(source, 'driver', 'test');
  await replaceFolder(join(source, 'driver'), join(paths.addon, 'driver'), file => { const inside = relative(driverTests, file); return inside.startsWith('..') || isAbsolute(inside); });
  for (const file of ['README.md', 'INSTALL-FOR-ASSISTANTS.md', 'LICENSE', 'VERSION', 'disk-keeper.json']) {
    await cp(join(source, file), join(paths.addon, file), { force: true });
  }
  if (gs) {
    gs.installSkill('forge', join(source, 'skills', 'forge'));
    await installAssistantPlugin(gs, source, run ? { run } : {});
    removeOldSetupSkill(gs);
    for (const rel of [INBOX, DONE, OUTBOX, PROJECTS]) gs.makeWorkspaceFolder(rel);
  }
  await mkdir(dirname(paths.executable), { recursive: true });
  try {
    await symlink(join(paths.addon, 'bin/godspeed-forge.mjs'), paths.executable);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  await installDefaults(paths.config);
  return paths;
}
