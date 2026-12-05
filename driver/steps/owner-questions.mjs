// The owner-questions step: the factory answers its own questions (the book's chapter "Let a Software Factory Build Your
// Project", "The factory answers its own questions"). Every 15 minutes it reads each project's open "Owner decisions
// needed" issue (the pinned manager's list, owner/questions.mjs) and decides each question it has not decided yet, at
// once, by fixed rules in plain code (questions/severity.mjs and questions/choices.mjs; no AI, no model):
//   - the manager's recommendation, unless taking it spends money, publishes, sends something to other people or deletes
//     something, or changes the project's mission;
//   - else the first option that does none of these (with no recommendation: the option that is easiest to undo);
//   - when every option would, or the question offers nothing to choose from, the item waits (held): it stays parked.
// The decision is posted once as a comment on each item the question names (on the questions issue when it names none),
// headed "Manager decision", the form the manager and the loop act on, and needs-owner comes off every item a decision
// posted here frees and no open question still holds. Nothing is sent to the owner: the go for a finished version is not
// one of these questions, and stays the owner's (owner-releases). What was decided is in the Forge's private state
// (owner-questions/state.json) and in the driver's journal (`godspeed-forge driver status --decisions`).
//
// GitHub: a project set up with the Forge (setup's records and App details on this server) is read and written with its
// builder App; any other project in the driver's settings with the gh sign-in of the factory's account (server.factory_user).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { tokenFor, missingRecords, forgeState, factoryLogins, forgeCommand } from "./owner/access.mjs";
import { githubClient, repoPath } from "./owner/github.mjs";
import { DEFAULT_STATE, forgePaths, readQuestions, saveQuestions, withLock, setUpProjects, nowMs, iso, hasAppDetails } from "./owner/records.mjs";
import { parseQuestions, pickIssue, decidesQuestion, OWNER_LABEL } from "./owner/questions.mjs";
import { runAsAsync } from "./owner/run.mjs";
import { severityOf } from "./questions/severity.mjs";
import { itemsOf } from "./questions/choices.mjs";

// forOwner: what the owner reads when this step is not working (never its internal name)
export const STEP = { name: "owner-questions", everyMinutes: 15, maxMinutes: 15, inRound: false, forOwner: "the part that answers the factory's questions" };
export const SETTINGS = [
  { key: "forge.state_dir", required: false, default: DEFAULT_STATE, meaning: "the Forge's private state: setup's records, the App details, the release records and what this step decided" },
  { key: "steps.owner-questions.gh", required: false, default: "the Forge config's commands.gh, else gh", meaning: "the gh whose sign-in the factory runs as; its login is one of the identities whose questions issue is trusted, and it reads and writes for a project not set up with the Forge" },
  { key: "owner.name", required: false, default: "the owner", meaning: "how a decision names the owner" },
];

const dig = (o, key) => key.split(".").reduce((a, k) => (a == null ? undefined : a[k]), o);
const labelNames = item => (item.labels || []).map(l => (typeof l === "string" ? l : l && l.name)).filter(Boolean);

