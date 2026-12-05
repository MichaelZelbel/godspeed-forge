// The factory driver's settings: <dir>/driver.json (the server's) and <dir>/projects/<owner>--<repo>.json (one per
// repository). Reads, validates, and returns { settings, main, projects, env }, where `env` is the FD_/RD_
// object the modules already read. Keys an older Forge used (ai, budget, the keeper's and the dead-man's) may stay in
// the file: nothing reads them, and they are no reason to refuse it. Nothing here names a person, a repository or a server: every value comes from
// the files, or from a generic default below. A missing required key is named, and nothing runs.
//
// Steps declare their own keys in `export const SETTINGS = [{ key, required, default, meaning, env? }]`;
// loadSettings collects them from the step modules it is given (see steps.mjs).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_DIR = "/etc/godspeed-forge";
// Root on Linux keeps its settings in /etc/godspeed-forge (next to the Forge's own config); anyone else in their own home.
export const defaultSettingsDir = () => (process.platform === "linux" && typeof process.getuid === "function" && process.getuid() === 0 ? DEFAULT_DIR : path.join(os.homedir(), ".config", "godspeed-forge"));
const csv = v => (Array.isArray(v) ? v.join(",") : String(v ?? ""));
const json = v => (Array.isArray(v) ? JSON.stringify(v) : String(v ?? ""));

// key: where it is in driver.json, or main.* (the main project's file), or releases.* (its `releases` block).
// def: a generic default (a function of the values read so far); env: the variables the modules read.
// Never a default that names a person, a repository, a server or a user.
export const CORE = [
  { key: "owner.github_login", required: true, env: ["FD_OWNER_LOGIN"], meaning: "GitHub login whose 'Owner decision' counts" },
  { key: "owner.name", def: () => "the owner", env: [], meaning: "how the owner is named in messages and in the factory's decisions" },
  { key: "server.factory_user", required: true, env: ["FORGE_USER"], meaning: "the Linux user the factory runs as" },
  { key: "server.factory_uid", required: true, env: ["FORGE_UID", "FD_FORGE_UID"], fmt: String, meaning: "that user's numeric id" },
  { key: "server.factory_gid", def: g => g("server.factory_uid"), env: [], meaning: "that user's group id" },
  { key: "server.factory_home", def: g => `/home/${g("server.factory_user")}`, env: ["FD_FORGE_HOME"], meaning: "the factory user's home" },
  { key: "server.netns", def: () => "", env: ["FD_FORGE_NETNS"], meaning: "the factory's network namespace; empty means none" },
  { key: "server.state_dir", def: () => "/var/lib/godspeed/forge/driver", env: ["FD_STATE_DIR"], meaning: "the driver's state, journal and status" },
  { key: "server.driver_dir", def: () => "/usr/local/lib/godspeed/forge/driver", env: ["FD_LIB"], meaning: "where the driver's programs are installed" },
  { key: "server.keeper_dir", def: () => "/usr/local/lib/godspeed/forge/keeper", env: [], meaning: "where an older Forge (0.3 and before) kept its keeper and dead-man; the install removes what it left there" },
  { key: "server.work_root", def: g => `${g("server.factory_home")}/factory-driver`, env: ["FD_WORK_ROOT"], meaning: "where steps make their temporary folders" },
  { key: "server.node", def: () => process.execPath, env: ["FD_NODE"], meaning: "the node program the units run" },
  { key: "server.name_in_messages", def: g => g("owner.name"), env: ["FD_OWNER_NAME"], meaning: "how messages name the owner" },
  { key: "keys.env_file", def: (g, dir) => path.join(dir, "keys.env"), env: ["FD_KEYS_FILE", "RD_KEYS_FILE"], meaning: "the file with the keys (names only are ever shown)" },
  { key: "keys.token_script", def: () => "", env: ["FD_TOKEN_SCRIPT", "RD_TOKEN_SCRIPT"], meaning: "the program that mints a GitHub App token; empty means none, and the steps that need one (keep-main-green, stage) say so" },
  // an older settings file named the folder of the first owner's assistant (ai.act_brain_dir); it is read for this default only
  { key: "notices.godspeed_notices_file", def: g => `${g("ai.act_brain_dir") || `${g("server.factory_home")}/.godspeed/workspace`}/.godspeed/notices.json`, env: ["FD_NOTICES_FILE", "RD_NOTICES_FILE"], meaning: "the notice queue by which a step reaches the owner's chat" },
  { key: "notices.watch_repo", def: () => "", env: [], meaning: "the repository where an older Forge (0.3 and before) put its outside watcher; the install removes it from there" },
  { key: "main.repository", required: true, env: ["FD_REPO", "RD_REPO"], meaning: "owner/repository the driver drives" },
  { key: "main.project", def: g => String(g("main.repository")).split("/")[1], env: ["FD_PROJECT"], meaning: "the factory's name for that project" },
  { key: "main.checkout", required: true, env: ["FD_SOURCE_CHECKOUT", "FD_FACTORY_CHECKOUT", "RD_SOURCE_CHECKOUT"], meaning: "the factory user's checkout of it" },
  { key: "main.apps.builder", required: true, env: ["FD_BUILDER_APP"], meaning: "the builder App's name (no key here)" },
  { key: "main.apps.release", required: true, env: ["FD_RELEASE_APP"], meaning: "the release App's name (no key here)" },
  { key: "releases.records_repo", requiredWithReleases: true, env: ["FD_DEV_REPO"], meaning: "the repository holding the release plans" },
  { key: "releases.records_checkout", requiredWithReleases: true, env: ["FD_DEV_CHECKOUT", "RD_DEV_CHECKOUT"], meaning: "this server's checkout of it" },
  { key: "releases.plan_pattern", requiredWithReleases: true, env: ["FD_PLAN_PATTERN"], meaning: "regular expression a plan folder name matches" },
  { key: "releases.scenarios_workflow", def: () => "scenarios.yml", env: ["FD_SCENARIOS_WORKFLOW"], meaning: "the workflow that runs the hidden checks" },
  { key: "releases.image_workflow", def: () => "", env: ["IMAGE_WORKFLOW"], meaning: "workflow that builds the server image; empty means none" },
  { key: "releases.health_url", requiredWithReleases: true, env: ["FD_HEALTH_URL"], meaning: "the running server's health address (its version is read from it)" },
  { key: "steps.stage.state_dir", def: g => `${g("server.state_dir")}/steps/stage`, env: [], meaning: "the stage step's state folder" },
  { key: "steps.keep-main-green.state_dir", def: g => `${g("server.state_dir")}/steps/keep-main-green`, env: [], meaning: "the keep-main-green step's state folder" },
  { key: "steps.trust.state_dir", def: g => `${g("server.state_dir")}/steps/trust`, env: ["RD_STATE_DIR"], meaning: "the trust step's state folder" },
];

