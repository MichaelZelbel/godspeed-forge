# Factory operations

This application runs on a pinned Archon SDLC source. See
[factory/MIGRATION.md](factory/MIGRATION.md) for installing and upgrading it.

Shared workflow gates own every decision. Inspect a run's identity and status
before responding to a declared gate.

Project runtime scenarios: `harness/END-TO-END.md`.
Holdout scenarios: none in this repository. This factory runs on Codex, and Cole Medin's README
says: "The fence is a Claude Code hook. A factory running Codex or Pi has no fence: keep its holdout
outside the repository and pass that path as the `holdout` input instead." Any hidden scenario for
the Forge therefore lives only on the machine that runs its factory and reaches the loop and the
manager as their `holdout` input; `.factory/holdout/HOLDOUT.md` stays the empty template.
The schedule (`.factory/schedule.json`) is that machine's own setting and is not committed.
Ordinary checks: `bash test/run.sh` (also `python harness/ci.py`, which runs the same).

Record this application's tested source SHA, candidate, run IDs, coverage,
fresh-environment evidence and open integration limits here after testing.

## Open integration limits (2026-11-14, set up by hand)

- The local coding-agent and GitHub stand-ins and all three proving scenario specifications exist.
  `bash scenarios/run.sh` currently fails at each named missing product step because the installer,
  release path and question relay have not landed yet.

Holdout agents on Codex: the manager runs `godspeed-forge holdout verify` and `godspeed-forge holdout write`
(see `factory/WORKFLOW_POLICY.md`), never `claude`. The scenarios are read only by the Codex process that
command starts.
Hidden scenarios run once per release candidate: laps never get the `holdout` input, and the manager runs the
scenarios only on the commit its `holdout_run` input names (`none` means run none). `verify` takes that commit
as `--commit` and refuses a second run on the same commit (exit 4).

## When an AI starts (since 0.4.0)

Only for a job, and nothing else in the Forge starts one (`test/no-hidden-ai.test.mjs` fails otherwise):

- a lap for an approved item that is ready to build: the factory's five-minute look (`factory/consumer.py`, its launch
  gate) or the owner's "run one lap" in the chat (`lib/factory-control.mjs`). An unreadable board or trigger, a missing
  gate, an idle factory or a comment starts nothing, and a scheduled workflow without a launch gate never starts on a
  tick (the manager is the one exception, below);
- the hidden tests, at most once for each frozen release candidate, when Cole Medin's manager runs on it
  (`lib/holdout.mjs`, `godspeed-forge holdout verify`). A manager in `schedule.json` starts on a tick only when a frozen
  candidate waits for its hidden tests (`factory/consumer.py`, the same ledger that runs each candidate once), never
  while its last pass still runs, and a pass that failed is tried again at most twice; the owner can also start it by
  hand. The release path itself (`driver/steps/owner-releases.mjs`) runs the project's own checks,
  as the book says, and starts no AI; setup leaves Cole Medin's empty hidden-scenario template in a new project, so
  there is nothing to run until the owner writes scenarios;
- setup and "plan release", when the owner asks for them in the chat (`lib/factory-setup.mjs`; the plan is made by the
  chat itself);
- on the first owner's release path only (the stage step, off for every new owner): one one-word request through
  Godspeed's own model connection after a release is staged, to prove the add-ons still reach their AI
  (`driver/steps/release/staging.mjs`).

The factory driver (`driver/`) is a plain timer job: it runs its steps every five minutes and tells the owner once
when one stopped itself or keeps failing. It has no AI helpers, no acting runs, no keeper, no dead-man and no outside
watcher, nothing restarts another part on a timer (the watching page included), and the factory's questions are answered by fixed rules in code (`driver/steps/owner-questions.mjs`).
