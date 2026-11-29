// The trust step: neutralise decision-style comments (an "Owner decision", a contract, a review verdict)
// that come from accounts that may not decide, before the factory's loop reads them (D-419). It used to
// run as its own timer every two minutes (`release-driver.mjs --trust-only`); now it is a step of the
// driver. The runner starts it every two minutes at most as often as the round allows (the round is
// five minutes), so one run repeats the pass every two minutes until nine minutes have passed, and the
// two-minute cadence survives without a timer of its own. The pass itself is release-driver.mjs's
// trustPass (trustLook in release-driver-owner-steps.mjs). Approved release dependencies are reconciled
// after a successful pass, under the same lock.
//
// Who may decide, per project: the owner (settings owner.github_login) and the project's own two Apps
// (project apps.builder, apps.release); the pass receives it as env.TRUSTED_LOGINS.
import fs from "node:fs";
import path from "node:path";
import { compareVersions, defaults, latestInstalledRelease, pickPlans, planRepository, readReleases, reconcileReleaseDependencies, recordDependencyResult, releaseDependencyMembers, releaseVersion, trustPass } from "../release-driver/release-driver.mjs";
import { releaseTicketFiles } from "../release-driver/release-driver-cut.mjs";

export const STEP = { name: "trust", everyMinutes: 2, maxMinutes: 9, inRound: false };
export const SETTINGS = [
  { key: "projects[].trust", required: false, default: "true", meaning: "per project: whether the pass looks after it (false leaves it alone)" },
  { key: "owner.github_login", required: true, meaning: "the GitHub account whose decisions count; every other account's decision-style comment is neutralised" },
  { key: "server.factory_user", required: true, meaning: "the account whose GitHub login (the builder App) the pass reads and writes with" },
  { key: "keys.token_script", required: true, meaning: "the script that mints the App's token" },
  { key: "keys.env_file", required: false, default: "the file keys.env in the settings folder", meaning: "the file holding the App's keys" },
  { key: "steps.trust.state_dir", required: false, default: "<server.state_dir>/steps/trust", meaning: "where the pass keeps its cursor (trust.json) and its log; the first project keeps it here, every other project has a folder of its own below it" },
];

const get = (o, dotted) => dotted.split(".").reduce((a, k) => (a == null ? undefined : a[k]), o);
const slug = repo => String(repo).toLowerCase().replace("/", "--");
// "some-builder" or "some-builder[bot]" or {login|slug|name} -> the login REST gives
const appLogin = a => {
  const raw = typeof a === "string" ? a : a && (a.login || a.slug || a.name);
  if (!raw) return null;
  return String(raw).endsWith("[bot]") ? String(raw) : `${raw}[bot]`;
};
export const trustedFor = (settings, project) => [...new Set([get(settings, "owner.github_login"), appLogin(get(project, "apps.builder")), appLogin(get(project, "apps.release"))].filter(Boolean))];

// The old configuration of release-driver.mjs for one project, built from the settings (nothing from
// the process environment, and no default naming anyone).
export function envFor(ctx, project, first) { // first: the main project, which keeps the pass's old state folder
  const s = ctx.settings;
  const base = get(s, "steps.trust.state_dir") || path.posix.join(get(s, "server.state_dir") || "", "steps", "trust");
  const rd = {
    RD_REPO: project.repository,
    RD_STATE_DIR: first ? base : path.posix.join(base, slug(project.repository)),
    FORGE_USER: get(s, "server.factory_user"),
    RD_TOKEN_SCRIPT: get(s, "keys.token_script"),
    RD_KEYS_FILE: get(s, "keys.env_file") || (ctx.settingsDir ? path.join(ctx.settingsDir, "keys.env") : undefined),
    FORGE_NETNS: get(s, "server.netns"),
    OWNER_LOGIN: get(s, "owner.github_login"),
  };
  const env = defaults(["--trust-only"], { ...(ctx.env || {}), ...Object.fromEntries(Object.entries(rd).filter(([, v]) => v !== undefined && v !== null && v !== "")) });
  env.OWNER_LOGIN = rd.OWNER_LOGIN;
  env.TRUSTED_LOGINS = trustedFor(s, project); // who may decide travels with the call (trustLook reads env.TRUSTED_LOGINS)
  env.DRY = !!ctx.dry;
  return env;
}