const readJson = (file, what) => {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (e) { throw new Error(`${what} ${file} cannot be read: ${e.code || e.message}`); }
  try { return JSON.parse(text); } catch (e) { throw new Error(`${what} ${file} is not valid JSON: ${e.message}`); }
};
const dig = (obj, key) => key.split(".").reduce((o, k) => (o && typeof o === "object" ? o[k] : undefined), obj);
const has = v => v !== undefined && v !== null && v !== "";

// stepSettings: the SETTINGS arrays of the step modules (design: { key: "steps.<name>.x", required, default, meaning, env? })
export function loadSettings(dir = DEFAULT_DIR, { stepSettings = [], steps = [], extraEnv = {} } = {}) {
  const settings = readJson(path.join(dir, "driver.json"), "The driver settings file");
  const projects = [];
  const pdir = path.join(dir, "projects");
  let names = [];
  try { names = fs.readdirSync(pdir).filter(n => n.endsWith(".json")).sort(); } catch {}
  for (const n of names) {
    const p = readJson(path.join(pdir, n), "The project settings file");
    p.file = n;
    projects.push(p);
  }
  const withReleases = projects.filter(p => p.releases);
  if (withReleases.length > 1) throw new Error(`More than one project has a releases block (${withReleases.map(p => p.repository || p.file).join(", ")}); the driver drives the releases of exactly one.`);
  const main = withReleases[0] || projects[0] || null;
  const hasReleases = !!(main && main.releases);

  // the file's own value for a key
  const raw = key => {
    if (key.startsWith("projects[main].")) { const rest = key.slice(15); key = rest.startsWith("releases.") ? rest : `main.${rest}`; } // a step's way of naming the main project's keys
    if (key.startsWith("main.")) return main ? dig(main, key.slice(5)) : undefined;
    if (key.startsWith("releases.")) return main && main.releases ? dig(main.releases, key.slice(9)) : undefined;
    return dig(settings, key);
  };
  const specs = CORE.map(s => ({ ...s })); // copies: a step marking a key required must not change CORE for the next load
  const seen = new Map(specs.map(s => [s.key, s]));
  // A step's own keys are checked, never defaulted here: a step's `default` is words for the example file, and the step
  // works out its own default from the settings (so a "none" or "<server.state_dir>/..." there is never taken for a value).
  // the keys of a step the settings turn off (steps.<name>.enabled: false) are not asked for
  const off = new Set(steps.filter(m => dig(settings, `steps.${m.name}.enabled`) === false).map(m => m.name));
  const wanted = [...stepSettings, ...steps.filter(m => !off.has(m.name)).map(m => m.SETTINGS || [])];
  for (const s of wanted.flat()) {
    if (!s || !s.key || s.key.includes("[]")) continue;
    if (seen.has(s.key)) { if (s.required) seen.get(s.key).required = true; continue; }
    const d = { key: s.key, required: !!s.required, env: s.env || [], meaning: s.meaning, fmt: s.fmt };
    seen.set(s.key, d); specs.push(d);
  }
  const cache = new Map();
  const resolving = new Set();
  const missing = [];
  const get = key => {
    if (cache.has(key)) return cache.get(key);
    if (resolving.has(key)) throw new Error(`settings default loop at ${key}`);
    resolving.add(key);
    const spec = seen.get(key);
    let v = raw(key);
    if (!has(v) && spec && spec.def) v = spec.def(get, dir);
    resolving.delete(key);
    cache.set(key, v);
    return v;
  };
  for (const s of specs) {
    const v = raw(s.key);
    if (has(v) || (v !== undefined && v !== null && s.key === "server.netns")) continue;
    if (s.required && !(s.def && has(s.def(get, dir)))) missing.push(s.key);
    else if (s.requiredWithReleases && hasReleases && !(s.def && has(s.def(get, dir)))) missing.push(s.key);
  }
  if (!main) missing.push("projects/<owner>--<repo>.json (at least one project file)");
  if (missing.length) throw new Error(`The factory driver's settings in ${dir} lack: ${missing.join(", ")}.`);

  const env = {};
  for (const s of specs) {
    const v = get(s.key);
    if (!has(v) && v !== "") continue;
    if (v === "" && !(s.env || []).includes("FD_FORGE_NETNS")) continue; // an empty value means "unset" except where empty is meant
    const text = s.fmt ? s.fmt(v) : String(v);
    for (const name of s.env || []) env[name] = text;
  }
  if (!hasReleases) delete env.FD_PLAN_PATTERN;
  // derived paths the modules read
  const state = get("server.state_dir"), stage = get("steps.stage.state_dir");
  env.FD_STATE_DIR = state;
  env.FD_AUTO_STAGE_STATE = `${stage}/state.json`; env.RD_AUTO_STAGE_STATE = env.FD_AUTO_STAGE_STATE;
  if (hasReleases) {
    const rc = get("releases.records_checkout");
    env.FD_RELEASES_DIR = `${rc}/releases`; env.RD_RELEASES_DIR = env.FD_RELEASES_DIR;
  }
  env.FD_TRUSTED_LOGINS = [get("owner.github_login"), `${get("main.apps.builder")}[bot]`, `${get("main.apps.release")}[bot]`].join(",");
  env.FD_SETTINGS_DIR = dir;
  // each project's checkout, by the factory's name for it: a new owner's checkouts are not <factory_home>/<project>
  env.FD_PROJECT_CHECKOUTS = JSON.stringify(Object.fromEntries(projects.filter(p => typeof p.checkout === "string" && p.checkout).map(p => [p.project || String(p.repository || "").split("/")[1], p.checkout])));
  const passthrough = settings.env && typeof settings.env === "object" ? settings.env : {};
  Object.assign(env, Object.fromEntries(Object.entries(passthrough).map(([k, v]) => [k, String(v)])), extraEnv);
  // the settings as the steps read them: the file's own values with every default put in
  const resolved = JSON.parse(JSON.stringify(settings));
  for (const sp of specs) {
    if (sp.key.startsWith("main.") || sp.key.startsWith("releases.") || sp.key.startsWith("projects[")) continue;
    const v = get(sp.key);
    if (v === undefined || v === null || (v === "" && !has(raw(sp.key)) && sp.key !== "server.netns")) continue;
    const parts = sp.key.split(".");
    let o = resolved;
    for (const k of parts.slice(0, -1)) o = (o[k] && typeof o[k] === "object") ? o[k] : (o[k] = {});
    o[parts.at(-1)] = v;
  }
  if (main && !has(main.project)) main.project = get("main.project");
  const value = key => get(key);
  return { settings: resolved, main, projects, env, get: value, dir, specs };
}

// A plain list of every key (for the example file and the docs).
export const keyList = (stepSettings = []) => [...CORE, ...stepSettings.flat().map(s => ({ key: s.key, required: !!s.required, meaning: s.meaning }))];
