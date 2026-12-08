// Loaded into every node process the test suite starts (test/run.sh adds it to NODE_OPTIONS, beside no-network.mjs):
// every temporary folder the process makes with mkdtemp under the system's temporary folder is removed when the
// process ends, whether its test passed, failed or threw. A test that makes one and forgets it would otherwise leave
// it behind for good, and the suite runs on the factory's own server, where such folders once filled the disk.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const made = new Set();
const root = () => { try { return fs.realpathSync(os.tmpdir()); } catch { return os.tmpdir(); } };
const note = dir => {
  try {
    const full = path.resolve(String(dir));
    const base = root();
    if (full.startsWith(base + path.sep) || full.startsWith(os.tmpdir() + path.sep)) made.add(full);
  } catch { /* not a path */ }
  return dir;
};

const sync = fs.mkdtempSync;
fs.mkdtempSync = (...args) => note(sync.apply(fs, args));
const callback = fs.mkdtemp;
fs.mkdtemp = (...args) => {
  const done = args[args.length - 1];
  if (typeof done !== 'function') return callback.apply(fs, args);
  return callback.apply(fs, [...args.slice(0, -1), (error, dir, ...rest) => done(error, error ? dir : note(dir), ...rest)]);
};
const promised = fs.promises.mkdtemp;
fs.promises.mkdtemp = async (...args) => note(await promised.apply(fs.promises, args));
syncBuiltinESMExports();

process.on('exit', () => {
  for (const dir of made) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* it is somebody's, or gone */ }
  }
});
