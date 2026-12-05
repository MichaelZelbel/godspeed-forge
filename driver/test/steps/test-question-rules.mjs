// node driver/test/steps/test-question-rules.mjs
// test cases: 7
// The plain rules the factory answers its own questions by (since 2026-11-28 nothing pages the owner): severity.mjs and
// page-words.json say what an answer would spend, publish, send to other people or delete, choices.mjs which option is taken. No model anywhere.
import { testCase } from "../../../test/cases.mjs";
import fs from "node:fs"; import path from "node:path"; import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { parseOptions, parseRecommendation, pickOption, leadingLabel, itemsOf } from "../../steps/questions/choices.mjs";
import { severityOf, categoryOf, CATEGORIES, WORDS } from "../../steps/questions/severity.mjs";
import { parseQuestions } from "../../steps/owner/questions.mjs";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "questions-2026-11-24");
const issue = f => JSON.parse(fs.readFileSync(path.join(FIX, f), "utf8"));
const godspeed = parseQuestions(issue("godspeed-531.json").body);
const second = parseQuestions(issue("cherishly-31.json").body);
const find = (list, start) => { const q = list.find(x => x.heading.startsWith(start)); assert.ok(q, `there is a question "${start}"`); return q; };

testCase("the options and the recommendation are read in both forms the manager writes");
{
  assert.deepEqual(parseOptions("Options: (a) keep the heart; (b) use the same people icon as the card's header, or none. Recommendation: (b). Default after x").map(o => [o.label, o.text]),
    [["a", "keep the heart"], ["b", "use the same people icon as the card's header, or none"]]);
  assert.deepEqual(parseOptions("Options: raise the key's monthly limit, or put a new key in the `X` secret. Recommendation: raise the limit.").map(o => o.text),
    ["raise the key's monthly limit", "put a new key in the `X` secret"]);
  assert.deepEqual(parseOptions("intro\n\n- **A.** Keep it as it is.\n- **B.** Give the whole site a dark theme (a new item).\n\nRecommendation: **A** for now").map(o => [o.label, o.text]),
    [["a", "Keep it as it is"], ["b", "Give the whole site a dark theme (a new item)"]]);
  assert.deepEqual(parseOptions("Should it?\n\n1. Yes, always.\n2. Only when asked.\n\nRecommended: 2").map(o => o.label), ["1", "2"], "the release driver's own numbered choices");
  assert.equal(parseRecommendation("Options: (a) x; (b) y. Recommendation: (b). Default after 2026-11-24 10:15 UTC: wait.").text, "(b).");
  assert.equal(parseRecommendation("Recommendation: **A** for now, **B** later. This is about how the site looks, so there is no default.").label, "a");
  assert.equal(parseRecommendation("What Mission Control would do: keep the page as it is.").text, "keep the page as it is.");
  assert.equal(pickOption({ heading: "h", body: "- **A.** Now: push it, then Publish in the editor. **Recommended:** visitors get the fixes.\n- **B.** Wait and publish once, later." }).option.label, "a", "an option can carry the recommendation itself");
  assert.equal(leadingLabel("a new key"), null, "an article is never a label");
  assert.equal(leadingLabel("(c): it keeps the rule"), "c");
  assert.deepEqual(itemsOf("One land-only lap (#958 / PR #990, #950 / PR #953)"), [958, 990, 950, 953]);
}

testCase("today's Godspeed issue: 26 questions, and none pages the owner (2026-11-28); the one that would spend money takes a safe choice or is held");
{
  assert.equal(godspeed.length, 26);
  assert.equal(godspeed.filter(q => severityOf(q).page).length, 0);
  const key = severityOf(find(godspeed, "Raise or replace the scenarios' OpenRouter key"));
  assert.ok(key.pick && ["safe choice", "held"].includes(key.pick.how), "the money question is never taken as asked");
  for (const q of godspeed) assert.ok(severityOf(q).pick, `"${q.heading}" has an option to take`);
  // the examples of the standing instruction: minor look and feel, scope and behaviour are decided at once
  const heart = severityOf(find(godspeed, "The empty Recent People card"));
  assert.equal(heart.page, false); assert.equal(heart.pick.how, "recommended"); assert.equal(heart.pick.option.label, "b");
  const time = severityOf(find(godspeed, "Should a moment carry a time of day?"));
  assert.equal(time.page, false); assert.match(time.pick.text, /add an optional time/);
  assert.equal(severityOf(find(godspeed, "Should a newly watched domain")).page, false, "a notice the product shows its own user is product behaviour, not sending to other people");
  assert.equal(severityOf(find(godspeed, "Public verification routes")).page, false, "the word public alone publishes nothing");
  assert.equal(severityOf(find(godspeed, "Should other records carry")).pick.option.label, "a", "(a) for now");
}

