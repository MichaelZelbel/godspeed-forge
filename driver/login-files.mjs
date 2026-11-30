import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

export const LOGIN_FILES = { claude: [[".claude/.credentials.json", ".credentials.json"], [".claude.json", ".claude.json"]], codex: [[".codex/auth.json", "auth.json"]] };
// Expose persistent provider customizations in the scoped home. Credential links are bound separately.
export function linkProviderConfig(provider, persistentHome, scopedHome) {
  const [files, folders] = provider === "claude"
    ? [["settings.json", "CLAUDE.md"], ["skills", "agents", "commands"]]
    : [["config.toml", "AGENTS.md", "AGENTS.override.md"], ["skills", "prompts", "rules"]];
  for (const [entries, type] of [[files, "isFile"], [folders, "isDirectory"]]) {
    for (const name of entries) {
      const source = path.resolve(persistentHome, name);
      const destination = path.join(scopedHome, name);
      if (!fs.lstatSync(destination, { throwIfNoEntry: false }) && fs.statSync(source, { throwIfNoEntry: false })?.[type]()) {
        fs.symlinkSync(source, destination);
      }
    }
  }
}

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

const directoryIdentity = dir => {
  const { dev, ino, birthtimeNs } = fs.fstatSync(dir, { bigint: true });
  return { dev: String(dev), ino: String(ino), birthtimeNs: String(birthtimeNs) };
};

function sameDirectory(current, saved, allowRemount = false) {
  if (current.ino !== saved.ino) return false;
  // An inode number alone is only meaningful on the original device. After a remount,
  // also require the saved creation time. Old records and filesystems without it stay device-bound.
  const hasBirthtime = !!saved.birthtimeNs && saved.birthtimeNs !== "0";
  if (hasBirthtime && current.birthtimeNs !== saved.birthtimeNs) return false;
  return current.dev === saved.dev || (allowRemount && hasBirthtime);
}

function openProviderDirectory(home, folder) {
  if (!folder || folder === "." || path.isAbsolute(folder) || path.normalize(folder) !== folder || folder.startsWith("../") || folder === "..") {
    throw new Error("provider directory is outside the factory home");
  }
  const parts = folder.split(path.sep);
  let dir = home;
  try {
    for (const part of parts) {
      const next = fs.openSync(`${fdPath(dir)}/${part}`, O_PATH | O_DIRECTORY | O_NOFOLLOW);
      if (dir !== home) fs.closeSync(dir);
      dir = next;
    }
    return dir;
  } catch (error) {
    if (dir !== home) fs.closeSync(dir);
    throw error;
  }
}

function openBoundProviderDirectory(home, login, provider, folder, binding, allowRemount) {
  const external = path.isAbsolute(folder);
  const dir = external ? openDirectory(folder) : openProviderDirectory(home, folder);
  try {
    const identity = directoryIdentity(dir);
    if (binding && !sameDirectory(identity, binding, allowRemount)) {
      throw new Error("provider directory was replaced");
    }
    if (external) {
      const { uid, mode } = fs.fstatSync(dir);
      if (uid !== login.loginIdentity.uid || (mode & 0o022)) {
        throw new Error(`external ${provider === "codex" ? "Codex" : "Claude"} directory must be owned by the factory account and deny group and other write access`);
      }
    }
    return { dir, identity };
  } catch (error) {
    fs.closeSync(dir);
    throw error;
  }
}

function isLocalCredentialTarget(dir, target) {
  if (target.endsWith("/")) return false;
  // Keep the link's original traversal, including relative '..' and home aliases.
  // Open the file itself through the verified directory descriptor.
  const parentPath = path.dirname(target);
  const parent = fs.statSync(path.isAbsolute(target) ? parentPath : `${fdPath(dir)}/${parentPath}`,
    { bigint: true, throwIfNoEntry: false });
  const directory = fs.fstatSync(dir, { bigint: true });
  return parent?.dev === directory.dev && parent.ino === directory.ino;
}

function withLoginFile(dir, name, visit, credentialUid) {
  const open = name => fs.openSync(`${fdPath(dir)}/${name}`, O_PATH | O_NOFOLLOW);
  let entry = open(name);
  try {
    let st = fs.fstatSync(entry);
    if (st.isSymbolicLink() && credentialUid !== undefined) {
      const target = fs.readlinkSync(`${fdPath(dir)}/${name}`);
      name = path.basename(target);
      if (!name || name === "." || name === ".." || name === "auth.json.lock" ||
          !isLocalCredentialTarget(dir, target)) {
        throw new Error("expected a credential symlink to a file in the same directory");
      }
      let next;
      try { next = open(name); }
      catch (error) { throw new Error(`could not open the credential symlink target: ${error.code}`); }
      fs.closeSync(entry);
      entry = next;
      st = fs.fstatSync(entry);
      if (st.uid !== 0 && st.uid !== credentialUid) throw new Error("credential symlink target belongs to a different user");
    }
    if (!st.isFile() || st.nlink !== 1) throw new Error("expected a regular file with one link");
    visit(entry, st, name);
  } finally { fs.closeSync(entry); }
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
    const { uid: owner } = fs.fstatSync(home, { bigint: true });
    // A root-owned home is as safe as the factory's own: only root can swap its entries.
    if (owner !== BigInt(uid) && owner !== 0n) throw new Error("factory home belongs to a different user");
    return { factoryHome: resolved, loginIdentity: { uid, gid, homeUid: Number(owner), ...directoryIdentity(home) } };
  } finally { fs.closeSync(home); }
}

