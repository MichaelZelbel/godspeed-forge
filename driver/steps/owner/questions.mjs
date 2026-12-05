// The factory's questions: how the pinned manager writes them, which issue is the factory's own, and which comment
// settles one. The owner-questions step decides them (driver/steps/owner-questions.mjs).
//
// The pinned Archon manager (.archon/workflows/sdlc/manager/commands/manage.md, "Owner decisions") keeps exactly
// one open issue titled "Owner decisions needed", lists each open question with the options, its recommendation
// and a default ("If there is no answer by <date 48 hours from now>, the loop will <the default>."), applies the
// default after that date except for product direction, scope and look and feel, and removes a question once it
// is answered or defaulted. In practice each question is a heading "### <n>. <question>", a paragraph, options
// "- (a) ...", a "Recommendation:" line and a "Default:" or "No default:" line (a manager of the first owner's own
// writes "### <question>" with no number and its options inline, "Options: (a) ...; (b) ...": both are read). The manager is an agent that
// reads the issue's comments; the answer it acts on is a comment headed "Owner decision" (manage.md names "an
// `Owner decision` comment" as the owner's own words), the form "Owner decision (question <n>: <question>)"
// with the owner's words quoted, which it has acted on before. The loop never works an item labelled
// `needs-owner`, and treats the "Owner decisions needed" issue as the manager's own record, never as work
// (.shared/workable.ts).

import { itemsOf } from "../questions/choices.mjs";

export const TITLE = "Owner decisions needed";
export const OWNER_LABEL = "needs-owner";

export const keyOf = heading => String(heading).toLowerCase().replace(/#\d+/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const OPTION = /^\s*[-*]?\s*\(?([a-c1-3])\)\s+(.+?)\s*$/i;
const DEADLINE = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::\d{2})?\s*(?:UTC|Z)/g;

// -> [{ number, heading, body, key, options: [{ label, text }], deadline (ms|null), fallback (text|null), note }]
export function parseQuestions(text) {
  const lines = String(text || "").replace(/\r/g, "").split("\n");
  const found = [];
  let cur = null;
  for (const line of lines) {
    const h = /^###\s+(.+?)\s*$/.exec(line);
    if (h) { const n = /^(\d+)\.\s+(.+)$/.exec(h[1]); cur = { number: n ? Number(n[1]) : null, heading: n ? n[2] : h[1], lines: [] }; found.push(cur); continue; }
    if (/^#{1,2}\s/.test(line)) { cur = null; continue; }
    if (cur) cur.lines.push(line);
  }
  return numberAndKey(found).map(q => {
    const body = q.lines.join("\n").trim();
    const options = [];
    for (const line of q.lines) {
      const m = OPTION.exec(line);
      if (m) options.push({ label: `(${m[1].toLowerCase()})`, text: m[2].trim() });
    }
    if (!options.length) {
      const inline = /(?:^|\n)\s*Options?:\s*([\s\S]*?)(?:\n\s*\n|\n\s*Recommend|$)/i.exec(body);
      if (inline) {
        const parts = inline[1].split(/\(([a-c])\)\s*/i).slice(1);
        for (let i = 0; i + 1 < parts.length; i += 2) options.push({ label: `(${parts[i].toLowerCase()})`, text: parts[i + 1].replace(/\s+/g, " ").trim().replace(/[;,]\s*(?:or\s*)?$/i, "") });
      }
    }
    const stamps = [...body.matchAll(DEADLINE)];
    const last = stamps.at(-1);
    const deadline = last ? Date.UTC(+last[1], +last[2] - 1, +last[3], +last[4], +last[5]) : null;
    let fallback = null;
    const will = /no answer by[^,\n]*,\s*(?:the loop|it|the factory|I)\s+will\s+([^.\n]+)/i.exec(body);
    const def = /^\s*[-*]?\s*Default:\s*(.+?)\s*$/im.exec(body);
    if (will) fallback = will[1].trim();
    else if (def && !/^no default/i.test(def[1])) fallback = def[1].replace(DEADLINE, "").replace(/\bby\s*\.?$/i, "").replace(/[.\s]+$/, "").trim() || null;
    const note = /no decision needed|for your information/i.test(q.heading);
    const rec = /(?:^|\n)\s*[-*]?\s*Recommendation:\s*\(?([a-c1-3])\)/i.exec(body);
    const recommended = rec ? (/\d/.test(rec[1]) ? Number(rec[1]) : "abc".indexOf(rec[1].toLowerCase()) + 1) : null;
    return { number: q.number, heading: q.heading, body, key: q.key, options: options.slice(0, 3), recommended: recommended && recommended <= options.length ? recommended : null, deadline: fallback ? deadline : null, fallback, note };
  });
}

// The numbers and keys of an issue's questions, as the Forge 0.3.x numbered and keyed them, so a question it decided then
// has the same key, and its decision the same marker, now. An unnumbered question gets the lowest number no other question
// of the issue uses; two questions whose titles differ only in their reference numbers ("Sync? (#12)", "Sync? (#13)") are
// two questions: the first keeps the plain key, a later one adds its numbers. -> the entries with number and key, empty
// titles left out
export function numberAndKey(entries) {
  const list = entries.filter(q => keyOf(q.heading));
  const used = new Set(list.map(q => q.number).filter(Boolean));
  let next = 1;
  for (const q of list) if (!q.number) { while (used.has(next)) next++; q.number = next; used.add(next); }
  const seen = new Set();
  for (const q of list) {
    let k = keyOf(q.heading);
    if (seen.has(k)) {
      const base = `${k} items ${itemsOf(q.heading).join(" ") || `n${q.number}`}`;
      k = base;
      for (let i = 2; seen.has(k); i++) k = `${base} ${i}`;
    }
    seen.add(k);
    q.key = k;
  }
  return list;
}

// The factory's own open "Owner decisions needed" issue: the oldest one opened by a login in `trusted` (the identities the
// factory writes as, access.mjs factoryLogins). An issue with that title opened by anyone else is never read, told or
// answered: a stranger could otherwise put a question to the owner and receive the owner's answer.
export const openedBy = issue => String((issue && issue.user && issue.user.login) || "").toLowerCase();
export const pickIssue = (issues, trusted) => (issues || [])
  .filter(i => i && !i.pull_request && i.state !== "closed" && String(i.title).trim() === TITLE && trusted && trusted.has(openedBy(i)))
  .sort((a, b) => Number(a.number) - Number(b.number))[0] || null;

// A comment that settles question `pq`: the owner's answer, or the manager's decision (from the factory's own
// login: `trusted`, a Set of lowercase logins, or null for any). The Forge's own relayed answer counts too.
export function decidesQuestion(comment, pq, trusted = null) {
  const body = String(comment && comment.body || "");
  const owner = /^\s*Owner decision\b/.test(body);
  const manager = /^\s*Manager decision\b/.test(body) && (!trusted || trusted.has(String(comment.user && comment.user.login || "").toLowerCase()));
  if (!owner && !manager) return false;
  return new RegExp(`question\\s+${pq.number}\\b`, "i").test(body) || body.includes(pq.heading) || body.includes(tidyHeading(pq.heading));
}
const tidyHeading = h => String(h).replace(/\s*\([^)]*#\d+[^)]*\)/g, "").trim();