// ---------------------------------------------------------------- the decision comment
// The marker the questions step of the Forge 0.3.x put on its decisions too, so a question decided then is never decided again.
export const keyId = key => "factory-question-" + crypto.createHash("sha1").update(String(key)).digest("hex").slice(0, 10);
export const decisionMarker = key => `<!-- factory-question:${keyId(key)} -->`;
// The heading the pinned factory's loop and manager honour for a decision taken for the owner (its loop-pick and manage
// commands: "Manager decision (Mission Control, on <owner>'s standing instruction", anything may follow), so a decision posted
// here settles the question for the factory exactly as the 0.3 questions step's did. The rules are the owner's standing
// instruction: the book's "The factory answers its own questions".
export const DECISION_PREFIX = "Manager decision (Mission Control, on ";
const cleanHeading = h => String(h).replace(/\s*\((?:[^()]*#\d+[^()]*|new \d{4}-\d\d-\d\d[^()]*)\)/g, "").replace(/\s+/g, " ").trim();
const ownerWords = owner => (!owner || owner === "the owner" ? { who: "the owner", his: "the owner's" } : { who: owner, his: `${owner}'s` });
export const decisionHeading = owner => `${DECISION_PREFIX}${ownerWords(owner).his} standing instruction: the Forge's fixed rules for the factory's questions)`;
const HOW_WHY = {
  recommended: ({ who }) => `it is the manager's recommendation, and taking it spends no money, publishes nothing, sends nothing to other people and deletes nothing, so the factory takes it at once instead of stopping to ask ${who}.`,
  "keeps the mission": ({ his }) => `the recommended option would change the project's mission, which the factory never does on ${his} behalf; this option keeps the mission as it is.`,
  "most reversible": () => "the question gives no recommendation, and this is the option that is easiest to undo.",
  "safe choice": ({ his }) => `the recommended option would spend money, publish, send something to other people or delete something, which the factory never does on ${his} behalf; this option does none of that.`,
  held: ({ his }) => `every way forward would spend money, publish, send something to other people or delete something, which the factory never does on ${his} behalf, so the item stays parked.`,
  "nothing to choose": () => "the question offers nothing to choose from, so the factory takes no answer by itself and the item stays parked.",
};
export const HELD_TEXT = "Held: the factory spends, publishes and deletes nothing here, so the item stays parked.";
// -> { how, choice, held } for one question: the fixed rules' pick
export function decide(q) {
  const pick = severityOf(q).pick;
  if (!pick) return { how: "nothing to choose", choice: HELD_TEXT, held: true, pick: null };
  const choice = pick.option ? `option (${pick.option.label}): ${pick.option.text}` : pick.text;
  return { how: pick.how, choice, held: pick.how === "held", pick };
}
export function decisionBody({ q, d, owner, link }) {
  const w = ownerWords(owner);
  return `${decisionHeading(owner)} on the question "${cleanHeading(q.heading)}"${link ? ` (${link})` : ""}: ${String(d.choice).replace(/\.*$/, ".")}\n` +
    `Why: ${HOW_WHY[d.how](w)}${d.how === "recommended" && d.pick && d.pick.option ? ` The manager wrote: "${String(d.pick.recommendation).slice(0, 300)}"` : ""}\n` +
    `Every check and the acceptance criteria stay exactly as they are.\n${decisionMarker(q.key)}`;
}

// ---------------------------------------------------------------- GitHub
// The gh sign-in of the factory's account as a client with the calls this step makes. -> { list, post, del }
export function ghClient(settings, { gh = forgeCommand(settings, "owner-questions", "gh", "gh"), run = runAsAsync } = {}) {
  const api = async args => {
    const r = await run(settings, gh, ["api", ...args], { timeoutMs: 60000, env: { GH_PROMPT_DISABLED: "1" } });
    if (r.status !== 0) { const e = new Error(`gh api ${args.filter(a => !String(a).startsWith("body=")).join(" ")}: ${(r.stderr || "").trim().split("\n").pop() || `exit ${r.status}`}`); e.notFound = /\b404\b|not found/i.test(r.stderr || ""); throw e; }
    try { return JSON.parse(r.stdout || "null"); } catch { return null; }
  };
  const rel = p => String(p).replace(/^\/+/, "");
  return {
    async list(p, pages = 3) {
      const rows = [];
      for (let page = 1; page <= pages; page++) {
        const got = await api([`${rel(p)}${p.includes("?") ? "&" : "?"}per_page=100&page=${page}`]);
        const list = Array.isArray(got) ? got : [];
        rows.push(...list);
        if (list.length < 100) break;
      }
      return rows;
    },
    post: (p, body) => api(["-X", "POST", rel(p), "-f", `body=${body.body}`]),
    async del(p) { try { await api(["-X", "DELETE", rel(p)]); return true; } catch (e) { if (e.notFound) return false; throw e; } },
  };
}

// How this step reaches one project. -> { gh, how } or null when it cannot (skipped quietly)
async function accessFor(ctx, state, project, registered) {
  if (ctx.impl && ctx.impl.client) return { gh: ctx.impl.client(project.repository), how: "stand-in" };
  if (registered.has(project.repository) && hasAppDetails(state, project.repository)) {
    return { gh: githubClient({ token: await tokenFor(ctx, state, project.repository, "builder"), api: ctx.githubApi, fetch: ctx.fetch }), how: "the builder App" };
  }
  if (dig(ctx.settings, "server.factory_user")) return { gh: ghClient(ctx.settings, { ...(ctx.impl && ctx.impl.gh ? { gh: ctx.impl.gh } : {}), ...(ctx.impl && ctx.impl.run ? { run: ctx.impl.run } : {}) }), how: "the factory's gh sign-in" };
  return null;
}

// The driver's journal, where `godspeed-forge driver status --decisions` reads what was decided. -> true when written
function journal(ctx, line) {
  const dir = dig(ctx.settings, "server.state_dir");
  if (!dir) return true;
  try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, "journal.jsonl"), JSON.stringify(line) + "\n"); return true; } catch { return false; }
}

