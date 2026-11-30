import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TEST_ENV } from "../../env.mjs";
import { test, runCases } from "../case-test.mjs";
import { readDecisions, run } from "../../../release-driver/release-driver.mjs";

const repo = TEST_ENV.FD_REPO;
const release = "godspeed-2.0.0-beta.25-review-progress";
const now = Date.parse("2026-11-15T14:00:00Z");
const ago = hours => new Date(now - hours * 3600000).toISOString();
const author = { login: TEST_ENV.FD_BUILDER_APP, __typename: "Bot" };
const comment = (createdAt, body) => ({ createdAt, author, body });
const review = (hours, dispositions) => comment(ago(hours), [
  "Loop review: sent back (route: continue)", "",
  "| Line | Disposition | Reason |",
  "| --- | --- | --- |",
  ...dispositions.map((action, i) => `| D${i + 1} | \`${action}\` | Evidence for the line |`),
].join("\n"));

const capNotice = "The loop has reached its cap of two send-backs on PR #612.";

async function look(latest, verify, parkNote = "PR #612 reached two review send-backs.", {
  issueParkedAt = ago(1), prParkedAt = ago(1), noticeAt = ago(1), reset = null, noticeOnPr = false, laterReview = null, issueComments = [], prComments = [], useHelper = false,
} = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "forge-review-progress-"));
  const stateFile = path.join(tmp, "decisions.jsonl");
  const past = (useHelper ? [] : [10, 8]).map(hours => ({ at: ago(hours), kind: "decided", release, item: 609, handled: true }));
  fs.writeFileSync(stateFile, past.map(entry => JSON.stringify(entry)).join("\n") + "\n");
  const url = `https://github.com/${repo}`;
  const pr = { number: 612, url: `${url}/pull/612`, state: "OPEN", labels: ["needs-owner"], parkedAt: prParkedAt,
    comments: [review(3, ["blocks", "blocks"]), latest, ...prComments] };
  const it = { number: 609, url: `${url}/issues/609`, title: "Release item", state: "OPEN", labels: ["beta.25", "needs-owner"],
    parkedAt: issueParkedAt, comments: [...(reset ? [reset] : []), ...issueComments], prs: [pr] };
  if (laterReview) pr.comments.push(laterReview);
  if (parkNote) (noticeOnPr ? pr : it).comments.push(comment(noticeAt, parkNote));
  const writes = [];
  let amendment;
  let helperCalls = 0;
  const saved = process.env.FD_TRUSTED_LOGINS;
  process.env.FD_TRUSTED_LOGINS = TEST_ENV.FD_TRUSTED_LOGINS;
  try {
    const result = await run({ REPO: repo, STATE_DIR: tmp, QUESTIONS_DIR: tmp }, {
      now: () => now, log: () => {}, deadEnds: () => [], autoStage: () => ({}), template: "", protected: [],
      releases: () => [{ id: release, tickets: ["01-done.md", "02-item.md"], plan: [
        `repository: ${repo}`, "Status: approved on 2026-11-15.",
        "Issues: item 1 #600, 2 #609",
        "An item that reaches a dead end leaves the release, the rest ships.",
      ].join("\n") }],
      world: () => ({ items: [{ number: 600, state: "CLOSED" }, it], owner: { questions: [] }, main: { required: "success" } }),
      gh: (args, input) => {
        if (args[0] !== "-X") return [];
        writes.push({ method: args[1], target: args[2], body: input && JSON.parse(input).body });
        return { id: writes.length };
      },
      records: { read: () => null, write: files => { amendment = JSON.parse(Object.values(files)[0]); return "amendment"; } },
      factory: () => null,
      testMachine: () => null,
      tell: () => false,
      check: () => assert.fail("automatic authorization must use no helper"),
      genuineRelay: () => () => null,
      ai: () => {
        helperCalls++;
        return { code: 0, report: null, events: "", guard: "" };
      },
    });
    assert.equal(helperCalls, useHelper ? 1 : 0);
    assert.equal(Boolean(result.runId), useHelper);
    verify({ writes, amendment, decisions: readDecisions(stateFile).slice(past.length), it, pr });
  } finally {
    if (saved === undefined) delete process.env.FD_TRUSTED_LOGINS;
    else process.env.FD_TRUSTED_LOGINS = saved;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function freshCap({ writes, amendment, decisions, it, pr }) {
  assert.equal(amendment, undefined);
  assert.deepEqual(writes.map(write => [write.method, write.target.split("/issues/")[1]]), [
    ["POST", "609/comments"], ["POST", "612/comments"],
    ["DELETE", "612/labels/needs-owner"], ["DELETE", "609/labels/needs-owner"],
  ]);
  assert.equal(writes[0].body, writes[1].body);
  assert.match(writes[0].body, /^Manager decision \(Mission Control, not Michael\): The last review reduced the blocking findings from 2 to 1\./);
  assert.match(writes[0].body, /existing acceptance criteria and checks\. Count attempts and send-backs only from this comment/);
  assert.deepEqual(it.labels, ["beta.25"]);
  assert.deepEqual(pr.labels, []);
  assert.equal(decisions.filter(d => d.kind === "decided" && d.handled && d.reviewProgress).length, 1);
}

test("fewer blockers authorize another lap before the cut", () =>
  look(review(2, ["blocks", "rechecked"]), freshCap));

test("a drop from two blocks to blocks plus accepted authorizes a fresh cap", () =>
  look(review(2, ["blocks", "accepted"]), freshCap));

test("a published issue reference still allows a drop from two blockers to one to authorize another lap", () =>
  look(comment(ago(2), [
    "Loop review: sent back (route: continue)", "",
    "## Dispositions",
    "| Line | Action | Note |",
    "|---|---|---|",
    "| H1 | issue #108 | INCOMPLETE as on main |",
    "| D1 | blocks | Evidence for the remaining blocker |",
  ].join("\n")), freshCap));

function existingCut({ writes, amendment, decisions }) {
  assert.deepEqual(amendment.deferredTickets, ["02-item.md"]);
  assert.ok(writes.every(write => !/^Manager decision/.test(write.body || "") && !write.target.endsWith("/labels/needs-owner")));
  assert.ok(decisions.every(d => !d.reviewProgress));
}

test("equal blocker counts leave the item to the existing dead-end cut", () => look(review(2, ["blocks", "blocks"]), existingCut));
test("more blockers leave the item to the existing dead-end cut", () => look(review(2, ["blocks", "blocks", "blocks"]), existingCut));
test("an unreadable newest review leaves the item to the existing dead-end cut", () =>
  look(comment(ago(2), "Loop review: sent back (route: continue)\n\nNo disposition table."), existingCut));
test("a product park stays on the existing path even when blockers fell", () =>
  look(review(2, ["blocks"]), existingCut, "Needs an owner decision on whether to change the product's layout."));

function holdRemains(result) {
  assert.equal(result.writes.filter(write => /^Manager decision/.test(write.body || "")).length, 0);
  assert.equal(result.writes.filter(write => write.target.endsWith("/labels/needs-owner")).length, 0);
  assert.ok(result.decisions.every(d => !d.reviewProgress));
  assert.ok(result.it.labels.includes("needs-owner"));
  assert.ok(result.pr.labels.includes("needs-owner"));
}

const mixedReview = comment(ago(1), review(1, ["blocks", "accepted"]).body.replace(
  "Loop review: sent back (route: continue)",
  "Loop review: needs owner (route: continue)\n\nPR #612 reached two review send-backs. Michael must decide whether to change the product layout.",
));

test("a review that parks for both the cap and a product decision keeps both holds", () =>
  look(mixedReview, holdRemains, null));

test("a standalone cap note does not override a product hold in the review", () =>
  look(mixedReview, holdRemains));

const attempts = [2.4, 2.3, 2.2].map((hours, i) =>
  comment(ago(hours), `Loop claim released: run abcde00${i} ended.`));

test("a cap-only attempt park authorizes another lap", () =>
  look(review(2, ["blocks", "accepted"]), freshCap, "PR #612 reached the loop cap after three attempts.", { issueComments: attempts }));

test("a cap note for another pull request keeps both holds", () =>
  look(review(2, ["blocks", "accepted"]), holdRemains, "PR #613 reached two review send-backs."));

test("a falling blocker count without a park reason keeps both holds", () =>
  look(review(2, ["blocks", "accepted"]), holdRemains, null));

test("a park note naming the cap and another reason keeps both holds", () =>
  look(review(2, ["blocks", "accepted"]), holdRemains,
    "PR #612 reached two review send-backs. Michael must decide whether to change the product layout."));

const capSentence = "PR #612 reached two review send-backs.";
const themeHold = "The default theme is still undecided. Keep this parked until the theme is chosen.";

test("a cap sentence followed by an unresolved theme keeps both holds with zero writes", () =>
  look(review(2, ["blocks", "accepted"]), result => {
    holdRemains(result);
    assert.deepEqual(result.writes, []);
  }, `${capSentence} ${themeHold}`, { useHelper: true }));

test("an unresolved theme followed by a cap sentence keeps both holds with zero writes", () =>
  look(review(2, ["blocks", "accepted"]), result => {
    holdRemains(result);
    assert.deepEqual(result.writes, []);
  }, `${themeHold} ${capSentence}`, { useHelper: true }));

// The loop-pick Caps step writes the needs-owner label and a short paragraph.
// The review reproduced the issue label, notice, then PR label order after a cap reset.
const splitPark = {
  issueParkedAt: ago(1.02), noticeAt: ago(1.01), prParkedAt: ago(1),
  reset: comment(ago(4), "Manager decision (Mission Control, not Michael): Count attempts and send-backs only from this comment."),
};

test("a cap-only notice between the issue and PR labels renews the cap after a reset", () =>
  look(review(2, ["blocks", "accepted"]), freshCap, capNotice, splitPark));

test("the review heading preserves owner holds across phrasings", async () => {
  for (const wording of [
    "Keep the needs-owner label in place. The default theme is still undecided.",
    "The needs-owner label must stay in place. The default theme is still undecided.",
  ]) {
    const hold = comment(ago(3.5), "Loop review: needs owner (route: continue)\n\n" + wording);
    await look(review(2, ["blocks", "accepted"]), result => {
      holdRemains(result);
      assert.deepEqual(result.writes, []);
    }, capNotice, { ...splitPark, laterReview: hold, useHelper: true });
  }
});

test("a sent-back review can describe a past hold and still renew", async () => {
  for (const evidence of [
    "The previous attempt left both needs-owner labels in place.",
    "Keep the needs-owner label in place. That was the instruction on the previous attempt.",
  ]) {
    const latest = review(2, ["blocks", "accepted"]);
    latest.body += "\n\n" + evidence;
    await look(latest, freshCap, capNotice, splitPark);
  }
});

test("the dispatcher can leave the cap notice on the PR", () =>
  look(review(2, ["blocks"]), freshCap,
    "PR #612 reached two review send-backs since the latest Mission Control reset.",
    { ...splitPark, noticeOnPr: true }));

test("a trusted two-send-back park renews the cap with different notice wording", () =>
  look(review(2, ["blocks", "accepted"]), freshCap,
    "PR #612 hit the two-send-back limit.",
    splitPark));

test("a cap notice reserving the default theme for the owner keeps both holds", () =>
  look(review(2, ["blocks", "accepted"]), holdRemains,
    capNotice + " Michael has final say on which default theme ships.", splitPark));

test("an unexplained instruction appended to a cap notice keeps both holds", () =>
  look(review(2, ["blocks", "accepted"]), holdRemains,
    capNotice + " Leave the default theme open.", splitPark));

test("an attempt-only park renews the cap with one send-back since the reset", () =>
  look(review(2, ["blocks", "accepted"]), freshCap,
    "PR #612 used all three attempts.",
    { ...splitPark, issueComments: attempts, reset: { ...splitPark.reset, createdAt: ago(2.5) } }));

test("a send-back before the latest reset does not count toward the cap", () =>
  look(review(2, ["blocks"]), holdRemains, capNotice,
    { ...splitPark, reset: { ...splitPark.reset, createdAt: ago(2.5) } }));

test("an untrusted send-back does not count toward the cap", () =>
  look({ ...review(2, ["blocks"]), author: { login: "outside-reviewer", __typename: "User" } }, holdRemains, capNotice));

test("a later trusted needs-owner review keeps both holds after two send-backs", () =>
  look(review(2, ["blocks"]), holdRemains, capNotice, { laterReview: mixedReview }));

test("a product question appended to the cap notice between labels keeps both holds", () =>
  look(review(2, ["blocks"]), holdRemains, capNotice + " Michael must also decide which layout to ship.", splitPark));

test("a notice for a new cap cannot clear an older issue hold", () =>
  look(review(2, ["blocks"]), holdRemains, capNotice, { ...splitPark, issueParkedAt: ago(2.1) }));

test("a cap notice that predates both label events keeps both holds", () =>
  look(review(2, ["blocks"]), holdRemains, capNotice, { ...splitPark, noticeAt: ago(1.05) }));

const publishedNotice = "PR #612 reached two review send-backs since the latest Mission Control reset. "
  + "The latest review found that a trusted cap-only notice still leaves improving work parked when the dispatcher describes the same cap in different words. "
  + "Mission Control can unblock #609 by authorizing another correction lap to recognize trusted cap-only records across wording variations while keeping mixed and ambiguous holds parked.";

test("the published cap paragraph with sentences beyond the cap keeps both holds", () =>
  look(review(2, ["blocks", "accepted"]), holdRemains, publishedNotice, { ...splitPark, useHelper: true }));

test("the published cap paragraph cannot override a product choice", () =>
  look(review(2, ["blocks", "accepted"]), holdRemains,
    publishedNotice + " Michael has final say on which default theme ships.", { ...splitPark, useHelper: true }));

test("a notice with two sentences describing this PR's cap renews", () =>
  look(review(2, ["blocks", "accepted"]), freshCap, capSentence + " " + capNotice, splitPark));

test("a cap sentence with an additional theme hold in the same sentence keeps both holds", () =>
  look(review(2, ["blocks", "accepted"]), holdRemains,
    "PR #612 reached two review send-backs and the default theme is still undecided.", { useHelper: true }));

test("a review explanation that reserves the theme for Michael keeps both holds", () =>
  look(review(2, ["blocks", "accepted"]), result => {
    holdRemains(result);
    assert.deepEqual(result.writes, []);
  }, capNotice + " The latest review found that the default theme is still for Michael to settle.",
  { ...splitPark, useHelper: true }));

test("a cap notice cannot establish three attempts without three trusted runs since reset", () =>
  look(review(2, ["blocks"]), holdRemains, "PR #612 used all three attempts.", {
    ...splitPark, reset: { ...splitPark.reset, createdAt: ago(2.5) },
    issueComments: [...attempts.slice(0, 2), comment(ago(2.1), "Loop claim withdrawn: run abcde000 ended."),
      { ...attempts[2], author: { login: "outside-reviewer", __typename: "User" } },
      { ...attempts[0], createdAt: ago(2.6) }],
  }));

test("a trusted issue-side owner question after reset keeps both holds", () =>
  look(review(2, ["blocks"]), holdRemains, publishedNotice, {
    ...splitPark, issueComments: [comment(ago(2.5), "Owner question: Which default theme should ship?")],
  }));

test("a trusted comment on the other surface after the newest review makes the hold ambiguous", () =>
  look(review(2, ["blocks"]), holdRemains, publishedNotice, {
    ...splitPark, prComments: [comment(ago(1.5), "Keep this parked until the investigation finishes.")],
  }));

test("a newer Manager reset prevents reusing earlier reviews for a fresh cap", () =>
  look(review(2, ["blocks"]), holdRemains, publishedNotice, {
    ...splitPark, prComments: [{ ...splitPark.reset, createdAt: ago(1.6) }],
  }));

await runCases();
