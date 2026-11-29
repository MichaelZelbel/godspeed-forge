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

async function look(latest, verify, parkNote = "PR #612 reached two review send-backs. Authorize another correction lap.") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "forge-review-progress-"));
  const stateFile = path.join(tmp, "decisions.jsonl");
  const past = [10, 8].map(hours => ({ at: ago(hours), kind: "decided", release, item: 609, handled: true }));
  fs.writeFileSync(stateFile, past.map(entry => JSON.stringify(entry)).join("\n") + "\n");
  const url = `https://github.com/${repo}`;
  const pr = { number: 612, url: `${url}/pull/612`, state: "OPEN", labels: ["needs-owner"], parkedAt: ago(1),
    comments: [review(3, ["blocks", "blocks"]), latest] };
  const it = { number: 609, url: `${url}/issues/609`, title: "Release item", state: "OPEN", labels: ["beta.25", "needs-owner"],
    parkedAt: ago(1), comments: [comment(ago(1), parkNote)], prs: [pr] };
  const writes = [];
  let amendment;
  const saved = process.env.FD_TRUSTED_LOGINS;
  process.env.FD_TRUSTED_LOGINS = TEST_ENV.FD_TRUSTED_LOGINS;
  try {
    const result = await run({ REPO: repo, STATE_DIR: tmp }, {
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
      ai: () => assert.fail("this look must finish without starting a helper"),
    });
    assert.equal(result.runId, undefined);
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

await runCases();
