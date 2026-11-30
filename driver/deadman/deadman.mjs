#!/usr/bin/env node
// The factory dead-man (architecture 5, 7, 9). A tiny program with its own timer that shares NO code with the
// factory driver. It reads plain files and the running Godspeed's /health, and applies dumb rules:
//
//   1. RELEASE: a release plan approved more than 72 hours ago (its approval time from the plan file's own history)
//      and not running on the server (the version /health reports is older), with no message about it in 24 hours:
//      one sentence to Michael through both transports. It does not read the driver's status for this.
//   2. DRIVER: the driver's status file is older than 20 minutes, or its last 3 rounds failed, or a release run filed a
//      repair request in the spool. First the deterministic rollback (the keeper's `repair`, before any AI); if the
//      driver is still unhealthy after 20 minutes a driver-repair run on Codex; after another hour one on Claude;
//      after both another hour: one sentence to Michael. A repair run may write the driver's install and never this
//      program, the journal or the units.
//   3. It keeps the driver's timer enabled (the driver does the same for this one's).
//   node factory-deadman.mjs [--dry-run]      node factory-deadman.mjs --run <dir>   (inside a repair unit)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HOUR = 3600000, MIN = 60000;
export const RULES = { ceilingHours: 72, silenceHours: 24, driverStaleMinutes: 20, failedRounds: 3, rollbackGraceMinutes: 20, repairHours: 1 };
export const defaults = (e = process.env) => ({
  RELEASES: e.DM_RELEASES || "",
  DEV: e.DM_DEV || "",
  STATUS: e.DM_STATUS || "/var/lib/godspeed/forge/driver/status.json",
  KEEPER: e.DM_KEEPER || "/var/lib/godspeed/forge/driver/keeper.json",
  NODE: e.FD_NODE || process.execPath, // server.node: the node the units run
  KEEPER_BIN: e.DM_KEEPER_BIN || "/usr/local/lib/godspeed/forge/keeper/keeper.mjs",
  SPOOL: e.DM_SPOOL || "/var/lib/godspeed/forge/spool",
  STATE: e.DM_STATE || "/var/lib/godspeed/forge/deadman/state.json",
  ACTS: e.DM_ACTS || "/var/lib/godspeed/forge/deadman/acts",
  NOTICES: e.DM_NOTICES || "",
  HEALTH: e.DM_HEALTH || e.FD_HEALTH_URL || "",
  OWNER: e.FD_OWNER_LOGIN || "",
  FACTORY_USER: e.FORGE_USER || "",
  FACTORY_HOME: e.FD_FORGE_HOME || "/home/factory",
  // the factory's checkouts: read-only for a repair run, which works on the driver (issue #157); its own copy of the list, as it shares no code
  CHECKOUTS: (() => { let m = {}; try { const v = JSON.parse(e.FD_PROJECT_CHECKOUTS || "{}"); if (v && typeof v === "object" && !Array.isArray(v)) m = v; } catch { /* none */ }
    return [...new Set([...Object.values(m), e.FD_SOURCE_CHECKOUT].filter(c => typeof c === "string" && /^\/[^\s]+$/.test(c)).map(c => path.posix.normalize(c).replace(/\/+$/, "")))]; })(),
  CLAUDE_BIN: (() => { const v = e.FD_CLAUDE_BIN || ""; try { const j = JSON.parse(v); return Array.isArray(j) ? j[0] : v; } catch { return v || `${e.FD_FORGE_HOME || "/home/factory"}/.local/bin/claude`; } })(),
  DRIVER_DIR: e.FD_LIB || "/usr/local/lib/godspeed/forge/driver",
  KEEPER_HOME: e.FD_KEEPER_HOME || "/usr/local/lib/godspeed/forge/keeper",
  STATE_DIR: e.FD_STATE_DIR || "/var/lib/godspeed/forge/driver",
  PLAN_PATTERN: e.FD_PLAN_PATTERN || "",
  TG_ENV: e.DM_TG_ENV || ((e.TG_MACHINE_ENV && fs.existsSync(e.TG_MACHINE_ENV)) ? e.TG_MACHINE_ENV : (e.TG_ENV || "")),
  WATCH_REPO: e.DM_WATCH_REPO || e.WATCH_ISSUES_REPO || e.WATCH_REPO || "",
  BRAIN: e.DM_BRAIN || "/root/brain",
  // GitHub goes out as an App, never as root's own login (the owner's); the same defaults the driver's duties use
  TOKEN_SCRIPT: e.FD_TOKEN_SCRIPT || "/usr/local/bin/gh-app-token.mjs",
  KEYS_FILE: e.FD_KEYS_FILE || "/etc/godspeed-forge/keys-file",
  REPO: e.FD_REPO || "",
  DEV_REPO: e.FD_DEV_REPO || "",
  DRY: process.argv.includes("--dry-run"),
});
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const mtime = f => { try { return fs.statSync(f).mtimeMs; } catch { return NaN; } };
const versionOf = name => { const m = /^(.*?)-?(\d+)\.(\d+)\.(\d+)(?:-[a-z]+\.(\d+))?(?:-|$)/i.exec(name); return m ? { group: m[1], v: [Number(m[2]), Number(m[3]), Number(m[4]), m[5] === undefined ? 1e9 : Number(m[5])] } : null; };
const cmp = (a, b) => { for (let i = 0; i < 4; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };
const parseVersion = s => { const m = /(\d+)\.(\d+)\.(\d+)(?:-[a-z]+\.(\d+))?/i.exec(String(s || "")); return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1e9 : Number(m[4])] : null; };
const sys = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf8", timeout: 60000, env: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", HOME: "/root" }, ...opts });

