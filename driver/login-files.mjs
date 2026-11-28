import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

export const LOGIN_FILES = { claude: [[".claude/.credentials.json", ".credentials.json"], [".claude.json", ".claude.json"]], codex: [[".codex/auth.json", "auth.json"]] };
export const CODEX_LOCK = ".codex/auth.json.lock";
export const loginTargets = provider => [
  ...LOGIN_FILES[provider].map(([file]) => file),
  ...(provider === "codex" ? [CODEX_LOCK] : []),
];

const fdPath = fd => `/proc/self/fd/${fd}`;
// Linux O_PATH opens an inode for inspection without opening a device or blocking on a pipe.
const O_PATH = 0o10000000;
const { O_DIRECTORY, O_NOFOLLOW, O_RDONLY } = fs.constants;

function openDirectory(dir) {
  if (dir === "/") return fs.openSync(dir, O_PATH | O_DIRECTORY);
  const parent = openDirectory(path.dirname(dir));
  try { return fs.openSync(`${fdPath(parent)}/${path.basename(dir)}`, O_PATH | O_DIRECTORY | O_NOFOLLOW); }
  finally { fs.closeSync(parent); }
}

function restoreFile(home, file, uid, gid) {
  const folder = path.dirname(file);
  const dir = folder === "." ? home : fs.openSync(`${fdPath(home)}/${folder}`, O_PATH | O_DIRECTORY | O_NOFOLLOW);
  try {
    const entry = fs.openSync(`${fdPath(dir)}/${path.basename(file)}`, O_PATH | O_NOFOLLOW);
    try {
      const st = fs.fstatSync(entry);
      if (!st.isFile() || st.nlink !== 1) throw new Error("expected a regular file with one link");
      if (st.uid === uid && st.gid === gid && (st.mode & 0o7777) === 0o600) return;
      const fd = fs.openSync(fdPath(entry), O_RDONLY);
      try {
        fs.fchmodSync(fd, 0o600);
        fs.fchownSync(fd, uid, gid);
      } finally { fs.closeSync(fd); }
    } finally { fs.closeSync(entry); }
  } finally { if (dir !== home) fs.closeSync(dir); }
}

export function restoreLogins({ factoryHome, factoryUser, provider }) {
  if (process.getuid?.() !== 0 || !factoryUser) return true;
  let ok = true;
  const failed = (file, error) => {
    ok = false;
    console.error(`Could not restore ${provider} sign-in ${file}: ${error.code || error.message}`);
  };
  let home;
  try {
    if (!path.isAbsolute(factoryHome)) throw new Error("expected an absolute factory home");
    const id = flag => {
      try { return Number(execFileSync("/usr/bin/id", [flag, "--", factoryUser], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()); }
      catch { throw new Error("could not resolve the factory account"); }
    };
    const uid = id("-u");
    if (uid === 0) return true;
    const gid = id("-g");
    home = openDirectory(path.resolve(factoryHome));
    if (fs.fstatSync(home).uid !== uid) throw new Error("factory home belongs to a different user");
    for (const file of loginTargets(provider)) {
      try { restoreFile(home, file, uid, gid); }
      catch (error) { if (error.code !== "ENOENT") failed(file, error); }
    }
  } catch (error) { failed(factoryHome, error); }
  finally { if (home !== undefined) fs.closeSync(home); }
  return ok;
}

export const cleanupLoginAfterStop = (node, script, dir) => `ExecStopPost=${[node, script, "--restore-login", dir].map(arg => JSON.stringify(arg.replace(/\$/g, () => "$$"))).join(" ")}`;