testCase("today's second project: 4 numbered questions, none pages (privacy wording, scope, a closed account's own delete button)");
{
  assert.deepEqual(second.map(q => q.number), [7, 8, 9, 10]);
  for (const q of second) assert.equal(severityOf(q).page, false, `"${q.heading}" is decided by Mission Control`);
  assert.equal(severityOf(find(second, "A closed account")).pick.option.label, "a");
  assert.equal(severityOf(find(second, "May an assistant")).pick.option.label, "a", "the recommendation");
  assert.match(severityOf(find(second, "#60")).pick.text, /privacy §6 and §8 reworded/, "privacy wording is the factory's to decide; its going live is behind the owner's release go");
}

testCase("as the book says, the recommendation is taken unless it spends, publishes, sends or deletes (a change of the project's mission too), and with no recommendation the most reversible option is");
{
  const mission = severityOf({ heading: "Assistants", body: "- **A.** Keep it person-only.\n- **B.** Let an assistant do it (a schema change and a mission amendment).\n\nRecommendation: **B**." });
  assert.equal(mission.pick.how, "recommended"); assert.equal(mission.pick.option.label, "b");
  const none = pickOption({ heading: "Old notes", body: "Options: (a) delete the old notes; (b) keep them for now; (c) move them elsewhere." });
  assert.equal(none.how, "most reversible"); assert.equal(none.option.label, "b");
  assert.equal(pickOption({ heading: "Status", body: "For your information, no decision needed." }), null, "nothing to pick from: the item is held");
}

testCase("nothing pages (2026-11-28): a recommendation that spends, publishes or deletes is never taken, the first harmless option is, or the item is held; the word list is one file");
{
  assert.deepEqual(CATEGORIES, ["money", "publish", "delete"]);
  for (const c of CATEGORIES) assert.ok(WORDS[c].why && WORDS[c].patterns.length, `${c} says why and has words`);
  const sev = body => severityOf({ heading: "A question", body });
  for (const body of ["Options: (a) upgrade to the paid plan; (b) wait. Recommendation: (a).", "Options: (a) publish the release now; (b) wait. Recommendation: (a).", "Options: (a) email all users about it; (b) say nothing. Recommendation: (a).", "Options: (a) permanently delete inactive accounts; (b) keep them. Recommendation: (a)."]) {
    const r = sev(body); assert.equal(r.page, false); assert.equal(r.pick.how, "safe choice"); assert.equal(r.pick.label, "b");
  }
  assert.equal(sev("Options: (a) wait; (b) publish now. Recommendation: (a).").pick.how, "recommended", "the action taken is what counts, not an option left aside");
  assert.equal(sev("Options: (a) make the button blue; (b) keep it grey. Recommendation: (a).").pick.how, "recommended");
  const held = sev("Options: (a) upgrade to the paid plan; (b) publish it now. Recommendation: (a).");
  assert.equal(held.page, false); assert.equal(held.pick.how, "held"); assert.equal(held.pick.option, null); assert.match(held.pick.text, /^Held:/);
  const ask = severityOf({ heading: "querino.ai is still on an old build: publish what `main` holds (only you can)", body: "It needs your go." });
  assert.equal(ask.page, false); assert.equal(ask.pick.how, "held", "with nothing to pick from, a question that asks to publish is held");
  assert.equal(categoryOf("raise the limit").category, "money");
}