// ---------------------------------------------------------------- GitHub as an App, never as the owner (issue #163)
// Root's own gh login is the owner's. Everything this program or its repair run sends to GitHub carries an App's token instead, with an
// empty gh folder and no stored git credential helper; without a token it has no GitHub login at all. Its own copy of what the driver's
// guard does (owner-guard.mjs): this program shares no code with the driver. Root's stored login stays on disk (the brain checkout needs
// it), so a call that goes out of its way to read /root/.config/gh is not stopped, only the default of gh and git.
// -> an App token for the repositories ("" when none could be made); the keys are read for this one child only
export function mintToken({ tokenScript, keysFile, app, repos }, spawn = spawnSync) {
  const list = [...new Set((repos || []).filter(r => /^[\w.-]+\/[\w.-]+$/.test(String(r))))];
  if (!tokenScript || !list.length) return "";
  let keys; try { keys = Object.fromEntries(fs.readFileSync(keysFile, "utf8").split(/\r?\n/).map(l => /^\s*(?:export\s+)?([A-Z0-9_]+)=(.*)$/.exec(l.trim())).filter(Boolean).map(m => [m[1], m[2].trim().replace(/^["']|["']$/g, "")])); } catch { return ""; }
  for (const set of list.length > 1 ? [list, [list[0]]] : [list]) {
    const r = spawn(process.execPath, [tokenScript, app, set.join(",")], { encoding: "utf8", timeout: 60000, env: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", ...keys } });
    const t = String((r && r.stdout) || "").trim();
    if (r && r.status === 0 && /^[\w.-]+$/.test(t)) return t;
  }
  return "";
}
// The GitHub part of a child's environment. The empty credential.helper empties the helpers git collected from root's config (gh's, the
// owner's); the one after it hands out the App token. No ssh: root's key is not an App's.
export const githubEnv = ({ ghDir, token = "" }) => ({
  GH_CONFIG_DIR: ghDir, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "/bin/false",
  ...(token ? { GH_TOKEN: token } : {}),
  GIT_CONFIG_COUNT: token ? "2" : "1", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "",
  ...(token ? { GIT_CONFIG_KEY_1: "credential.https://github.com.helper", GIT_CONFIG_VALUE_1: "!f() { printf 'username=x-access-token\\npassword=%s\\n' \"$GH_TOKEN\"; }; f" } : {}),
});

// ---------------------------------------------------------------- THE GATE (the same three rules as the driver's gate.mjs, written here on its own)
// Nothing reaches Michael on one reading: (a) the same condition on 3 consecutive runs at least 10 minutes apart (it starts over when the
// condition is absent), (b) a fresh re-read of every source the condition depends on right before sending, (c) no source unreadable in it.
export const GATE = { reads: 3, gapMs: 10 * 60000, toleranceMs: 0 };
export function gateStep(gate, key, now, cfg = GATE) {
  const g = (gate[key] ||= { reads: [] }), last = g.reads.at(-1);
  if (last === undefined || now - last >= cfg.gapMs - cfg.toleranceMs) g.reads.push(now);
  g.reads = g.reads.slice(-cfg.reads);
  return g.reads.length >= cfg.reads && g.reads.at(-1) - g.reads[0] >= (cfg.reads - 1) * (cfg.gapMs - cfg.toleranceMs);
}
export function gateClear(gate, present) { for (const k of Object.keys(gate)) if (!present.has(k)) delete gate[k]; }

// ---------------------------------------------------------------- rule 1: approval time and the running version
// -> [{id, approvedAt}] approved plans newer than `running` (the version /health reports; null when unreadable).
export function approvedNewer(cfg, running, run = sys) {
  let names = []; try { names = fs.readdirSync(cfg.RELEASES); } catch { return []; }
  const out = []; out.unreadable = false;
  for (const n of names) {
    if (!(cfg.PRODUCT || (cfg.PLAN_PATTERN ? new RegExp(cfg.PLAN_PATTERN) : /(?!)/)).test(n)) continue; // the server runs the main project only: another product's plan is not 'not running on your server'
    const v = versionOf(n); if (!v) continue;
    let text = ""; try { text = fs.readFileSync(path.join(cfg.RELEASES, n, "plan.md"), "utf8"); } catch { continue; }
    if (!/^\s*status:\s*approved/im.test(text)) continue;
    if (running && cmp(v.v, running) <= 0) continue; // already running (or older than what runs)
    try { if (JSON.parse(fs.readFileSync(path.join(cfg.RELEASES, n, "staging.json"), "utf8")).status === "installed") continue; } catch (e) { if (e && e.code !== "ENOENT") { out.unreadable = true; continue; } /* no staging record at all: not installed */ }
    const g = run("git", ["-C", cfg.DEV, "log", "--format=%cI", "-i", "-G", "^\\s*status:\\s*approved", "--", `releases/${n}/plan.md`]);
    const last = String(g.stdout || "").trim().split("\n").filter(Boolean).at(-1);
    if (!Number.isFinite(Date.parse(last))) { out.unreadable = true; continue; } // the plan's history could not be read: not a guess from a file time
    out.push({ id: n, approvedAt: Date.parse(last) });
  }
  return out;
}
export function runningVersion(cfg, ask = () => sys("curl", ["-s", "-m", "10", cfg.HEALTH])) {
  try { const h = JSON.parse(ask().stdout); return h && h.ok ? parseVersion(h.version) : null; } catch { return null; }
}
export function releaseSays(pending, messages, now, rules = RULES) {
  const quiet = k => !(messages[k] && now - messages[k] < rules.silenceHours * HOUR);
  return pending.filter(r => now - r.approvedAt >= rules.ceilingHours * HOUR && quiet(`release:${r.id}`)).map(r => ({ key: `release:${r.id}`,
    text: `Release ${r.id} was approved ${Math.floor((now - r.approvedAt) / HOUR)} hours ago and is still not running on your server. The factory keeps working on it; nothing is needed from you unless a later message says so.` }));
}

// ---------------------------------------------------------------- rule 2: the driver's health and the repair ladder
export function driverHealth(cfg, now) {
  const missing = !fs.existsSync(cfg.STATUS);
  const st = readJson(cfg.STATUS, null), k = readJson(cfg.KEEPER, {});
  const unreadable = !missing && st === null; // the file is there and cannot be read: not a verdict about the driver
  const at = st ? Date.parse(st.at) : NaN;
  const spool = (() => { try { return fs.readdirSync(cfg.SPOOL).filter(n => /^repair-.*\.json$/.test(n)); } catch { return []; } })();
  const reasons = [];
  if (!Number.isFinite(at) || now - at > RULES.driverStaleMinutes * MIN || at - now > 5 * MIN) reasons.push(Number.isFinite(at) ? (at > now ? "its status file is dated in the future" : `its status file is ${Math.round((now - at) / MIN)} minutes old`) : "it has no status file");
  if ((k.failedInRow || 0) >= RULES.failedRounds) reasons.push(`its last ${k.failedInRow} rounds failed`);
  if (spool.length) reasons.push(`a release run asked for a repair (${spool.length} request(s))`);
  const classes = [...new Set(reasons.map(r => (/status|dated/.test(r) ? "status" : /rounds failed/.test(r) ? "keeper" : "spool")))].sort();
  return { healthy: reasons.length === 0, reasons, spool, unreadable, key: `driver:${classes.join("+")}` };
}
// state.repair = {since, rollbackAt, codexAt, claudeAt, toldAt}. -> the next step: "rollback" | "codex" | "claude" | "tell" | null
export function repairStep(rep, health, now, rules = RULES) {
  if (health.healthy) return { step: null, rep: null };
  const r = rep && rep.since ? { ...rep } : { since: now };
  if (!r.rollbackAt) return { step: "rollback", rep: { ...r, rollbackAt: now } };
  if (!r.codexAt && now - r.rollbackAt >= rules.rollbackGraceMinutes * MIN) return { step: "codex", rep: { ...r, codexAt: now } };
  if (r.codexAt && !r.claudeAt && now - r.codexAt >= rules.repairHours * HOUR) return { step: "claude", rep: { ...r, claudeAt: now } };
  if (r.claudeAt && !r.toldAt && now - r.claudeAt >= rules.repairHours * HOUR) return { step: "tell", rep: { ...r, toldAt: now } };
  return { step: null, rep: r };
}
const REPAIR_BRIEF = (why, tried, cfg = defaults()) => `You are the factory dead-man's repair run: root on this server, in Mission Control's brain folder (AGENTS.md and rules/ bind you). The software factory's driver (${cfg.DRIVER_DIR}, one round every 5 minutes, unit factory-driver.service; state ${cfg.STATE_DIR}) is not healthy: ${why}. ${tried ? `Earlier repair attempts: ${tried}\n` : ""}Make it healthy: read its journal (journalctl -u factory-driver.service), its decisions log and status, fix the cause, and leave a good round behind within 30 minutes (the keeper rolls an install back by itself otherwise). You may write the driver's install; you may NEVER touch the dead-man (${cfg.KEEPER_HOME}/deadman.mjs and its units), the journal (${cfg.STATE_DIR}/journal.jsonl) or the outside watcher.${(cfg.CHECKOUTS || []).length ? ` The factory's checkouts (${cfg.CHECKOUTS.join(", ")}) are read-only for you: never write in them by any route (not with git or any other program, not through systemd-run or another unit, not as another user), since that makes their files root's and the factory cannot fetch; work on code in a clone of your own (mktemp -d).` : ""} GitHub in this run is the release App (its token is in GH_TOKEN, for ${[cfg.REPO, cfg.DEV_REPO].filter(Boolean).join(", ") || "the factory's repositories"}): never use root's own gh login or ssh key, and never post, push or comment as the owner. Never anything outward to people, never spend money, never loosen a check. Never pass --owner-said or --owner-ref, never write the owner's words or his go anywhere, and never clear a halt that says it needs the owner's yes: say it is the owner's step. Your last line: RESULT: resolved | RESULT: unresolved`;
// a driver-repair run: writable driver install, read-only dead-man, journal and units
export function launchRepair(cfg, unit, provider, why, tried, run = sys) {
  const dir = path.join(cfg.ACTS, unit); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const self = fileURLToPath(import.meta.url);
  if (fs.existsSync(path.join(dir, "job.json"))) return false;
  const login = prepareLogin({ factoryHome: cfg.FACTORY_HOME, factoryUser: cfg.FACTORY_USER });
  fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify({ provider, ...login, model: provider === "claude" ? "claude-opus-5-5" : "gpt-5.6-sol", brain: cfg.BRAIN, factoryUser: cfg.FACTORY_USER, claudeBin: cfg.CLAUDE_BIN, prompt: REPAIR_BRIEF(why, tried, cfg), actsDir: cfg.ACTS, minutes: 50, github: { tokenScript: cfg.TOKEN_SCRIPT, keysFile: cfg.KEYS_FILE, repos: [cfg.REPO, cfg.DEV_REPO].filter(Boolean) } }), { mode: 0o600 });
  const r = run("systemd-run", [`--unit=${unit}`, "--collect", "--quiet", "-p", "RuntimeMaxSec=3300", "-p", "NoNewPrivileges=yes", "-p", "CapabilityBoundingSet=~CAP_SYS_ADMIN CAP_SYS_PTRACE CAP_SYS_MODULE CAP_SYS_BOOT CAP_SYS_TIME CAP_SYS_RAWIO", "-p", "ProtectControlGroups=yes", "-p", "ProtectKernelModules=yes",
    "-p", `ReadOnlyPaths=${[`${cfg.KEEPER_HOME}/deadman.mjs`, "/etc/systemd/system", cfg.STATE_DIR, cfg.KEEPER_HOME, ...(cfg.CHECKOUTS || []).map(c => `-${c}`)].join(" ")}`, "-p", `ReadWritePaths=${cfg.ACTS} ${cfg.SPOOL}`,
    "-p", cleanupLoginAfterStop(process.execPath, self, dir), "--setenv=HOME=/root", process.execPath, self, "--run", dir]);
  return r.status === 0;
}
// The repair run's AI signs in with the factory user's files, linked into its own home. Anything else in a link's place is moved
// aside with the date in its name and the link is made again (the Forge 0.3.1: a plain file had taken the place of the acting runs'
// Claude link, and every run failed to sign in for two days). Its own copy: the dead-man shares no code with the driver.
export function linkLogin(target, link, now = Date.now()) {
  fs.mkdirSync(path.dirname(link), { recursive: true });
  let st = null; try { st = fs.lstatSync(link); } catch { /* not there */ }
  if (st && st.isSymbolicLink() && path.resolve(fs.readlinkSync(link)) === path.resolve(target)) return "kept";
  if (st) { const day = new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z"); let aside = `${link}.replaced-${day}`; for (let i = 1; fs.existsSync(aside); i++) aside = `${link}.replaced-${day}-${i}`; fs.renameSync(link, aside); }
  fs.symlinkSync(target, link);
  return st ? "moved aside" : "linked";
}
// The dead-man is installed separately and cannot load the driver's login-files.mjs.
export const LOGIN_FILES = { claude: [[".claude/.credentials.json", ".credentials.json"], [".claude.json", ".claude.json"]], codex: [[".codex/auth.json", "auth.json"]] };
// Expose persistent provider customizations in the scoped home. Credential links are bound separately.
function linkProviderConfig(provider, persistentHome, scopedHome) {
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
  const { dev, ino } = fs.fstatSync(dir, { bigint: true });
  return { dev: String(dev), ino: String(ino) };
};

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

function openBoundProviderDirectory(home, login, provider, folder, binding) {
  const external = path.isAbsolute(folder);
  const dir = external ? openDirectory(folder) : openProviderDirectory(home, folder);
  try {
    const identity = directoryIdentity(dir);
    if (binding && (identity.dev !== binding.dev || identity.ino !== binding.ino)) {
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

function prepareLogin({ factoryHome, factoryUser, loginIdentity }) {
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
    // A root-owned home is as safe as the factory's own: only root can swap its entries.
    if (owner !== BigInt(uid) && owner !== 0n) throw new Error("factory home belongs to a different user");
    return { factoryHome: resolved, loginIdentity: { uid, gid, homeUid: Number(owner), dev: String(dev), ino: String(ino) } };
  } finally { fs.closeSync(home); }
}

function withLoginHome({ factoryHome, loginIdentity }, visit) {
  if (process.getuid?.() !== 0 || !loginIdentity) return;
  const home = openDirectory(factoryHome);
  try {
    const { uid, dev, ino } = fs.fstatSync(home, { bigint: true });
    // The home must still have the owner it had when the run was prepared.
    if (uid !== BigInt(loginIdentity.homeUid ?? loginIdentity.uid)) throw new Error("factory home belongs to a different user");
    if (String(dev) !== loginIdentity.dev || String(ino) !== loginIdentity.ino) throw new Error("factory home was replaced");
    visit(home);
  } finally { fs.closeSync(home); }
}

function validateLogin(login, provider) {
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
function bindLoginTargets(dir, login, provider) {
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

function restoreLogins(login, provider, targets = {}) {
  let ok = true;
  const failed = (file, error) => {
    ok = false;
    console.error(`Could not restore ${provider} sign-in ${file}: ${error.code || error.message}`);
  };
  try {
    withLoginHome(login, home => {
      const { uid, gid } = login.loginIdentity;
      for (const [file] of loginTargets(provider)) {
        const folder = path.dirname(file);
        const binding = folder === "." ? undefined : targets.directory;
        let dir = home;
        try {
          const target = targets[file] || file;
          const expectedFolder = binding?.path || folder;
          if (path.dirname(target) !== expectedFolder) throw new Error("credential target is outside its directory");
          if (folder !== ".") dir = openBoundProviderDirectory(home, login, provider, expectedFolder, binding).dir;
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
    });
  } catch (error) { failed(login.factoryHome, error); }
  return ok;
}

// A reinstall can replace the dead-man while a repair unit is running.
function cleanupLoginAfterStop(node, source, dir) {
  const script = path.join(dir, "restore-login.mjs");
  fs.copyFileSync(source, script, fs.constants.COPYFILE_EXCL);
  return `ExecStopPost=${[node, script, "--restore-login", dir].map(arg => JSON.stringify(arg.replace(/\$/g, () => "$$"))).join(" ")}`;
}

const LOGIN_RESTORE_FAILED = "login-restore-failed";
function restoreLoginOnStop(dir) {
  try {
    const job = JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
    if (restoreLogins(prepareLogin(job), job.provider, savedLoginTargets(dir))) return 0;
  } catch (error) {
    console.error(`Could not prepare sign-in restoration: ${error.code || error.message}`);
  }
  fs.writeFileSync(path.join(dir, LOGIN_RESTORE_FAILED), "");
  return 1;
}

export function runJob(dir, deps = {}) { // inside the repair unit (this file's own runner: no driver code)
  const spawn = deps.spawn || spawnSync;
  const job = readJson(path.join(dir, "job.json"), null); if (!job) throw new Error("no job");
  const provider = job.provider === "claude" ? "claude" : "codex";
  const login = prepareLogin(job);
  const targets = bindLoginTargets(dir, login, provider);
  const g = job.github || {}, ghDir = path.join(job.actsDir, "gh"); fs.mkdirSync(ghDir, { recursive: true, mode: 0o700 });
  const github = githubEnv({ ghDir, token: (deps.mint || mintToken)({ tokenScript: g.tokenScript, keysFile: g.keysFile, app: "release", repos: g.repos }) });
  const last = path.join(dir, "last.txt"); let r;
  const root = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  const home = path.join(login.loginIdentity ? dir : job.actsDir, `${provider}-home`);
  let restored;
  try {
    for (const [from, to] of LOGIN_FILES[provider]) {
      const file = targets[from] || from;
      linkLogin(path.isAbsolute(file) ? file : `${login.factoryHome}/${file}`, path.join(home, to));
    }
    if (login.loginIdentity) linkProviderConfig(provider, path.join(job.actsDir, `${provider}-home`), home);
    if (job.provider === "claude") {
      r = spawn(job.claudeBin, ["-p", "--model", job.model, "--dangerously-skip-permissions"], { input: job.prompt, cwd: job.brain, encoding: "utf8", timeout: job.minutes * 60000, maxBuffer: 64 << 20, env: { PATH: `${path.dirname(job.claudeBin)}:${root}`, HOME: "/root", CLAUDE_CONFIG_DIR: home, IS_SANDBOX: "1", ...github } });
      fs.writeFileSync(last, r.stdout || "");
    } else {
      r = spawn("codex", ["exec", "--ephemeral", "--skip-git-repo-check", "-s", "danger-full-access", "-m", job.model, "-C", job.brain, "-o", last, "-"], { input: job.prompt, encoding: "utf8", timeout: job.minutes * 60000, maxBuffer: 64 << 20, env: { PATH: root, HOME: "/root", CODEX_HOME: home, ...github } });
    }
  } finally { restored = restoreLogins(login, provider, targets); }
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify({ at: new Date().toISOString(), ...(!restored ? { loginRestoreFailed: true } : {}), said: (fs.existsSync(last) ? fs.readFileSync(last, "utf8") : "").slice(-3000) }));
}

// ---------------------------------------------------------------- telling Michael: two transports, a receipt each (its own senders)
const tgCreds = f => { try { const e = Object.fromEntries(fs.readFileSync(f, "utf8").split("\n").map(l => /^\s*(?:export\s+)?([A-Z0-9_]+)=(.*)$/.exec(l)).filter(Boolean).map(m => [m[1], m[2].replace(/^["']|["']$/g, "")])); return { token: e.BOT_TOKEN || e.TELEGRAM_BOT_TOKEN, chat: e.CHAT_ID || e.TELEGRAM_HOME_CHANNEL || String(e.TELEGRAM_ALLOWED_USERS || "").split(",")[0] }; } catch { return {}; } };
export async function tell(cfg, text, deps = {}) {
  const receipts = {};
  const c = tgCreds(cfg.TG_ENV);
  if (c.token && c.chat) { try { const r = await (deps.fetch || fetch)(`https://api.telegram.org/bot${c.token}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: c.chat, text }), signal: AbortSignal.timeout(20000) }); const j = await r.json(); if (j.ok && j.result && j.result.message_id) receipts.telegram = String(j.result.message_id); } catch {} }
  // transport B: the notify workflow opens an issue authored by github-actions[bot] that names the owner (his own token would notify nobody);
  // only where there is a watch repository (a new owner has none, and nothing is posted on their project's repository)
  let ghDir = "";
  if (cfg.WATCH_REPO) try {
    const token = (deps.mint || mintToken)({ tokenScript: cfg.TOKEN_SCRIPT, keysFile: cfg.KEYS_FILE, app: "builder", repos: [cfg.WATCH_REPO] }); // the builder App can dispatch a workflow; the release App only reads actions
    if (!token) throw new Error("no App token: the dispatch would go out as the owner");
    ghDir = fs.mkdtempSync(path.join(os.tmpdir(), "deadman-gh-"));
    const env = { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", ...githubEnv({ ghDir, token }) };
    const runAny = deps.run || sys, run = (cmd, args) => runAny(cmd, args, { env }), ref = deps.ref || crypto.createHash("sha1").update(`deadman|${text}|${Math.floor(Date.now() / 86400000)}`).digest("hex").slice(0, 12);
    const find = () => { try { const hit = JSON.parse(run("gh", ["api", `repos/${cfg.WATCH_REPO}/issues?state=all&per_page=100`]).stdout).find(i => i.user && i.user.login === "github-actions[bot]" && String(i.body || "").startsWith(`@${cfg.OWNER}`) && String(i.body || "").includes(`<!-- ref:${ref} -->`)); return hit ? hit.html_url : null; } catch { return null; } };
    let url = find();
    if (!url) {
      const d = run("gh", ["workflow", "run", "factory-notify.yml", "-R", cfg.WATCH_REPO, "-f", `title=The software factory needs a look`, "-f", `body=${text.slice(0, 900)}`, "-f", `ref=${ref}`]);
      for (let i = 0; i < (d.status === 0 ? (deps.polls ?? 10) : 0) && !url; i++) { await (deps.sleep || (ms => new Promise(r => setTimeout(r, ms))))(6000); url = find(); }
    }
    if (url) receipts.github = url;
  } catch {} finally { if (ghDir) fs.rmSync(ghDir, { recursive: true, force: true }); }
  // and Godspeed's own notice queue, under the same one-writer lock as every other program
  try {
    const lock = `${cfg.NOTICES}.lock`; let got = false;
    for (let i = 0; i < 60 && !got; i++) { try { fs.mkdirSync(lock); got = true; } catch (e) { if (e.code !== "EEXIST") throw e; try { if (Date.now() - fs.statSync(lock).mtimeMs > 30000) { fs.rmdirSync(lock); continue; } } catch {} Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); } }
    if (!got) throw new Error("locked");
    try {
    let notices = []; if (fs.existsSync(cfg.NOTICES)) { const d = JSON.parse(fs.readFileSync(cfg.NOTICES, "utf8")); if (!Array.isArray(d && d.notices)) throw new Error("unreadable"); notices = d.notices; }
    const nid = `deadman-${crypto.createHash("sha1").update(text).digest("hex").slice(0, 10)}-${Math.floor(Date.now() / 86400000)}`; // one queue notice per text and day
    if (notices.some(n => n && n.id === nid)) throw new Error("already queued today");
    notices.push({ id: nid, text, at: new Date().toISOString(), about: "The factory is stuck", facts: [text], written: true });
    const tmp = `${cfg.NOTICES}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify({ notices }, null, 2) + "\n"); fs.renameSync(tmp, cfg.NOTICES);
    } finally { try { fs.rmdirSync(lock); } catch {} }
  } catch {}
  return receipts;
}

export async function run(cfg, now = Date.now(), log = console.log, deps = {}) {
  const state = readJson(cfg.STATE, { messages: {}, repair: null }); state.messages ||= {};
  const done = []; let launched = false;
  // rule 1
  const running = runningVersion(cfg, deps.health);
  const pending = running ? approvedNewer(cfg, running, deps.run) : []; // an unreadable /health says nothing about any release (unknown is not 'not running')
  const says0 = releaseSays(pending, state.messages, now);
  // rule 2
  const health = driverHealth(cfg, now);
  const rs = repairStep(state.repair, health, now);
  const tellStep = rs.step === "tell";
  if (tellStep) rs.step = null; // decided below, behind the gate
  state.repair = rs.rep;
  log(`running version ${running ? running.join(".") : "unreadable"}; approved and newer: ${pending.map(p => p.id).join(", ") || "none"}; driver ${health.healthy ? "healthy" : `NOT healthy (${health.reasons.join("; ")})`}; step: ${rs.step || (tellStep ? "tell" : "none")}; to say: ${says0.length}`);
  // THE GATE for every message of this program
  state.gates ||= {};
  const wanting = new Set([...says0.map(s => s.key), ...(tellStep && !health.unreadable ? [health.key] : [])]);
  gateClear(state.gates, wanting);
  const gcfg = deps.gateCfg || GATE;
  const readyKeys = new Set([...wanting].filter(k => gateStep(state.gates, k, now, gcfg)));
  if (pending.unreadable) for (const k of [...readyKeys]) if (!k.startsWith("driver:")) readyKeys.delete(k); // (c) the release sources unreadable: only the release messages look again
  const sure = new Set();
  if (readyKeys.size && !cfg.DRY) { // (b) every source read again right now; (c) an unreadable one means: look again
    const running2 = runningVersion(cfg, deps.health2 || deps.health);
    const pending2 = running2 ? approvedNewer(cfg, running2, deps.run) : null;
    const health2 = driverHealth(cfg, Date.now() > now ? Date.now() : now);
    for (const k of readyKeys) {
      if (k.startsWith("driver:")) { if (!health2.unreadable && !health2.healthy && health2.key === k) sure.add(k); }
      else if (pending2 && !pending2.unreadable && releaseSays(pending2, {}, now).some(s => s.key === k)) sure.add(k);
    }
  }
  const says = says0.filter(s => sure.has(s.key));
  if (cfg.DRY) { for (const s of says0) log(`  would say (behind the gate): ${s.text}`); return { says: says0, health, step: rs.step }; }
  for (const s of says) { const rc = await tell(cfg, s.text, deps); if (Object.keys(rc).length) state.messages[s.key] = now; done.push({ say: s.key, receipts: rc }); } // told only with a receipt
  if (rs.step === "rollback") { // the rollback counts as attempted only when the keeper itself exited 0; otherwise it is asked again next time
    const kr = (deps.run || sys)(cfg.NODE, [cfg.KEEPER_BIN, "repair"]);
    if (!kr || kr.status !== 0) { if (state.repair) delete state.repair.rollbackAt; done.push({ keeper: "repair failed", why: String((kr && (kr.stderr || (kr.error && kr.error.message))) || "no answer").trim().split(String.fromCharCode(10)).pop().slice(0, 200) }); }
  }
  else if (rs.step === "codex" || rs.step === "claude") {
    try {
      launched = launchRepair(cfg, `factory-repair-${rs.step}-${Math.floor(now / 1000)}`, rs.step, health.reasons.join("; ") + health.spool.map(f => { try { return ` | request: ${fs.readFileSync(path.join(cfg.SPOOL, f), "utf8").slice(0, 1500)}`; } catch { return ""; } }).join(""), rs.step === "claude" ? "a Codex repair run did not make the driver healthy" : "the keeper's rollback did not make the driver healthy", deps.run);
    } catch (error) {
      log(`could not launch ${rs.step} repair: ${error.message}`);
    }
  }
  if ((rs.step === "codex" || rs.step === "claude") && !launched && state.repair) { const fk = rs.step + "Fails"; state.repair[fk] = (state.repair[fk] || 0) + 1; if (state.repair[fk] < 3) delete state.repair[rs.step + "At"]; } // the run did not start: that rung is tried again, up to 3 times; after that it counts, so the ladder always reaches the owner
  else if (tellStep && sure.has(health.key)) { const rc = await tell(cfg, `The program that keeps your software factory moving is still broken after an automatic rollback and two repair attempts (${health.reasons.join("; ")}). The dead-man keeps checking; nothing is needed from you unless a later message says so.`, deps); done.push({ say: health.key, receipts: rc }); if (!Object.keys(rc).length && state.repair) state.repair.toldAt = null; }
  else if (tellStep && state.repair) state.repair.toldAt = null; // not through the gate yet: the step is taken again next run
  if (launched && health.spool.length) for (const f of health.spool) { try { fs.renameSync(path.join(cfg.SPOOL, f), path.join(cfg.SPOOL, f.replace(/^repair-/, "handled-"))); } catch {} }
  fs.mkdirSync(path.dirname(cfg.STATE), { recursive: true }); fs.writeFileSync(cfg.STATE, JSON.stringify(state, null, 2) + "\n");
  return { says, health, step: rs.step, done };
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  (async () => {
    try {
      const i = process.argv.indexOf("--run");
      if (process.argv[2] === "--restore-login") {
        process.exitCode = restoreLoginOnStop(process.argv[3]);
        return;
      }
      if (i >= 0) return runJob(process.argv[i + 1]);
      await run(defaults());
    } catch (e) { console.error("factory-deadman failed:", e.message); process.exit(1); }
  })();
}
