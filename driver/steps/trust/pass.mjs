// The trust pass (D-419): only the owner and the project's own two Apps may decide for a project. A decision-style comment
// (an "Owner decision", a "Manager decision", a contract, a "Loop review:" verdict) from any other account on an open item is
// neutralised before the factory's loop reads it, an issue a stranger opened is parked (needs-owner) until the owner adopts
// it, and a stranger's decision-style review is answered and its pull request parked. The repository is public, and Cole
// Medin's loop takes "a comment headed `Owner decision`" from anyone. Plain code: GitHub's answers in, edits out, no AI.
// It reads and writes with the factory user's own GitHub login (gh, as that user), inside its network namespace when the
// settings name one. Moved here unchanged from the release driver of 0.3.x, which the Forge 0.4.0 removed.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const HOUR = 3600 * 1000;
const iso = ms => new Date(ms).toISOString();
const CLEAN_PATH = "/usr/local/bin:/usr/bin:/bin";
const ROOT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

// ---------------------------------------------------------------- who may decide (pure)
export const ownerLogin = (e = process.env) => e.FD_OWNER_LOGIN || "";
export const trustedLogins = (e = process.env) => String(e.FD_TRUSTED_LOGINS || "").split(",").map(s => s.trim()).filter(Boolean);
// A login as REST gives it ("godspeed-dev-builder[bot]"), or an author as GraphQL gives it ({login:
// "godspeed-dev-builder", __typename: "Bot"}): the bare name counts as the App only when GitHub says it
// is a bot, since a person could register that name.
export const loginOf = a => (a && typeof a === "object" ? (a.__typename === "Bot" && !String(a.login || "").endsWith("[bot]") ? `${a.login}[bot]` : String(a.login || "")) : String(a || ""));
export const isTrusted = (who, trusted = trustedLogins()) => trusted.includes(loginOf(who));
// The comment kinds the loop and the manager treat as authority (loop-review.md: an `Owner decision`
// or `Manager decision` comment approves a judge change; loop-work.md: a `Contract` comment is the
// acceptance contract; `Loop review:` is the reviewer's verdict the merge gate reads).
const HEADED_LINE = /^[\s#>*_`~]*(owner\s+decision\b|owner\s+question\b|manager\s+decision\b|loop\s+review\s*:|contract\s*(?:[:*_`#~]|$))/i;
// a comment headed the way the loop and the manager take as authority (its first line), not one that
// merely starts with the word ("Contract tests are failing" is a comment, "## Contract" is a contract)
export const HEADED = { test: body => HEADED_LINE.test((String(body || "").split("\n").find(l => l.trim()) || "").trim()) };
export const NEUTRAL_PREFIX = "Neutralised by Mission Control's release driver";
export const neutralBody = (login, at) => `${NEUTRAL_PREFIX} on ${iso(at).slice(0, 10)}: this comment came from an account that may not decide for this repository (${String(login).replace(/@/g, "")}), so it is not an owner decision, contract or review, and the factory does not act on it. Its original text stays in GitHub's edit history and in the driver's log.`;
// -> the comments that must be neutralised: decision-style, from someone else, not neutralised yet
export const untrustedHeaded = (comments, trusted = trustedLogins()) => (comments || []).filter(c => c && !isTrusted(c.user && c.user.login, trusted)
  && HEADED.test(String(c.body || "")) && !String(c.body || "").startsWith(NEUTRAL_PREFIX));
const numberOf = url => { const m = /\/(?:issues|pulls)\/(\d+)$/.exec(String(url || "")); return m ? Number(m[1]) : null; };

// ---------------------------------------------------------------- GitHub, as the factory's user
// A command as the factory's user: [file, args]. With env.FORGE_NETNS set the command runs inside that network namespace
// (`ip netns exec <ns> runuser -u <user> -- ...`); without it, as the user directly.
export const forgeArgv = (env, rest) => (env.FORGE_NETNS
  ? ["ip", ["netns", "exec", env.FORGE_NETNS, "runuser", "-u", env.FORGE_USER, "--", ...rest]]
  : ["runuser", ["-u", env.FORGE_USER, "--", ...rest]]);
export const asForge = (env, cmd, extra = []) => forgeArgv(env, ["env", "-i", `HOME=/home/${env.FORGE_USER}`, `PATH=${CLEAN_PATH}`, "LANG=C.UTF-8", ...extra, ...cmd]);
export function gh(env, args, input) {
  if (env.RD_GH_CMD) { // tests: a stand-in that gets {args, input} and answers JSON
    const r = spawnSync("bash", ["-c", env.RD_GH_CMD], { input: JSON.stringify({ args, input: input || null }), encoding: "utf8" });
    if (r.status !== 0) throw new Error((r.stderr || "").trim() || "gh failed");
    return JSON.parse(r.stdout || "null");
  }
  const [file, argv] = asForge(env, ["gh", "api", ...args]);
  const r = spawnSync(file, argv, { input, encoding: "utf8", timeout: 120000, maxBuffer: 64 * 1024 * 1024, env: { PATH: ROOT_PATH } });
  if (r.status !== 0) throw new Error((r.stderr || "").trim().split("\n").pop() || `exit ${r.status}`);
  return JSON.parse(r.stdout || "null");
}

// ---------------------------------------------------------------- one look
export function trustLook(env, gh, state, now, record) {
  // who may decide comes with the call (env.TRUSTED_LOGINS, env.OWNER_LOGIN), never from a module global; the process's settings are the fallback
  const trusted = env.TRUSTED_LOGINS || trustedLogins(), owner = env.OWNER_LOGIN || ownerLogin();
  state.trust ||= {};
  const since = state.trust.since || iso(now - 7 * 24 * HOUR); // the history before the first look was checked by hand (2026-11-15: none)
  const repo = env.REPO;
  const open = new Map();
  const isOpen = n => { if (!open.has(n)) { try { const i = gh([`repos/${repo}/issues/${n}`]); open.set(n, i && i.state === "open"); } catch { open.set(n, null); } } return open.get(n); };
  let handled = 0, uncertain = 0;
  const neutralise = (c, kind) => {
    const n = numberOf(c.issue_url || c.pull_request_url);
    const who = (c.user && c.user.login) || "a deleted account";
    const open = n ? isOpen(n) : false;
    if (open === null) { uncertain++; return; } // not known: the cursor must not pass it
    if (!n || open !== true) return;
    if (env.DRY) { record({ kind: "would neutralise", url: c.html_url, author: who }); return; }
    gh(["-X", "PATCH", `repos/${repo}/${kind}/comments/${c.id}`, "--input", "-"], JSON.stringify({ body: neutralBody(who, now) }));
    try { if (c.node_id) gh(["graphql", "-f", `query=mutation { minimizeComment(input: {subjectId: ${JSON.stringify(c.node_id)}, classifier: OFF_TOPIC}) { clientMutationId } }`]); } catch {}
    record({ kind: "untrusted comment neutralised", item: n, url: c.html_url, author: who, original: String(c.body || "").slice(0, 2000) });
    handled++;
  };
  const page = url => { const all = []; for (let p = 1; ; p++) { const rows = gh([`${url}&per_page=100&page=${p}`]) || []; all.push(...rows); if (rows.length < 100) return all; if (p >= 100) throw new Error(`more than 10000 comments since ${since}: not all could be read`); } };
  for (const c of untrustedHeaded(page(`repos/${repo}/issues/comments?since=${encodeURIComponent(since)}&sort=updated&direction=desc`), trusted)) neutralise(c, "issues");
  for (const c of untrustedHeaded(page(`repos/${repo}/pulls/comments?since=${encodeURIComponent(since)}&sort=updated&direction=desc`), trusted)) neutralise(c, "pulls");
  const items = page(`repos/${repo}/issues?state=open&sort=updated&direction=desc`);
  for (const i of items.filter(i => String(i.updated_at || "") >= since && !(state.trust.read || {})[`${i.number}@${i.updated_at}`])) {
    for (const c of untrustedHeaded(page(`repos/${repo}/issues/${i.number}/comments?x=1`), trusted)) { open.set(i.number, true); neutralise({ ...c, issue_url: c.issue_url || `/repos/${repo}/issues/${i.number}` }, "issues"); }
    state.trust.read = Object.fromEntries([...Object.entries(state.trust.read || {}), [`${i.number}@${i.updated_at}`, 1]].slice(-500));
  }
  // An issue an untrusted account opened stays parked on sight, but once the owner adopted it it is left
  // alone (2026-11-18: the nightly scenario bot's failure issue was re-parked 8 times after the owner
  // lifted the park). Adopted means: an issue comment by the owner starting "Owner decision" that is
  // not a driver comment (the heading test of the 0.3 driver's ownerDecisionsOf, narrowed to the owner). Not the Apps (an AI run can post
  // as the builder App) and not a label (the AI run can add labels). Comments are fetched only for an
  // untrusted issue that is not parked, and an adoption is remembered. -> { by, at }, null, or "unknown".
  const adoptedBy = i => {
    if ((state.trust.adoptedByMichael || {})[String(i.number)]) return { by: "an earlier look", at: "" };
    let cs = [];
    try { cs = page(`repos/${repo}/issues/${i.number}/comments?x=1`); } catch { return "unknown"; } // not known: neither park nor adopt, the next look tries again
    const c = cs.find(c => c.user && c.user.login === owner && /^\s*Owner decision\b/i.test(c.body || "") && !String(c.body || "").includes("release-driver:"));
    return c ? { by: c.user.login, at: c.created_at || iso(now) } : null;
  };
  for (const i of items) {
    const labels = (i.labels || []).map(l => l.name || l);
    if (!isTrusted(i.user && i.user.login, trusted) && !labels.includes("needs-owner")) {
      const adopter = i.pull_request ? null : adoptedBy(i); // a stranger's pull request is never adopted by a comment: its code can change after
      if (adopter === "unknown") { /* retry next look */ } else if (adopter) {
        const key = String(i.number);
        if (!env.DRY && !(state.trust.adoptedByMichael || {})[key]) {
          state.trust.adoptedByMichael = Object.fromEntries([...Object.entries(state.trust.adoptedByMichael || {}), [key, 1]].slice(-500));
          record({ kind: "untrusted item left", item: i.number, url: i.html_url, author: (i.user && i.user.login) || "a deleted account", why: `adopted by ${adopter.by} at ${adopter.at}` });
        }
      } else {
      if (!env.DRY) gh(["-X", "POST", `repos/${repo}/issues/${i.number}/labels`, "--input", "-"], JSON.stringify({ labels: ["needs-owner"] }));
      record({ kind: "untrusted item parked", item: i.number, url: i.html_url, author: (i.user && i.user.login) || "a deleted account", why: "opened by an account that may not ask the factory for work" });
      handled++;
      }
    }
    if (!i.pull_request || String(i.updated_at || "") < since) continue; // a new review moves the item's time
    let reviews = [];
    try { reviews = gh([`repos/${repo}/pulls/${i.number}/reviews?per_page=100`]) || []; } catch { continue; }
    const tag = `release-driver-untrusted-review:${i.number}`;
    for (const r of reviews.filter(r => !isTrusted(r.user && r.user.login, trusted) && HEADED.test(String(r.body || "")))) {
      const key = `review:${r.id}`;
      if ((state.trust.reviews || []).includes(key)) continue;
      if (!env.DRY) {
        gh(["-X", "POST", `repos/${repo}/issues/${i.number}/labels`, "--input", "-"], JSON.stringify({ labels: ["needs-owner"] }));
        gh(["-X", "POST", `repos/${repo}/issues/${i.number}/comments`, "--input", "-"], JSON.stringify({ body: `The review ${r.html_url} came from an account that may not decide for this repository (${String((r.user && r.user.login) || "a deleted account").replace(/@/g, "")}). It is not an owner decision, contract or review, and the factory does not act on it.\n<!-- ${tag} -->` }));
        state.trust.reviews = [...(state.trust.reviews || []), key].slice(-500);
      }
      record({ kind: "untrusted review answered", item: i.number, url: r.html_url, author: (r.user && r.user.login) || "a deleted account", original: String(r.body || "").slice(0, 2000) });
      handled++;
    }
  }
  if (uncertain) throw new Error(`${uncertain} untrusted decision-style comment${uncertain === 1 ? "" : "s"} on items whose state could not be read; the next look tries again`);
  if (!env.DRY) state.trust.since = iso(now - 10 * 60000);
  return handled;
}

// The comments the questions helper and the queue worker really posted, from their own state files (root
// writes them; the AI run, as the factory's user, cannot): "factory-owner-questions:<message>:<id>" and

const readJson = (file, dflt) => { if (!fs.existsSync(file)) return dflt; return JSON.parse(fs.readFileSync(file, "utf8")); };
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

// One pass over one repository, under a lock (a second pass at the same time stops at once). env: { REPO, STATE_DIR,
// FORGE_USER, FORGE_NETNS, OWNER_LOGIN, TRUSTED_LOGINS, DRY, RD_GH_CMD (tests) }. -> { handled } | { busy } | { dry }
export function trustPass(env, deps, now, record) {
  if (env.DRY) return { dry: true };
  fs.mkdirSync(env.STATE_DIR, { recursive: true });
  const file = path.join(env.STATE_DIR, "trust.json"), lock = path.join(env.STATE_DIR, "trust.lock");
  try { if (now - fs.statSync(lock).mtimeMs > 30 * 60000) fs.rmSync(lock); } catch {}
  let fd;
  try { fd = fs.openSync(lock, "wx"); } catch (e) { if (e.code === "EEXIST") return { busy: true }; throw e; }
  try {
    const st = readJson(file, {});
    const handled = trustLook(env, deps.trustGh || deps.gh || ((a, i) => gh(env, a, i)), st, now, record);
    writeJson(file, st);
    return { handled };
  } finally { fs.closeSync(fd); fs.rmSync(lock, { force: true }); }
}