function reconcileApprovedReleases(ctx, env, gh, log, record) {
  const dir = ctx.env?.FD_RELEASES_DIR;
  if (!dir || (ctx.env.HOLD_FILE && fs.existsSync(ctx.env.HOLD_FILE))) return;
  const pattern = ctx.env.FD_PLAN_PATTERN;
  const report = (release, message, kind, error, item) => {
    log(`${message}: ${error.message}`);
    recordDependencyResult(record, log, { kind, release, item, why: String(error.message).slice(0, 200) });
  };
  const releases = readReleases(dir, {}, pattern ? new RegExp(pattern) : null, (id, e) => {
    report(id, `could not read plan for ${id}`, "release plan unreadable", e);
  });
  const repo = env.REPO.toLowerCase();
  const belongs = plan => planRepository(plan.plan)?.toLowerCase() === repo;
  const project = releases.filter(belongs);
  const stagingRepository = plan => {
    const stored = plan.staging?.repository;
    return planRepository(plan.plan) || (typeof stored === "string" && /^[\w.-]+\/[\w.-]+$/.test(stored) ? stored : null);
  };
  const statusUnknown = plan => plan.stagingPresent && !["installed", "failed", "running", "passed"].includes(plan.staging?.status);
  const possibleInstallation = releases.filter(plan => {
    if (!(plan.staging?.status === "installed" || statusUnknown(plan)) || !releaseVersion(plan.id)) return false;
    const repository = stagingRepository(plan);
    return !repository || repository.toLowerCase() === repo;
  });
  const installed = latestInstalledRelease(possibleInstallation);
  const ambiguous = possibleInstallation.filter(plan => statusUnknown(plan) || !stagingRepository(plan));
  for (const plan of ambiguous) {
    report(plan.id, `could not confirm installation for ${plan.id}`, "release installation ambiguous",
      new Error("the staging record or its repository is unknown"));
  }
  for (const plan of pickPlans(project, env.REPO).picks) {
    if ([installed, ...ambiguous].some(r => r && compareVersions(plan.version, releaseVersion(r.id)) <= 0)) continue;
    let planned;
    try {
      let text;
      try { text = fs.readFileSync(path.join(plan.dir, "scope-amendment.json"), "utf8"); }
      catch (e) { if (e.code !== "ENOENT") throw e; }
      planned = releaseDependencyMembers(plan, { text, ticketNames: () => releaseTicketFiles(plan.dir) });
    } catch (e) {
      report(plan.id, `could not read dependency scope for ${plan.id}`, "dependency scope unreadable", e);
      continue;
    }
    const items = [];
    for (const n of planned) {
      try { items.push(gh([`repos/${env.REPO}/issues/${n}`])); }
      catch (e) { report(plan.id, `could not read release issue #${n}`, "release issue read failed", e, n); }
    }
    reconcileReleaseDependencies(env, plan, items, planned, { gh, log, record });
  }
}

const realSleep = ms => new Promise(r => setTimeout(r, ms));
const realNow = () => Date.now();

// -> { ok, summary, error? }. ctx.sleep / ctx.nowMs / ctx.deps (a stand-in for GitHub) are for tests.
export async function run(ctx) {
  const all = (ctx.projects && ctx.projects.length ? ctx.projects : [ctx.main]).filter(Boolean);
  const main = ctx.main || all[0];
  // the main project first, and the old state folder by its repository, never by position; a project
  // whose settings say trust: false is left alone (the old timer covered the main project only)
  const projects = [main, ...all.filter(p => p !== main && p.repository !== (main && main.repository))].filter(p => p && p.trust !== false);
  if (!projects.length) return { ok: false, summary: "no project to look after", error: "no project" };
  const nowMs = ctx.nowMs || realNow, sleep = ctx.sleep || realSleep, log = ctx.log || (() => {});
  const every = (ctx.everyMinutes || STEP.everyMinutes) * 60000, max = (ctx.maxMinutes || STEP.maxMinutes) * 60000;
  const started = nowMs();
  let passes = 0, handled = 0;
  const failures = [];
  for (;;) {
    for (const project of projects) {
      const env = envFor(ctx, project, project.repository === main.repository);
      // the log the old timer wrote: decisions.jsonl in the pass's own folder
      const record = e => { if (ctx.dry) return; fs.mkdirSync(env.STATE_DIR, { recursive: true }); fs.appendFileSync(path.join(env.STATE_DIR, "decisions.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...e }) + "\n"); };
      try {
        const r = trustPass(env, { ...ctx.deps, afterTrust: gh => reconcileApprovedReleases(ctx, env, gh, log, record) }, nowMs(), record);
        handled += r.handled || 0;
        if (r.busy) log(`trust pass on ${project.repository}: one is going already`);
      } catch (e) { try { record({ kind: "trust look failed", why: String(e.message).slice(0, 200) }); } catch {} failures.push(`${project.repository}: ${String(e.message).slice(0, 200)}`); log(`trust pass on ${project.repository} failed: ${e.message}`); }
    }
    passes++;
    const next = every - ((nowMs() - started) % every);
    if (nowMs() - started + next > max) break;
    await sleep(next);
  }
  const summary = `${passes} trust pass${passes === 1 ? "" : "es"} over ${projects.length} project${projects.length === 1 ? "" : "s"}, ${handled} handled${failures.length ? `; failed: ${failures.join("; ")}` : ""}`;
  return failures.length ? { ok: false, summary, error: failures.join("; ") } : { ok: true, summary };
}
