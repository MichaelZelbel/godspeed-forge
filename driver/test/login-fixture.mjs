import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export async function loginFixture(check, { rootOwnedHome = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "forge-login-"));
  const privileged = process.getuid() === 0;
  if (process.env.FORGE_REQUIRE_PRIVILEGED_LOGIN_TESTS === "1") assert.ok(privileged, "this test requires a privileged writer");
  const user = privileged ? "nobody" : os.userInfo().username;
  const id = flag => Number(execFileSync("id", [flag, user], { encoding: "utf8" }));
  const uid = id("-u"), gid = id("-g");
  if (privileged) assert.notEqual(uid, process.getuid());
  const home = path.join(root, "factory logged in");
  const alias = path.join(root, "factory-alias");
  fs.chmodSync(root, 0o755);
  fs.mkdirSync(home);
  if (privileged && !rootOwnedHome) fs.chownSync(home, uid, gid);
  if (rootOwnedHome) {
    // The home stays with root; the factory account owns only its provider directories.
    for (const folder of [".codex", ".claude"]) {
      fs.mkdirSync(path.join(home, folder));
      if (privileged) fs.chownSync(path.join(home, folder), uid, gid);
    }
  }
  fs.symlinkSync(home, alias);
  try { await check({ root, home, alias, user, uid, gid, privileged }); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}

export function checkRefresh({ home, uid, gid, privileged }, provider, run) {
  const files = provider === "codex" ? [[".codex/auth.json", "auth.json"]]
    : [[".claude/.credentials.json", ".credentials.json"], [".claude.json", ".claude.json"]];
  const lock = path.join(home, ".codex/auth.json.lock");
  const unselected = provider === "codex" ? [".claude/.credentials.json", ".claude.json"] : [".codex/auth.json", ".codex/auth.json.lock"];
  const metadata = file => {
    const { uid, gid, ino, mode } = fs.statSync(file);
    return [uid, gid, ino, mode];
  };
  const untouched = unselected.map(relative => {
    const file = path.join(home, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "other provider", { mode: 0o644 });
    return [file, metadata(file)];
  });
  let lockInode;
  for (const outcome of ["success", "failure", "timeout", "throw"]) {
    const initial = files.map(([relative]) => {
      const target = path.join(home, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "before", { mode: 0o600 });
      if (privileged) fs.chownSync(target, uid, gid);
      return fs.statSync(target).ino;
    });
    const links = [];
    const standIn = (_cmd, _args, { env }) => {
      for (const [relative, name] of files) {
        const link = path.join(env.CODEX_HOME || env.CLAUDE_CONFIG_DIR, name);
        const target = fs.realpathSync(link);
        assert.equal(target, path.join(home, relative));
        links.push([link, fs.lstatSync(link).ino]);
        fs.writeFileSync(target + ".new", "refreshed", { mode: privileged ? 0o600 : 0o644 });
        fs.renameSync(target + ".new", target);
        assert.equal(fs.statSync(target).uid, process.getuid());
      }
      if (provider === "codex" && lockInode === undefined) {
        fs.writeFileSync(lock, "", { mode: privileged ? 0o600 : 0o644 });
        lockInode = fs.statSync(lock).ino;
      }
      if (outcome === "throw") throw new Error("spawn threw");
      if (outcome === "timeout") return { status: null, error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) };
      return { status: outcome === "success" ? 0 : 1, stdout: "OK\nRESULT: resolved" };
    };
    if (outcome === "throw") assert.throws(() => run(standIn), /spawn threw/);
    else run(standIn);
    assert.equal(links.length, files.length);
    for (const [index, [relative]] of files.entries()) {
      const [link, linkInode] = links[index];
      const target = path.join(home, relative);
      assert.equal(fs.lstatSync(link).ino, linkInode);
      assert.equal(fs.realpathSync(link), target);
      assert.notEqual(fs.statSync(target).ino, initial[index]);
      assertRestored(target);
    }
    for (const [file, before] of untouched) assert.deepEqual(metadata(file), before, file);
    if (provider === "codex") {
      assert.equal(fs.statSync(lock).ino, lockInode);
      assertRestored(lock, "r+");
    }
  }

  function assertRestored(target, flags = "r") {
    const st = fs.statSync(target);
    assert.deepEqual([st.uid, st.gid, st.mode & 0o777], [uid, gid, privileged ? 0o600 : 0o644]);
    const read = spawnSync(process.execPath, ["-e", "require('node:fs').closeSync(require('node:fs').openSync(process.argv[1], process.argv[2]))", target, flags],
      { ...(privileged ? { uid, gid } : {}), cwd: "/", env: {}, encoding: "utf8" });
    assert.equal(read.status, 0, read.stderr);
  }
}

export async function checkRestoreFailure({ home, uid }, run) {
  const file = path.join(home, ".claude.json");
  fs.writeFileSync(file, "before", { mode: 0o600 });
  fs.chownSync(file, uid, -1);
  const fchown = fs.fchownSync;
  try {
    fs.fchownSync = () => { throw Object.assign(new Error("ownership change denied"), { code: "EPERM" }); };
    await run(() => {
      fs.writeFileSync(file + ".new", "refreshed", { mode: 0o600 });
      fs.renameSync(file + ".new", file);
      return { status: 0, stdout: "OK\nRESULT: resolved" };
    });
    assert.equal(fs.statSync(file).uid, 0);
  } finally { fs.fchownSync = fchown; }
}