// ---------------------------------------------------------------- one project
async function lookAt(ctx, state, project, access, now) {
  const repository = project.repository, base = repoPath(repository), gh = access.gh;
  const issues = await gh.list(`${base}/issues?state=open`, 3);
  // only the factory's own questions issue counts: one opened by the builder App or by the gh sign-in it runs as
  const cached = readQuestions(state).ghLogin || null;
  const who = await factoryLogins(ctx.settings, state, project, { ...(ctx.impl && ctx.impl.gh ? { gh: ctx.impl.gh } : {}), ...(ctx.impl && ctx.impl.run ? { run: ctx.impl.run } : {}), cached });
  const issue = pickIssue(issues, who.logins);
  const said = [];
  if (!issue) return said;
  // a decision on GitHub counts from the factory's own logins, the project's Apps and the owner
  const trusted = new Set([...who.logins, ...[dig(ctx.settings, "owner.github_login"), project.apps && project.apps.builder && `${project.apps.builder}[bot]`, project.apps && project.apps.release && `${project.apps.release}[bot]`].filter(Boolean).map(s => String(s).toLowerCase())]);
  const byTrusted = c => trusted.has(String((c.user && c.user.login) || "").toLowerCase());
  const parsed = parseQuestions(issue.body).filter(x => !x.note);
  const link = issue.html_url || `https://github.com/${repository}/issues/${issue.number}`;
  const owner = dig(ctx.settings, "owner.name");
  const comments = new Map(); // item -> its comments, read once per run
  const commentsOf = async n => { if (!comments.has(n)) comments.set(n, await gh.list(`${base}/issues/${n}/comments`, 5)); return comments.get(n); };
  const parked = new Set(issues.filter(i => labelNames(i).includes(OWNER_LABEL)).map(i => Number(i.number)));
  const done = new Map(); // key -> what happened to it in this run
  for (const q of parsed) {
    const items = itemsOf(q.heading).filter(n => n !== issue.number);
    const known = readQuestions(state).questions.find(x => x.repository === repository && x.key === q.key);
    // a record from a question that named other items ("Status of #80", then "Status of #81": the key leaves numbers out) is an earlier question
    if (known && ["decided", "held", "answered-elsewhere"].includes(known.status) && (known.items || []).join(",") === items.join(",")) continue;
    // settled on the questions issue already: the owner's answer, or the manager's own decision
    if ((await commentsOf(issue.number)).some(c => byTrusted(c) && decidesQuestion(c, q, null))) { done.set(q.key, { status: "answered-elsewhere", items }); continue; }
    const d = decide(q);
    const targets = items.length ? items : [issue.number];
    const body = decisionBody({ q, d, owner, link: items.length ? link : "" });
    let posted = 0, already = 0;
    if (ctx.dry) { said.push(`would decide "${q.heading}": ${d.choice} (${d.how})`); continue; }
    try {
      for (const n of targets) {
        // a decision already on the item (a run that stopped half way, a lost record, the Forge 0.3.x) is never posted twice
        if ((await commentsOf(n)).some(c => byTrusted(c) && String(c.body || "").includes(decisionMarker(q.key)))) { already++; continue; }
        await gh.post(`${base}/issues/${n}/comments`, { body });
        posted++;
      }
    } catch (e) { said.push(`"${q.heading}" could not be put on every item (${String(e.message).slice(0, 160)}); the rest follows next run`); continue; }
    const at = iso(now);
    // the journal is the record of what was decided for the owner: unwritten, the decision is not recorded and the next run
    // (which finds it on every item and posts nothing) writes it then
    if (!journal(ctx, { t: "decision", at, repo: repository, question: q.heading, key: q.key, how: d.how, choice: String(d.choice).slice(0, 400), targets, by: "the owner-questions step" })) { said.push(`"${q.heading}" is posted, but the driver's journal could not be written; it is recorded next run`); continue; }
    // a decision found on GitHub but not in the record comes from a run that stopped after posting it, before the record
    // and the park's lifting (or from a lost record): its park is lifted now. An item the loop parked again for another
    // reason has a new open question naming it, which keeps it parked (holding, below).
    done.set(q.key, { status: d.held ? "held" : "decided", items, decided: { at, how: d.how, choice: String(d.choice).slice(0, 400), targets, posted: posted > 0, lifted: d.held ? at : null } });
    said.push(`${d.held ? "held" : "decided"} "${q.heading}" (${d.how}${already ? `, already on ${already} of its items` : ""})`);
  }
  if (ctx.dry) return said;
  let toLift = [];
  await withLock(forgePaths(state).questionsLock, async () => {
    const rec = readQuestions(state);
    if (who.ghLogin) rec.ghLogin = who.ghLogin;
    const keys = new Set(parsed.map(x => x.key));
    for (const x of rec.questions) if (x.repository === repository && ["told", "pending", "kept"].includes(x.status) && !keys.has(x.key)) { x.status = "withdrawn"; x.withdrawnAt = iso(now); }
    for (const q of parsed) {
      const r = done.get(q.key);
      if (!r) continue;
      let x = rec.questions.find(y => y.repository === repository && y.key === q.key);
      if (!x) { x = { repository, key: q.key, firstSeen: iso(now) }; rec.questions.push(x); }
      Object.assign(x, { issue: issue.number, number: q.number, heading: q.heading, status: r.status, items: r.items, ...(r.decided ? { decided: r.decided } : {}) });
    }
    // needs-owner comes off an item once a decision posted here freed it and no open question still holds it
    const holding = new Set();
    for (const q of parsed) {
      const x = rec.questions.find(y => y.repository === repository && y.key === q.key);
      if (!x || x.status !== "decided") for (const n of itemsOf(q.heading)) holding.add(n);
    }
    toLift = rec.questions.filter(x => x.repository === repository && x.status === "decided" && x.decided && !x.decided.lifted && keys.has(x.key));
    await saveQuestions(state, rec);
    toLift = toLift.map(x => ({ key: x.key, heading: x.heading, items: (x.items || []).filter(n => !holding.has(n)), held: (x.items || []).some(n => holding.has(n)) }));
  });
  const lifted = [];
  for (const l of toLift) {
    if (l.held) continue; // another open question still holds one of its items: looked at again next run
    let ok = true;
    for (const n of l.items.filter(n => parked.has(n))) {
      try { await gh.del(`${base}/issues/${n}/labels/${OWNER_LABEL}`); parked.delete(n); } catch (e) { ok = false; said.push(`needs-owner could not come off #${n} (${String(e.message).slice(0, 120)})`); }
    }
    if (ok) lifted.push(l);
  }
  if (lifted.length) {
    await withLock(forgePaths(state).questionsLock, async () => {
      const rec = readQuestions(state);
      for (const l of lifted) { const x = rec.questions.find(y => y.repository === repository && y.key === l.key); if (x && x.decided) x.decided.lifted = iso(now); }
      await saveQuestions(state, rec);
    });
    const items = [...new Set(lifted.flatMap(l => l.items))];
    if (items.length) said.push(`needs-owner off ${items.map(n => `#${n}`).join(", ")}`);
  }
  return said;
}

// -> { ok, summary, error? }
export async function run(ctx) {
  const settings = ctx.settings || {};
  const state = forgeState(settings);
  const registered = new Set(setUpProjects(state).map(p => p.repository));
  const projects = (ctx.projects || []).filter(p => p && p.repository);
  if (!projects.length) return { ok: true, summary: "owner-questions: no project in the settings" };
  const now = nowMs(ctx.now);
  const said = [], errors = [], skipped = [];
  for (const project of projects) {
    try {
      const access = await accessFor(ctx, state, project, registered);
      if (!access) { skipped.push(project.repository); continue; }
      said.push(...(await lookAt(ctx, state, project, access, now)).map(s => `${project.repository}: ${s}`));
    } catch (e) {
      if (missingRecords(e)) skipped.push(project.repository);
      else errors.push(`${project.repository}: ${String(e && e.message || e).slice(0, 200)}`);
    }
  }
  const summary = `owner-questions: ${said.length ? said.join("; ") : "nothing new"}${skipped.length ? `; skipped (no way to reach GitHub): ${skipped.join(", ")}` : ""}`;
  return errors.length ? { ok: false, summary, error: errors.join("; ").slice(0, 400) } : { ok: true, summary };
}
