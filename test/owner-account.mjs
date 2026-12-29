// What the tests of "everything root does in an account's folder is done as that account" share. They need real root and
// a real second account on Linux: with FORGE_TEST_AS_ROOT=1, as root, this makes a throwaway account (and removes it when
// the test ends). On GitHub's machines a test file starts itself that way (asRoot). Anywhere else the cases say that they
// were not run here.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const linux = process.platform === 'linux';
export const root = linux && process.getuid() === 0;
export const forOther = root && process.env.FORGE_TEST_AS_ROOT === '1';

const command = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  assert.equal(r.status, 0, `${cmd} ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
export { command };

export let account = null;
if (forOther) {
  const name = `forge-own-${process.pid}`;
  command('useradd', ['--create-home', '--shell', '/bin/bash', name]);
  // userdel refuses an account that still runs something.
  process.on('exit', () => { spawnSync('pkill', ['-KILL', '-u', name]); spawnSync('userdel', ['--remove', name]); });
  account = { name, uid: Number(command('id', ['-u', name])), gid: Number(command('id', ['-g', name])), home: `/home/${name}` };
}

// A folder of the account's, under a folder of root's (as a Godspeed folder is), and a folder only root may enter.
export function world(cleanups) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-own-'));
  cleanups.push(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const workspace = path.join(top, 'workspace'), secret = path.join(top, 'roots');
  fs.mkdirSync(path.join(workspace, '.godspeed'), { recursive: true });
  command('chown', ['-R', `${account.uid}:${account.gid}`, workspace]);
  fs.mkdirSync(secret, { mode: 0o700 });
  fs.chmodSync(secret, 0o700);
  return { top, workspace, secret, owner: { uid: account.uid, gid: account.gid } };
}

// Not a case that only runs on root's machine: a plain state to compare after the code has run.
export const state = () => ({ euid: process.geteuid(), egid: process.getegid(), uid: process.getuid(), gid: process.getgid(), groups: [...process.getgroups()].sort((a, b) => a - b), cwd: process.cwd() });

// A case that needs real root and a throwaway account.
export async function ownerCase(name, fn, cleanups = []) {
  if (!forOther) return console.log('  not run here: it needs root on Linux and a throwaway account (FORGE_TEST_AS_ROOT=1)');
  try { await fn(); } finally { for (const clean of cleanups.splice(0).reverse()) clean(); }
}

// The last case of a file: all of it again as root, for a throwaway account, on GitHub's machines.
export function asRoot(file) {
  if (linux && !root && process.env.GITHUB_ACTIONS === 'true') {
    const r = spawnSync('sudo', ['-n', 'env', 'FORGE_TEST_AS_ROOT=1', `PATH=${process.env.PATH}`, process.execPath, fileURLToPath(file)], { encoding: 'utf8', timeout: 300000 });
    console.log(`${r.stdout}${r.stderr}`.trim().split('\n').map(l => `  as root: ${l}`).join('\n'));
    assert.equal(r.status, 0, 'the run as root');
  } else console.log('  not run here: GitHub\'s machines do it');
}
