// Which answer the factory may take for one of its own questions (the owner-questions step). No question pages the
// owner, since 2026-11-28 (the first owner: "I just want a harness that takes care of all questions. Full stop."). An
// option whose action would itself
//   money    spend money or raise a spending limit, subscription or paid plan,
//   publish  publish, go live, post publicly or send something to people other than the owner,
//   delete   delete something,
// is never taken: the first option that is none of them is (a "safe choice"), and when there is none the item is held
// (it stays parked). Everything else is decided at once with the manager's recommendation, or with none, the most
// reversible option.
//
// Plain code: a fixed word list per category (page-words.json), no model, so the rule is the same on every run
// and can be read and tested.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pickOption, parseOptions } from "./choices.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const WORDS = JSON.parse(fs.readFileSync(path.join(HERE, "page-words.json"), "utf8"));
export const CATEGORIES = Object.keys(WORDS).filter(k => !k.startsWith("_"));
const compiled = Object.fromEntries(CATEGORIES.map(c => [c, WORDS[c].patterns.map(p => new RegExp(p, "gi"))]));
// a negation right before the words turns them around ("do not publish it yet", "without spending money"); only a
// tight one counts, a few words at most, so a "no" earlier in the sentence never hides an action that pages
// ("Do not delay and email the maintainer" is no negation of the email: the words between never hold "and", "or", "then";
// nor are "do not hesitate to email", "don't forget to delete")
const NEGATED = /\b(?:not|never|don'?t|doesn'?t|won'?t|cannot|can'?t|no longer|without|instead of|rather than|avoid|avoids|avoiding|refuse to|stop)\s+(?!(?:hesitate|forget|fail|neglect|delay|wait|miss|hold off)\b)(?:(?!(?:and|or|then|but|so|also)\b)\w+\s+){0,2}$/i;
// something the product lets its own users do is how the product behaves, not an act of the factory ("users can delete
// their notes", "a closed person can still read their messages and delete their account", "let people invite a friend"):
// only the words right before the action count
const WHO = "(?:users?|people|persons?|members?|customers?|visitors?|clients?|accounts?|they|you|everyone|anyone)";
const MAY = "(?:can|could|may|might|be able to|will be able to|are able to|is able to)(?:\\s+(?:still|also|now|then|only|always))?";
const PRODUCT = new RegExp(`\\b(?:${WHO}\\s+(?:\\w+\\s+)?${MAY}(?:\\s+(?:[\\w']+\\s+){1,4}(?:and|or))?|(?:lets?|letting|allows?|allowing|enables?|enabling)\\s+(?:the\\s+|a\\s+|each\\s+|every\\s+|its\\s+|their\\s+)?(?:${WHO.slice(3, -1)}|person|owners?|them)(?:\\s+to)?)\\s+$`, "i");
// an answer that declines: it never takes on the action its question asks about
const DECLINES = /^\s*(?:no|not|none|nobody|no one|neither|never|nothing|don'?t|do not|wait|keep|leave|skip)\b/i;

// -> {category, why, matched} for the first category a text hits, else null
export function categoryOf(text) {
  const t = String(text || "").replace(/\s+/g, " ");
  for (const c of CATEGORIES) for (const re of compiled[c]) {
    re.lastIndex = 0;
    for (let m; (m = re.exec(t));) {
      const before = t.slice(Math.max(0, m.index - 60), m.index);
      if (!NEGATED.test(before.slice(-40)) && !PRODUCT.test(before)) return { category: c, why: WORDS[c].why, matched: m[0] };
      if (!m[0].length) re.lastIndex++;
    }
  }
  return null;
}

// The text that says what would be done: the option the factory would take and the manager's recommendation.
// A recommendation naming an option the text does not list is read together with the heading and every option,
// so an unreadable list never hides a dangerous action.
export function actionText(q, pick = pickOption(q)) {
  if (!pick) return String(q.heading || "");
  if (pick.labelUnresolved) return [q.heading, pick.recommendation, ...parseOptions(q.body).map(o => o.text)].join(" \n ");
  return [pick.text, pick.how === "recommended" ? pick.recommendation : ""].filter(Boolean).join(" \n ");
}

// -> {page: false, pick}, always. pick is null only when the question offers nothing to pick from and asks for none
// of the three actions: the item is held then too (owner-questions.mjs).
// 2026-11-28, the owner: "I just want a harness that takes care of all questions. Full stop." So nothing is ever paged.
// A pick whose own text hits a category is never taken; the first option that hits none is (a "safe choice"), and when
// every option hits one, or the question itself does, the item is held: the factory spends, publishes and deletes
// nothing, and the item stays parked.
export function severityOf(q) {
  const pick = pickOption(q);
  const options = pick ? pick.options : parseOptions(q.body);
  // inline options share their action with the sentence before "(a)" and with the heading, so those count too; so does the
  // heading for a listed option that only answers it: one of three words or fewer, or any answer to a who, whom, which,
  // what or where question ("Who should we email?": "Alice from the upstream team"), never an answer that declines
  // ("No", "Nobody", "Wait", "Keep it as it is")
  const stem = options.length && options[0].stem !== undefined ? `${q.heading} ${options[0].stem} ` : "";
  const heading = `${String(q.heading || "").replace(/[?:]/g, " ")} `;
  const asks = /\b(?:who|whom|whose|which|what|where)\b/i.test(String(q.heading || ""));
  const before = text => stem || ((asks || String(text || "").trim().split(/\s+/).filter(Boolean).length <= 3) && !DECLINES.test(String(text || "")) ? heading : "");
  if (pick && !pick.labelUnresolved && !categoryOf(before(pick.text) + actionText(q, pick))) return { page: false, pick };
  const safe = (pick || !options.length) && options.find(o => o !== (pick && pick.option) && !categoryOf(before(o.text) + o.text)); // never the rejected pick
  if (safe) return { page: false, pick: { how: "safe choice", label: safe.label, option: safe, text: safe.text, recommendation: pick ? pick.recommendation : "", options } };
  if (categoryOf(pick ? before(pick.text) + actionText(q, pick) : `${q.heading} ${q.body || ""}`)) {
    return { page: false, pick: { how: "held", label: null, option: null, text: "Held: the factory spends, publishes and deletes nothing here, so the item stays parked.", recommendation: (pick && pick.recommendation) || "", options } };
  }
  return { page: false, pick };
}