function withLoginHome({ factoryHome, loginIdentity }, visit, allowRemount) {
  if (process.getuid?.() !== 0 || !loginIdentity) return;
  const home = openDirectory(factoryHome);
  try {
    const { uid } = fs.fstatSync(home, { bigint: true });
    // The home must still have the owner it had when the run was prepared.
    if (uid !== BigInt(loginIdentity.homeUid ?? loginIdentity.uid)) throw new Error("factory home belongs to a different user");
    const identity = directoryIdentity(home);
    if (!sameDirectory(identity, loginIdentity, allowRemount)) throw new Error("factory home was replaced");
    visit(home, identity.dev !== loginIdentity.dev);
  } finally { fs.closeSync(home); }
}

export function validateLogin(login, provider) {
  // Use canonical paths for the provider links and remember the directory inode for cleanup.
  const targets = {};
  withLoginHome(login, home => {
    for (const [file, lock] of loginTargets(provider)) {
      const folder = path.dirname(file);
      let dir = home;
      try {
        let targetFolder = folder;
        if (folder !== ".") {
          const binding = targets.directory;
          if (binding) targetFolder = binding.path;
          else {
            const configured = `${fdPath(home)}/${folder}`;
            const configuredEntry = fs.lstatSync(configured, { throwIfNoEntry: false });
            if (!configuredEntry) continue;
            if (configuredEntry.isSymbolicLink()) {
              const resolved = fs.realpathSync.native(configured);
              const relative = path.relative(login.factoryHome, resolved);
              targetFolder = relative === ".." || relative.startsWith("../") ? resolved : relative;
            }
          }
          const opened = openBoundProviderDirectory(home, login, provider, targetFolder, binding);
          dir = opened.dir;
          targets.directory = { path: targetFolder, ...opened.identity };
        }
        const credentialUid = lock ? undefined : login.loginIdentity.uid;
        let name = path.basename(file);
        try { withLoginFile(dir, name, (_entry, _st, target) => { name = target; }, credentialUid); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
        const target = path.join(targetFolder, name);
        if (target !== file) targets[file] = target;
      } catch (error) {
        throw new Error(`Unsafe ${provider} sign-in ${file}: ${error.code || error.message}`);
      } finally { if (dir !== home) fs.closeSync(dir); }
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

export function savedLoginTargets(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, "login-targets.json"), "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; return {}; }
}

export function restoreLogins(login, provider, targets = {}, { allowRemount = false } = {}) {
  let ok = true;
  const failed = (file, error) => {
    ok = false;
    console.error(`Could not restore ${provider} sign-in ${file}: ${error.code || error.message}`);
  };
  try {
    withLoginHome(login, (home, remounted) => {
      const { uid, gid } = login.loginIdentity;
      for (const [file] of loginTargets(provider)) {
        const folder = path.dirname(file);
        const binding = folder === "." ? undefined : targets.directory;
        let dir = home;
        try {
          const target = targets[file] || file;
          const expectedFolder = binding?.path || folder;
          if (path.dirname(target) !== expectedFolder) throw new Error("credential target is outside its directory");
          if (folder !== ".") {
            if (remounted && !binding) throw new Error("provider directory was not recorded before the remount");
            dir = openBoundProviderDirectory(home, login, provider, expectedFolder, binding, allowRemount).dir;
          }
          withLoginFile(dir, path.basename(target), (entry, st) => {
            if (path.basename(target) !== path.basename(file) && st.uid !== 0 && st.uid !== uid) {
              throw new Error("credential target belongs to a different user");
            }
            restoreFile(entry, st, uid, gid);
          });
        } catch (error) {
          if (error.code !== "ENOENT" || (binding && dir === home)) failed(file, error);
        } finally { if (dir !== home) fs.closeSync(dir); }
      }
    }, allowRemount);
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
export function restoreLoginOnStop(dir, { job, allowRemount = false } = {}) {
  try {
    job ??= JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
    if (restoreLogins(prepareLogin(job), job.provider, savedLoginTargets(dir), { allowRemount })) return 0;
  } catch (error) {
    console.error(`Could not prepare sign-in restoration: ${error.code || error.message}`);
  }
  fs.writeFileSync(path.join(dir, LOGIN_RESTORE_FAILED), "");
  return 1;
}

if (process.argv[2] === "--restore-login" && process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exitCode = restoreLoginOnStop(process.argv[3]);
}
