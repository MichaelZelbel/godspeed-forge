#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.."
. scenarios/support/common.sh

factory_asks_question() {
  scenario_forge_start
  cat >/scenario/artifacts/questions-issue.md <<'QUESTIONS'
### 1. Should people see their sample result on the first screen?

For example, when you open the sample today, the result is on the second screen. Choose where it should be shown.

- (a) On the first screen, right away
- (b) On the second screen, as it is now

Recommendation: (a)
Default: keep it on the second screen.

### 2. How should the tests be organised?

Tests can live in one folder or beside the code.

- (a) One folder
- (b) Beside the code

Recommendation: (a)
Default: one folder.
QUESTIONS
  # What the factory's manager does: its own list of questions, and a stranger's look-alike that must stay unanswered.
  node /forge/scenarios/support/owner.mjs factory-issue "Owner decisions needed" /scenario/artifacts/questions-issue.md >/dev/null
  gh issue create --title "Owner decisions needed" --body "$(cat /scenario/artifacts/questions-issue.md)" >/dev/null
  # The factory answers its own questions: one plain step, no AI, and nothing is sent to the owner (the book, chapter 42).
  node /forge/bin/godspeed-forge.mjs driver step owner-questions --settings-dir "$HOME/settings" \
    >/scenario/artifacts/owner-questions-step.json
  assert_contains /scenario/artifacts/owner-questions-step.json '"ok":true'
  scenario_notices
}

assert_factory_answered_itself() {
  gh issue view 1 --json comments > /scenario/artifacts/question.json
  assert_count /scenario/artifacts/question.json "Manager decision (Mission Control, on " 2
  assert_contains /scenario/artifacts/question.json "On the first screen, right away"
  assert_contains /scenario/artifacts/question.json "One folder"
  if gh issue view 2 --json comments | grep -iF "manager decision" >/dev/null; then
    scenario_fail "A stranger's look-alike questions issue was answered"
  fi
}

assert_owner_not_asked() {
  if [ -s /scenario/notices.txt ]; then
    scenario_fail "The owner was sent a message about the factory's questions"
  fi
}

if [ "${1-}" = "--inside" ]; then
  factory_asks_question
  assert_factory_answered_itself
  assert_owner_not_asked
else
  scenario_start forge-questions "$0"
fi