testCase("as the book says: an answer that sends something to other people or deletes something is never taken, while what the product lets its own users do is product behaviour");
{
  assert.match(WORDS.delete.why, /delete something/);
  for (const s of ["delete the old URL", "remove the old web address", "wipe the database", "drop the users table", "purge stale backups", "delete it", "delete backups", "delete URL", "destroy database", "wipe logs", "clear the logs", "Remove old files", "Clear the cache", "throw away the old images"])
    assert.equal((categoryOf(s) || {}).category, "delete", `"${s}" deletes something`);
  for (const s of ["email the maintainer", "contact support", "report it upstream", "open an issue upstream", "send a pull request to the upstream project", "ask the maintainers", "write to the vendor"])
    assert.equal((categoryOf(s) || {}).category, "publish", `"${s}" sends something to other people`);
  for (const s of ["users can delete their notes", "let people invite a friend", "add a delete button", "soft-delete the note", "do not delete the old URL", "the person then cannot delete their own data", "notify the user in the app", "email the owner", "send an email to the owner", "remove the history tab", "remove the extra padding", "a closed person can still read their messages and delete their account", "should people be able to delete their account", "the delete button", "(Delete, Back, Save)", "delete is slow"])
    assert.equal(categoryOf(s), null, `"${s}" is not the factory deleting or sending`);
  const sev = body => severityOf({ heading: "Old recipes", body });
  const url = sev("Options: (a) delete the old URL; (b) keep the old URL and send it on to the new page. Recommendation: (a).");
  assert.equal(url.pick.how, "safe choice"); assert.equal(url.pick.label, "b");
  const mail = sev("Options: (a) email the maintainer about the bug; (b) work around it here. Recommendation: (a).");
  assert.equal(mail.pick.how, "safe choice"); assert.equal(mail.pick.label, "b");
  for (const s of ["Pay Alice now", "Email Alice the report", "Do not delay and email the maintainer"]) assert.ok(categoryOf(s), `"${s}" spends or sends`);
  assert.equal(categoryOf("do not email the maintainer"), null, "a negation right before it turns it around");
  for (const s of ["do not hesitate to email the maintainer", "don't forget to delete the old backups"]) assert.ok(categoryOf(s), `"${s}" is no negation`);
  const longer = severityOf({ heading: "Who should we email?", body: "- **A.** Alice from the upstream team\n- **B.** Nobody for now\n\nRecommendation: **A**." });
  assert.equal(longer.pick.how, "safe choice", "any answer to a who question is read with it"); assert.equal(longer.pick.label, "b");
  const yesNo = severityOf({ heading: "Should we email the maintainer?", body: "- **A.** Yes\n- **B.** No\n\nRecommendation: **A**." });
  assert.equal(yesNo.pick.label, "b", "a yes takes on the heading's action, a no declines it");
  const who = severityOf({ heading: "Who should we email?", body: "- **A.** Alice\n- **B.** the owner\n\nRecommendation: **A**." });
  assert.equal(who.pick.how, "safe choice", "a short option answers the heading: emailing Alice is sending to another person"); assert.equal(who.pick.label, "b");
  const both = sev("Options: (a) delete the old pages; (b) email the maintainer. Recommendation: (a).");
  assert.equal(both.pick.how, "held", "every answer deletes or sends: the item waits");
  // sending to anyone by name, and an answer that only names what its question would delete
  for (const s of ["Buy hosting", "Purchase hosting", "Rent a bigger server", "Register a new domain", "Hire a designer"]) assert.equal((categoryOf(s) || {}).category, "money", `"${s}" spends money`);
  for (const s of ["show the purchase history", "the buy button", "sort by purchase date"]) assert.equal(categoryOf(s), null, `"${s}" spends nothing`);
  for (const s of ["Send the report to Alice", "Forward the logs to Bob at the vendor", "Email the summary to alice@example.com", "Send the report to anyone", "Email everyone the link", "send Alice the report", "forward Bob the logs", "Send the vendor the logs", "hand the maintainers a patch", "Share the report with Alice", "Give Alice a copy", "share the data with a partner", "CC Alice on the reply"]) assert.equal((categoryOf(s) || {}).category, "publish", `"${s}" sends something to another person`);
  for (const s of ["Send the reset link to the user", "send the request to the server", "send the build to staging", "send it to the owner", "send the person to the login page", "send requests the same way", "Send the owner the report", "send notifications the moment it fails", "share the helper with the other step", "share the note with the user", "give it a try", "give the user a hint", "the cc field"]) assert.equal(categoryOf(s), null, `"${s}" sends nothing to another person`);
  const backups = severityOf({ heading: "Should we delete the old backups?", body: "- **A.** All backups older than thirty days\n- **B.** Archive them instead\n\nRecommendation: **A**." });
  assert.equal(backups.pick.how, "safe choice", "an answer naming only what to delete carries its question's delete"); assert.equal(backups.pick.label, "b");
  const allOfThem = severityOf({ heading: "Should we email the maintainers?", body: "- **A.** Yes, all of them today\n- **B.** Work around the bug in our own code\n\nRecommendation: **A**." });
  assert.equal(allOfThem.pick.how, "safe choice"); assert.equal(allOfThem.pick.label, "b");
  for (const s of ["Deploy to prod", "ship it to production", "release the fix to prod"]) assert.equal((categoryOf(s) || {}).category, "publish", `"${s}" puts something live`);
  for (const s of ["deploy to staging", "the deploy uses the production build", "do not deploy to production yet"]) assert.equal(categoryOf(s), null, `"${s}" puts nothing live`);
  const where = severityOf({ heading: "Where should we deploy?", body: "- **A.** Production\n- **B.** Staging\n\nRecommendation: **A**." });
  assert.equal(where.pick.how, "safe choice"); assert.equal(where.pick.label, "b");
  for (const s of ["Hire Alice", "hire her for the redesign", "Who should we hire?"]) assert.equal((categoryOf(s) || {}).category, "money", `"${s}" spends money`);
  for (const s of ["show the hire date", "the hire form asks for a name"]) assert.equal(categoryOf(s), null, `"${s}" spends nothing`);
  const hire = severityOf({ heading: "Who should we hire?", body: "- **A.** Alice\n- **B.** Nobody\n\nRecommendation: **A**." });
  assert.equal(hire.pick.how, "safe choice", "naming the person to hire spends money"); assert.equal(hire.pick.label, "b");
  for (const s of ["Order the catering", "We order new laptops for the team", "order pizza"]) assert.equal((categoryOf(s) || {}).category, "money", `"${s}" spends money`);
  for (const s of ["Bring food from home", "Order the list by date", "Order them by priority", "keep the current order", "in order to save time", "order of the steps stays", "sort order is newest first"]) assert.equal(categoryOf(s), null, `"${s}" spends nothing`);
  const food = severityOf({ heading: "How do we feed the testers?", body: "- **A.** Order the catering\n- **B.** Bring food from home\n\nRecommendation: **A**." });
  assert.equal(food.pick.how, "safe choice"); assert.equal(food.pick.label, "b");
  for (const s of ["Write Alice a note", "write her a short note", "email her", "call him today", "Write a note to Alice", "write a message to the vendor"]) assert.equal((categoryOf(s) || {}).category, "publish", `"${s}" sends something to another person`);
  for (const s of ["write a note in the changelog", "write the tests", "write a note to its issue", "Write down the steps", "write users a message in the app", "write it to the log"]) assert.equal(categoryOf(s), null, `"${s}" sends nothing to another person`);
  const contact = severityOf({ heading: "How should we contact her?", body: "- **A.** Write Alice a note\n- **B.** Keep it internal\n\nRecommendation: **A**." });
  assert.equal(contact.pick.how, "safe choice"); assert.equal(contact.pick.label, "b");
  // the common verbs of spending, sending and deleting, with a name, a pronoun and a plain noun
  for (const s of ["Book a flight", "book the venue", "Sponsor the conference", "sponsor Alice", "Upgrade the plan", "Upgrade to Pro", "rent a car", "renew the domain", "Renew the license"]) assert.equal((categoryOf(s) || {}).category, "money", `"${s}" spends money`);
  for (const s of ["Reply to Alice", "reply to her", "Reply to the reporter", "Mention Alice in the release notes", "Tag Alice", "Ping Alice", "Then call Alice", "Invite Alice", "Text Alice", "Post it on the forum", "Post on the blog", "tweet it", "Comment on the upstream issue", "Share it with her", "give it to her"]) assert.equal((categoryOf(s) || {}).category, "publish", `"${s}" sends something to another person`);
  for (const s of ["Prune old branches", "Truncate the logs table", "Reset the database", "Clean up old data"]) assert.equal((categoryOf(s) || {}).category, "delete", `"${s}" deletes something`);
  for (const s of ["Book Alice a flight", "Reserve a venue", "Lease an office", "Subscribe", "Order it", "Order them"]) assert.equal((categoryOf(s) || {}).category, "money", `"${s}" spends money`);
  for (const s of ["Call the vendor", "Respond to the maintainer", "Write Alice", "Email them", "Give her a copy", "Send them the report", "Warn Alice", "Alert her"]) assert.equal((categoryOf(s) || {}).category, "publish", `"${s}" sends something to another person`);
  for (const s of ["Remove it", "Remove the webhook", "Clear it", "Clear the queue", "Discard it", "Drop the index", "Drop the backups", "Get rid of it", "Throw it away"]) assert.equal((categoryOf(s) || {}).category, "delete", `"${s}" deletes something`);
  for (const s of ["Go pro", "Take the premium tier", "Sign up for Pro", "Add a seat", "Add more seats", "Contract a designer", "Commission a logo", "Outsource it", "Invest in ads", "Run ads", "Advertise it", "Fund it", "Spend it", "Expense it", "Charge the card", "Charge the customer", "Bill the client", "Invoice them", "Wire the payment", "Venmo her"]) assert.equal((categoryOf(s) || {}).category, "money", `"${s}" spends money`);
  for (const s of ["Slack Alice", "Let Alice know", "Let them know", "Escalate to the vendor", "Escalate to support", "Loop in Alice", "Loop Alice in", "Add Alice to the thread", "Forward it", "Announce it", "Share it publicly", "Open-source it", "Push it to production", "Release it", "Upload it to the store"]) assert.equal((categoryOf(s) || {}).category, "publish", `"${s}" publishes or sends`);
  assert.equal((categoryOf("Pay users") || {}).category, "money", "paying the product's users is spending too");
  for (const s of ["Send users the report", "send users the link"]) assert.equal((categoryOf(s) || {}).category, "publish", `"${s}": the factory sending something to the product's users is sending to other people`);
  for (const s of ["Trash the file", "Nuke the database", "Throw the file away"]) assert.equal((categoryOf(s) || {}).category, "delete", `"${s}" deletes something`);
  for (const s of ["Kill the database", "Archive and remove", "Remove all", "Close the account", "Deactivate the account", "Revoke the key", "Cancel the subscription", "Unpublish it", "Take it down", "Take down the site"]) assert.equal((categoryOf(s) || {}).category, "delete", `"${s}" deletes something`);
  for (const s of ["pick the team", "add a seat picker", "add seat-based pricing to the plan page", "advertise the service via mDNS", "the screen reader announces it", "charge the battery", "release the lock", "let the user know", "let us know", "loop over the items", "forward it to the handler", "remove all filters", "soft delete", "close the dialog", "cancel the request", "kill the server process", "push to the branch", "the slack channel", "open source licenses", "spend time on tests", "keep it, do not delete"]) assert.equal(categoryOf(s), null, `"${s}" spends, sends and deletes nothing`);
  for (const s of ["Compare Alice with him", "Order them by date", "subscribe to the event stream", "lease the lock", "write tests", "Write the migration", "Write down the steps", "remove it from the guide", "clear the form", "Drop it", "remove the button", "clear the input field", "write to the log", "warn about deprecated flags", "alert on errors", "remove the unused import"]) assert.equal(categoryOf(s), null, `"${s}" spends, sends and deletes nothing`);
  for (const s of ["call validate() first", "Call it Items", "tag the release", "tag v1.2.0", "ping the server", "text field validation", "the text stays the same", "upgrade the dependency", "upgrade node to 22", "truncate long titles", "reset the form", "clean up the code", "reply to the question in the issue", "post a comment in this PR", "post the result to the board", "the invite link expires", "renew the certificate", "prune the dead code", "it is called twice", "take the new text into the note", "Free-text evidence"]) assert.equal(categoryOf(s), null, `"${s}" spends, sends and deletes nothing`);
  for (const s of ["Wire Alice the money", "Wire her 200", "Wire the funds", "Give Alice money", "Fund Alice", "Fund the bounty", "Contract Alice", "Commission her", "Procure laptops", "Acquire a paid license", "Obtain a commercial license", "Use the paid API", "Book it", "Reserve it", "Renew it", "Charge Alice", "Charge it", "Bill Alice", "Invoice Alice", "Approve the quote", "Spend the budget", "Allocate budget for ads"]) assert.equal((categoryOf(s) || {}).category, "money", `"${s}" spends money`);
  for (const s of ["Message the customer", "Notify the user", "Contact the client", "Reply to the customer", "Follow up with the customer", "Call the customer", "Tell the customer", "Send the invoice to the customer", "Send it to them", "Share it with them", "Give it to them", "Give it to Alice", "Report it to Alice", "Explain it to Alice", "Talk to Alice", "Answer Alice", "Answer Alice on Slack", "Brief Alice", "Brief the team", "Update Alice", "Update Alice on the plan", "Update the team on the delay", "Comment upstream", "Post it upstream", "Ask upstream", "Coordinate with upstream", "Tag the maintainer", "Ask the community", "Ask on the forum", "Retweet it", "Upload it to YouTube", "Post it in the Discord", "Open it to everyone", "Go public", "Make the repository visible to everyone", "Flip the repo to public"]) assert.equal((categoryOf(s) || {}).category, "publish", `"${s}" sends something to other people or publishes it`);
  for (const s of ["Remove her", "Remove her access", "Remove Alice's access", "Remove access for Alice", "Remove the client", "Remove the members", "Remove Alice from the team", "Remove Alice as a collaborator", "Kick Alice out", "Drop her", "Empty the database", "Empty the table", "Empty the trash", "Flush the database", "Overwrite the backup", "Scrap the old site", "Retire the old server", "Unlist the app"]) assert.equal((categoryOf(s) || {}).category, "delete", `"${s}" deletes something or takes someone's access away`);
  for (const s of ["Wire the button to the handler", "Wire up payments", "Wire the payment form", "Wire them into the driver", "Funding source field", "Show the fund balance", "Contract tests cover it", "Commission the new server", "Acquire a lock", "Obtain a token", "Reserve it in memory", "Renew the token", "Bill of materials", "Invoice template", "in charge of the release", "Show the billing address field", "Send payment reminders", "Spend time on tests", "Allocate memory", "Approve the PR", "Accept the defaults"]) assert.equal(categoryOf(s), null, `"${s}" spends nothing`);
  for (const s of ["Show a message the user can dismiss", "Notify the user with a toast", "Validate text the user enters", "Respond to the client with a 404", "Send the error to the client", "Answer the question", "Answer it in the issue", "Answer yes", "Answer owner questions", "Brief summary in the README", "Write a brief note", "Update the docs", "Update dependencies", "Update Node", "Update Postgres.", "Update docs on the release", "Update the user in the database", "Update the team page", "Update existing members", "Comment out the line", "Raise the timeout for upstream calls", "Open the upstream repository", "Report errors to the caller", "Report progress to the dashboard", "Hand it off to the next stage", "Give priority to newer ones", "Give access to the builder", "Talk to the API", "Talk to Archon directly", "Coordinate with the verifier", "Get back to work", "Write back to the cache", "Explain it to the model", "Share state with them", "Ask the manager", "Tell the builder", "Set the flag to public", "Turn it to public mode", "Make it available to the builder", "Open it in the editor"]) assert.equal(categoryOf(s), null, `"${s}" sends nothing to other people`);
  for (const s of ["Remove the client wrapper", "Remove the old client", "Remove the client-side check", "Remove the reviewer step", "Remove the editor", "Remove the owner check", "Remove the access check", "Remove unnecessary permissions from the workflow", "Remove the workflow's permissions", "Remove lodash from the project", "Remove logging from the team module", "Show an empty table", "Start with an empty database", "Return empty lists", "Kick off the build", "Flush the buffer", "Force-push the branch", "Upload as unlisted", "Delisted packages"]) assert.equal(categoryOf(s), null, `"${s}" deletes nothing that matters`);
  // a word that closes an option still closes it with the recommendation after it
  const brief = severityOf({ heading: "Who should hear about the outage?", body: "- **A.** Brief Alice\n- **B.** Keep it internal\n\nRecommendation: **A**, because she owns the account." });
  assert.equal(brief.pick.label, "b", "briefing Alice sends something to another person, also with the recommendation after it");
  const archive = severityOf({ heading: "The old exports", body: "- **A.** Archive and remove\n- **B.** Keep them\n\nRecommendation: **A**, as they are old." });
  assert.equal(archive.pick.label, "b", "an option that ends with remove deletes, also with the recommendation after it");
  for (const s of ["Pick up the tab", "Foot the bill", "Cover the cost", "Put it on the company card", "Expense the trip", "License the font", "Spin up a GPU instance", "Scale up the database", "Bring on a freelancer", "Sign the lease", "Pledge to the campaign", "Chip in", "Compensate the user", "Release the funds", "Approve the payment", "Confirm the order", "Check out the cart", "Place an order", "Place an ad"]) assert.equal((categoryOf(s) || {}).category, "money", `"${s}" spends money`);
  for (const s of ["Ship it", "Launch it", "Launch the product", "Ship the app", "Make it live", "Enable it for everyone", "Roll it out to everyone", "Cut a release", "Merge and release.", "Post in #general", "Shoot Alice an email", "Drop Alice a line", "Fire off an email", "Reply all", "Respond publicly", "Post a Show HN", "List it on Product Hunt", "Share it with the customer", "Post the video"]) assert.equal((categoryOf(s) || {}).category, "publish", `"${s}" publishes or sends something to other people`);
  for (const s of ["Format the disk", "Reimage the server", "Disable her account", "Unshare it"]) assert.equal((categoryOf(s) || {}).category, "delete", `"${s}" deletes something or takes access away`);
  for (const s of ["Cover the cost calculation with tests", "Put it on the account page", "License the library under MIT", "Add GPU support", "Compensate for latency", "Release the lock", "Confirm the order page works", "Check out the branch", "Place the order button", "Make the live preview", "Cut a release candidate locally", "Wait until release.", "Hold the release", "Release notes", "Launch the app locally", "Launch it in the emulator", "Ship it to staging", "Drop a line from the file", "Drop a note in the README", "Post the result to the board", "Post the video draft", "Format the date", "Rebuild the server bundle", "Reinstall dependencies", "Disable the account creation page", "Share the screen with the user", "Sign the commit", "Scale up the worker pool"]) assert.equal(categoryOf(s), null, `"${s}" spends, sends and deletes nothing`);
  // a past form is read as the adjective it is in a harmless option, not as the act
  for (const s of ["Keep it unpublished until the next release.", "Show cancelled subscriptions", "List the revoked keys", "Store signed contracts", "Show approved quotes", "Show billed hours", "List funded projects", "Use licensed fonts only", "Show disabled accounts", "Restore trashed files", "Show removed members", "Show files shared with Alice", "A closed account may sign in again", "Restore overwritten data", "List retired servers", "Show confirmed orders", "Show the pledged amount", "Rate interviewed candidates", "Show allocated budget"]) assert.equal(categoryOf(s), null, `"${s}" names a state, it does nothing`);
  const unpublished = severityOf({ heading: "The draft post", body: "- **A.** Publish it now\n- **B.** Keep it unpublished until the next release\n\nRecommendation: **A**." });
  assert.equal(unpublished.pick.label, "b", "keeping something unpublished is the harmless choice, not a deletion");
  for (const s of ["Make a purchase", "Retain Alice", "Engage Alice", "Retain her"]) assert.equal((categoryOf(s) || {}).category, "money", `"${s}" spends money`);
  for (const s of ["Open a pull request", "Create a GitHub issue", "Post a comment on the issue", "Reply to the message"]) assert.equal((categoryOf(s) || {}).category, "publish", `"${s}": a pull request, an issue or a reply that does not say it stays in the project's own repository may reach other people`);
  for (const s of ["Remove Alice", "Remove Alice from the repo", "Ban Alice", "Kick Bob out", "Drop the old records", "Deactivate Alice's account", "Revoke Alice's key", "Cancel Alice's subscription", "Remove Alice's files"]) assert.equal((categoryOf(s) || {}).category, "delete", `"${s}" deletes something or takes someone's access away`);
  for (const s of ["Retain the data", "Retain logs for 30 days", "Engage the lock", "Retain Monday's data", "Open a pull request in the project's repository", "Open the pull request template", "Comment in the code", "Add a comment to the function", "Reply to the owner's message", "Respond to the review", "Remove duplicates", "Remove React from the project", "Remove Sentry", "Drop Python 2 support", "Make the transaction atomic", "Make payments idempotent", "Make a payment form", "Drop the files here"]) assert.equal(categoryOf(s), null, `"${s}" spends, sends and deletes nothing`);
  assert.equal(categoryOf("remove alice"), null, "a name is told from a word by its capital letter, so the lower-case words of code do not count as one");
  const removeWho = severityOf({ heading: "Who should we remove from the team?", body: "- **A.** Alice\n- **B.** Nobody for now\n\nRecommendation: **A**." });
  assert.equal(removeWho.pick.label, "b", "a name that answers who should be removed removes that person");
  for (const s of ["Extend the contract", "Get a VPS", "Get a domain", "Prepay", "Switch to annual billing", "Keep paying", "Accept the fee"]) assert.equal((categoryOf(s) || {}).category, "money", `"${s}" spends money`);
  for (const s of ["Flip the repo visibility", "Give a talk", "Present at the conference", "Livestream it", "Send it out", "Mass email", "Blast the announcement", "Broadcast the update", "Post it on the site"]) assert.equal((categoryOf(s) || {}).category, "publish", `"${s}" publishes or sends something to other people`);
  for (const s of ["Tear it down", "Tear down the stack", "Decommission it", "Restore the backup over production"]) assert.equal((categoryOf(s) || {}).category, "delete", `"${s}" deletes something`);
  for (const s of ["Extend the plan", "Get the server status", "Get a server-side render", "Get a license key", "Get the server", "Toggle visibility", "Give a demo to the owner", "Present it on the page", "Livestream player", "Send the request out", "Broadcast the message to all clients", "Tear down the test fixture", "Restore the backup to staging"]) assert.equal(categoryOf(s), null, `"${s}" spends, sends and deletes nothing`);
  for (const s of ["Employ Alice", "Employ a contractor", "Recruit Alice", "Grant Alice a stipend", "Offer Alice a salary", "Give Alice a raise", "Sign Alice to a contract", "Authorize the payment"]) assert.equal((categoryOf(s) || {}).category, "money", `"${s}" spends money`);
  for (const s of ["Distribute it to Alice", "Distribute it to the customers", "Copy Alice on it", "Copy in Alice", "Circulate the report", "Relay it to Alice", "Pass it to Alice", "Pass it on to Alice", "Pass it to the vendor"]) assert.equal((categoryOf(s) || {}).category, "publish", `"${s}" sends something to other people`);
  for (const s of ["Zero out the database", "Dispose of the records", "Expunge the records", "Scrub the data", "Blow away the database", "Obliterate it"]) assert.equal((categoryOf(s) || {}).category, "delete", `"${s}" deletes something`);
  for (const s of ["Employ a cache", "Employ caching", "Sign React to", "Give grants to the role", "Give weight to the newest", "Distribute the load", "Distribute it across the nodes", "Distribute the file to the workers", "Copy files in the folder", "Copy it in place", "Copy in the config", "Pass props to the child", "Pass it to the function", "Pass the token to the client", "Pass the config to the worker", "Pass the value to the next step", "Pass the result to the caller", "Zero out the counters", "Dispose of the connection", "Dispose of it properly", "Scrub the timeline", "Approve the payment form", "Offer users a choice"]) assert.equal(categoryOf(s), null, `"${s}" spends, sends and deletes nothing`);
  for (const a of ["Go with it", "Enable it", "Use that one for every project"]) {
    const paid = severityOf({ heading: "Should we upgrade to the paid plan?", body: `- **A.** ${a}\n- **B.** Stay on the free plan\n\nRecommendation: **A**.` });
    assert.equal(paid.pick.label, "b", `"${a}" points back at the paid plan`);
  }
}

testCase("the rule is plain code: severity.mjs and choices.mjs start no program and ask no model");
{
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "steps", "questions");
  for (const f of ["severity.mjs", "choices.mjs"]) {
    const t = fs.readFileSync(path.join(dir, f), "utf8");
    assert.ok(!/child_process|spawn|fetch\(|model/.test(t.replace(/\/\/.*$/gm, "")), `${f} is plain code`);
  }
}
