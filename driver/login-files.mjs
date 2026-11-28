import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

export const LOGIN_FILES = { claude: [[".claude/.credentials.json", ".credentials.json"], [".claude.json", ".claude.json"]], codex: [[".codex/auth.json", "auth.json"]] };
export const loginTargets = provider => [
  ...LOGIN_FILES[provider].map(([file]) => [file, false]),
  ...(provider === "codex" ? [[".codex/auth.json.lock", true]] : []),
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

function withLoginFile(home, file, visit, followCredential) {
  const folder = path.dirname(file);
  const dir = folder === "." ? home : fs.openSync(`${fdPath(home)}/${folder}`, O_PATH | O_DIRECTORY | O_NOFOLLOW);
  const open = name => fs.openSync(`${fdPath(dir)}/${name}`, O_PATH | O_NOFOLLOW);
  try {
    let name = path.basename(file);
    let entry = open(name);
    try {
      let st = fs.fstatSync(entry);
      if (st.isSymbolicLink() && followCredential) {
        const target = fs.readlinkSync(`${fdPath(dir)}/${name}`);
        name = path.basename(target);
        const absolute = path.join(followCredential.factoryHome, folder, name);
        if (![name, `./${name}`, absolute].includes(target) || !name || name === "." || name === ".." || name === "auth.json.lock") {
          throw new Error("expected a credential symlink to a file in the same directory");
        }
        let next;
        try { next = open(name); }
        catch (error) { throw new Error(`could not open the credential symlink target: ${error.code}`); }
        fs.closeSync(entry);
        entry = next;
        st = fs.fstatSync(entry);
        if (st.uid !== followCredential.uid) throw new Error("credential symlink target belongs to a different user");
      }
      if (!st.isFile() || st.nlink !== 1) throw new Error("expected a regular file with one link");
      visit(entry, st, path.join(folder, name));
    } finally { fs.closeSync(entry); }
  } finally { if (dir !== home) fs.closeSync(dir); }
}

function restoreFile(entry, st, uid, gid) {
  if (st.uid === uid && st.gid === gid && (st.mode & 0o7777) === 0o600) return;
  const fd = fs.openSync(fdPath(entry), O_RDONLY);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.fchownSync(fd, uid, gid);
  } finally { fs.closeSync(fd); }
}

export function prepareLogin({ factoryHome, factoryUser, loginIdentity }) {
  if (loginIdentity || process.getuid?.() !== 0 || !factoryUser) return { factoryHome, loginIdentity };
  const id = flag => {
    try { return Number(execFileSync("/usr/bin/id", [flag, "--", factoryUser], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()); }
    catch { throw new Error("could not resolve the factory account"); }
  };
  const uid = id("-u");
  if (uid === 0) return { factoryHome };
  const gid = id("-g");
  if (!path.isAbsolute(factoryHome)) throw new Error("expected an absolute factory home");
  const resolved = fs.realpathSync(factoryHome);
  const home = openDirectory(resolved);
  try {
    const { uid: owner, dev, ino } = fs.fstatSync(home, { bigint: true });
    if (owner !== BigInt(uid)) throw new Error("factory home belongs to a different user");
    return { factoryHome: resolved, loginIdentity: { uid, gid, dev: String(dev), ino: String(ino) } };
  } finally { fs.closeSync(home); }
}

function withLoginHome({ factoryHome, loginIdentity }, visit) {
  if (process.getuid?.() !== 0 || !loginIdentity) return;
  const home = openDirectory(factoryHome);
  try {
    const { uid, dev, ino } = fs.fstatSync(home, { bigint: true });
    if (uid !== BigInt(loginIdentity.uid)) throw new Error("factory home belongs to a different user");
    if (String(dev) !== loginIdentity.dev || String(ino) !== loginIdentity.ino) throw new Error("factory home was replaced");
    visit(home);
  } finally { fs.closeSync(home); }
}

export function validateLogin(login, provider) {
  const targets = {};
  withLoginHome(login, home => {
    for (const [file, lock] of loginTargets(provider)) {
      const followCredential = lock ? undefined : { factoryHome: login.factoryHome, uid: login.loginIdentity.uid };
      try {
        withLoginFile(home, file, (_entry, _st, target) => {
          if (target !== file) targets[file] = target;
        }, followCredential);
      } catch (error) {
        if (error.code !== "ENOENT") throw new Error(`Unsafe ${provider} sign-in ${file}: ${error.code || error.message}`);
      }
    }
  });
  return targets;
}

// Record the same paths the provider uses before it can refresh any credential.
export function bindLoginTargets(dir, login, provider) {
  const targets = validateLogin(login, provider);
  if (Object.keys(targets).length) {
    const file = path.join(dir, "login-targets.json");
    fs.writeFileSync(file + ".tmp", JSON.stringify(targets), { mode: 0o600, flag: "wx" });
    fs.renameSync(file + ".tmp", file);
  }
  return targets;
}

function savedLoginTargets(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, "login-targets.json"), "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; return {}; }
}

export function restoreLogins(login, provider, targets = {}) {
  let ok = true;
  const failed = (file, error) => {
    ok = false;
    console.error(`Could not restore ${provider} sign-in ${file}: ${error.code || error.message}`);
  };
  try {
    withLoginHome(login, home => {
      const { uid, gid } = login.loginIdentity;
      for (const [file] of loginTargets(provider)) {
        try {
          const target = targets[file] || file;
          if (path.dirname(target) !== path.dirname(file)) throw new Error("credential target is outside its directory");
          withLoginFile(home, target, (entry, st) => {
            if (target !== file && st.uid !== 0 && st.uid !== uid) throw new Error("credential target belongs to a different user");
            restoreFile(entry, st, uid, gid);
          });
        }
        catch (error) { if (error.code !== "ENOENT") failed(file, error); }
      }
    });
  } catch (error) { failed(login.factoryHome, error); }
  return ok;
}

// The hook outlives the installed release, which the keeper can replace while the unit is running.
export function cleanupLoginAfterStop(node, source, dir) {
  const script = path.join(dir, "restore-login.mjs");
  fs.copyFileSync(source, script, fs.constants.COPYFILE_EXCL);
  return `ExecStopPost=${[node, script, "--restore-login", dir].map(arg => JSON.stringify(arg.replace(/\$/g, () => "$$"))).join(" ")}`;
}

export const LOGIN_RESTORE_FAILED = "login-restore-failed";
export function restoreLoginOnStop(dir) {
  try {
    const job = JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
    if (restoreLogins(prepareLogin(job), job.provider, savedLoginTargets(dir))) return 0;
  } catch (error) {
    console.error(`Could not prepare sign-in restoration: ${error.code || error.message}`);
  }
  fs.writeFileSync(path.join(dir, LOGIN_RESTORE_FAILED), "");
  return 1;
}

if (process.argv[2] === "--restore-login" && process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exitCode = restoreLoginOnStop(process.argv[3]);
}
