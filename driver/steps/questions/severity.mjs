// Which factory questions page the owner: none, since 2026-11-28. The owner: "I just want a harness that takes care of
// all questions. Full stop." Before that (2026-11-24) only the highest severity paged, as on-call paging does it: a
// question whose action would itself
//   money    spend money or raise a spending limit, subscription or paid plan,
//   publish  publish, go live, post publicly or send anything to people other than the owner,
//   delete   irreversibly delete people's data or accounts.
// Those three words still decide what Mission Control never does for him: such an option is not taken, the first option
// that is none of them is (a "safe choice"), and when there is none the item is held (parked). Everything else is
// decided at once with the manager's recommendation, or with none, the most reversible option.
//
// Plain code: a fixed word list per category (page-words.json), no model, so the rule is the same on every run
// and can be read and tested.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pickOption, parseOptions, changesMission } from "./choices.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const WORDS = JSON.parse(fs.readFileSync(path.join(HERE, "page-words.json"), "utf8"));
export const CATEGORIES = Object.keys(WORDS).filter(k => !k.startsWith("_"));
const compiled = Object.fromEntries(CATEGORIES.map(c => [c, WORDS[c].patterns.map(p => new RegExp(p, "gi"))]));
// a negation right before the words turns them around ("do not publish it yet", "without spending money"); only a
// tight one counts, a few words at most, so a "no" earlier in the sentence never hides an action that pages
const NEGATED = /\b(?:not|never|don'?t|doesn'?t|won'?t|without|instead of|rather than|avoid|avoids|avoiding|refuse to|stop)\s+(?:\w+\s+){0,2}$/i;

// -> {category, why, matched} for the first category a text hits, else null
export function categoryOf(text) {
  const t = String(text || "").replace(/\s+/g, " ");
  for (const c of CATEGORIES) for (const re of compiled[c]) {
    re.lastIndex = 0;
    for (let m; (m = re.exec(t));) {
      if (!NEGATED.test(t.slice(Math.max(0, m.index - 40), m.index))) return { category: c, why: WORDS[c].why, matched: m[0] };
      if (!m[0].length) re.lastIndex++;
    }
  }
  return null;
}

// The text that says what would be done: the option Mission Control would take and the manager's recommendation.
// A recommendation naming an option the text does not list is read together with the heading and every option,
// so an unreadable list never hides a dangerous action.
export function actionText(q, pick = pickOption(q)) {
  if (!pick) return String(q.heading || "");
  if (pick.labelUnresolved) return [q.heading, pick.recommendation, ...parseOptions(q.body).map(o => o.text)].join(" \n ");
  return [pick.text, pick.how === "recommended" ? pick.recommendation : ""].filter(Boolean).join(" \n ");
}

// -> {page: false, pick}, always. pick is null only when the question offers nothing to pick from and asks for none
// of the three actions: Mission Control's decide helper takes it.
// 2026-11-28, the owner: "I just want a harness that takes care of all questions. Full stop." So nothing is ever paged.
// A pick whose own text hits a category is never taken; the first option that hits none is (a "safe choice"), and when
// every option hits one, or the question itself does, the item is held: Mission Control spends, publishes and deletes
// nothing, and the item stays parked.
export function severityOf(q) {
  const pick = pickOption(q);
  // an inline option shares its action with the sentence before "(a)" and with the heading, so those count too
  const withStem = (o, t) => o && o.stem !== undefined ? `${q.heading} ${o.stem} ${t}` : t;
  if (pick && !pick.labelUnresolved && !categoryOf(withStem(pick.option, actionText(q, pick)))) return { page: false, pick };
  const options = pick ? pick.options : parseOptions(q.body);
  const safe = (pick || !options.length) && options.find(o => o !== (pick && pick.option) && !categoryOf(withStem(o, o.text)) && !changesMission(o.text)); // never the rejected pick, never a mission change
  if (safe) return { page: false, pick: { how: "safe choice", label: safe.label, option: safe, text: safe.text, recommendation: pick ? pick.recommendation : "", options } };
  if (categoryOf(pick ? withStem(pick.option, actionText(q, pick)) : `${q.heading} ${q.body || ""}`)) {
    return { page: false, pick: { how: "held", label: null, option: null, text: "Held: Mission Control spends, publishes and deletes nothing here, so the item stays parked.", recommendation: (pick && pick.recommendation) || "", options } };
  }
  return { page: false, pick };
}
