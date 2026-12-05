# Factory workflow policy

This project uses Archon's shared SDLC workflows. The requirements below are
project guidance for those workflows; they do not replace workflow gates or grant
permission to publish, comment, merge, deploy, or change schedules.

## Scope and backlog bootstrap

Read `MISSION.md` in full. Its product scope, exclusions, hard invariants, and
human-owned decisions govern every backlog and delivery decision. Leave work that
contradicts them out of a proposed backlog and report the conflict.

For a product-document bootstrap, make the first ticket the smallest real core path
that can be run and verified end to end. The ticket must name an exact start-command
argv with a port placeholder, health path, build-identity path, persistent-state
path or environment variable, test command, and pull-request CI check. HTTP apps
report `FACTORY_RUNTIME_CANDIDATE` exactly at the build-identity path when it is set,
and otherwise report their Git commit. Reuse the project's declared ordinary gate;
adding tests or CI is allowed, but weakening its judge is not. In an existing
codebase that already provides this foundation, the first ticket is an ordinary
first story.

## Factory-owned workflow inputs

Factory supplies `holdout=.factory/holdout/HOLDOUT.md` to `archon-manager` and `archon-holdouts`
(never to `archon-loop`), and the project's `protected_paths` (from `harness/harness.config.json`)
to `archon-loop` and `archon-merge-queue`, unless the caller supplies them. The holdout scenarios are
read only by the `holdout-verifier` and `holdout-writer` agents; `.factory/hooks/holdout_fence.py`
refuses every other agent.

Hidden scenarios run once per release candidate, never per lap and never twice on one commit.
- `archon-loop` never receives a `holdout` input: the consumer removes it whatever supplies it (a
  caller's `--input`, `schedule.json` inputs, a baked `trigger.json`), so a lap's app check and
  reviewer run no hidden scenario.
- `archon-manager` receives `holdout_run`: a full 40-character commit SHA means "run every hidden
  scenario once on this commit", `none` means "run no hidden scenario this pass". `holdout` itself is
  still passed, for the holdout-writer. The consumer decides `holdout_run`. The release candidate is the
  commit of the newest tag (by creator date, after a quiet `git fetch --tags`) matching
  `schedule.json` `release_tags` (globs, default `["candidate/*", "v[0-9]*"]`), or a commit requested with
  `python factory/consumer.py holdouts request <ref>` for a project that does not tag releases.
- The ledger `.factory/holdout-runs.json` lists every commit already handed to a manager. A commit in
  it is never handed again, so a second pass on the same commit gets `none`; a `holdout_run` a caller
  supplies goes through the same ledger. The first use (and `schedule install`) seeds it with the
  current newest candidate as "seeded at install, not run", so installing starts no burst of runs.
  `python factory/consumer.py holdouts status` shows what the next pass would run and the ledger.
  A manager is launched with `consumer.py run archon-manager` (the host timer's command), which decides
  `holdout_run` itself; a scheduled `archon-manager` trigger is decided at each `schedule fire` (not on
  macOS, where Archon's own scheduler fires it). A scheduled manager starts on a tick only when a
  candidate waits, and never while its last pass still runs; while such a pass has not ended, no
  manager is started by hand either (Archon's run list cannot tell the two apart). A commit goes into the ledger when it is handed
  to a pass (a scheduled one right before its dispatch, which takes it back out if it fails, and is not
  dispatched when a run by hand took the commit in the meantime, before or after the trigger was written); a run by
  hand that fails gives it back, and so does a scheduled pass that fails, is cancelled
  or never shows up in Archon's run list, up to three scheduled passes per commit. After that the
  commit is left to the owner: removing its lines from the ledger lets the next pass try again. A
  verify that already ran on a commit refuses a repeat by itself.

## Runtime and review evidence

Runtime and holdout evidence must exercise the delivered candidate and match its
current source identity. When using the factory runtime host, follow
`factory/RUNTIME_HOST.md`: prepare the resource from the delivering checkout at its
expected revision, require the configured health and build-identity checks, use
fresh state for each attempt, and preserve the typed result as evidence. Ordinary
checks do not substitute for required runtime or holdout evidence.

Independent review evidence may be Archon's canonical current-head report, a
genuine review by an independent human, or an external independent report format
that project guidance accepts. In every case it must identify the PR's current head,
be credible and independent of the implementer, state a ready verdict, and contain
no unresolved blocking findings. Stale, ambiguous, or self-attested evidence holds.

## Holdout agents when the factory runs on Codex

Codex cannot run the workflow's inline agents (`holdout-verifier`, `holdout-writer`), and the
fence hook is a Claude Code hook. A manager that runs on Codex therefore never starts `claude`
for them, and never reads the scenario file itself. It runs

    godspeed-forge holdout verify --commit <the holdout_run SHA> --scenarios <the holdout input> --brief-file <dispatch text>
    godspeed-forge holdout write  --scenarios <the holdout input> --brief-file <dispatch text>

The dispatch text says what the agent's instructions say the dispatcher names (target checkout,
base commit, scope, runtime, evidence folder, known default-branch results; for the writer, why it
is writing). The command starts one separate `codex exec` that carries the agent's instructions
from `$ARTIFACTS_DIR/agents/`, so the scenarios stay in that process, and prints only the report
lines. A line that quotes a scenario title is withheld. `verify` requires `--commit <40-hex sha>` (the
manager's `holdout_run`) and keeps a ledger (`~/.archon/holdout-verified.json`, by the scenario file's
real path and the commit): a second verify of the same scenarios on the same commit is refused with a
one-line message naming when it ran, and exit code 4. `write` is not limited. The verifier is also told
that if the shared setup every scenario needs fails (building or starting the app, the browser, a
fixture or a login), it stops at once and reports every remaining scenario INCOMPLETE with that one
cause instead of trying them one by one. If Codex has reported its usage limit the
command exits with 3: report the scenarios as not run, never as passed, and never fall back to
Claude. `FORGE_HOLDOUT_MODEL` names a model; unset, Codex uses its own default.
