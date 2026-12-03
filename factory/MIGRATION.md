# Upgrading the factory

Upgrade an installed factory by pulling the factory repository and rerunning
`python <factory>/bin/factory.py init` from the application repository.

- `init` installs the files in `template/` and the Archon source pinned in
  `factory/pack.json`, then validates that source.
- Files you write for your project are never overwritten: `MISSION.md`,
  `harness/END-TO-END.md`, `harness/harness.config.json`,
  `.factory/holdout/HOLDOUT.md`, and the other project files listed in the installer.
- An installed factory file you changed is copied to `.factory/backup/` before
  the new version replaces it. Repeated upgrades keep numbered copies.
- Run `python factory/consumer.py doctor` afterwards. It checks the pinned source
  and that every shared workflow validates.

What the factory owns, and what Archon owns:

- **Archon** owns every workflow and agent: triage, delivery, review,
  validation, runtime and holdout verification, repair, discoveries, merging,
  deployment, and scheduling through native triggers.
- **The factory** owns your project's context files, the installation, and the
  thin consumer that invokes Archon and shows its state.
- **Runtime scenarios** are project inputs, and must exercise fresh environments
  running the actual candidate.

If you scheduled the factory, rerun `python factory/consumer.py schedule install`
after an upgrade, so the trigger binding picks up any new inputs.

## Scheduled manager gate

Every host timer for `archon-manager` must call the preflight instead of running
the workflow directly:

    godspeed-forge manager-gate fire --input runtime=<runtime.json> --input holdout=<holdout.md> --detach

Keep the timer frequent enough to notice changes promptly. The preflight uses the
loop's own deterministic workability check and starts no model process when the
idle state is unchanged. It records that result in `.factory/manager.log` and
caches only compact identities in `.factory/manager-gate.json`: the repository
head, open pull request heads and check conclusions, candidate and live refs,
workable items and claims, active runs, the integration and tool versions, and
hashes of relevant input files. Queries are capped at 100 runs, 100 pull requests,
and 50 candidate refs. The manager receives at most 6,000 characters of current
identity, never old logs or issue history. It runs in the foreground and only a
completed manager advances the cache; systemd stops the whole process group after
45 minutes.

Installing or upgrading the Forge rewrites existing manager services to this
gate and reloads their user service managers. Turning automatic work on does the
same migration, so a timer already installed cannot keep bypassing the gate.

The default policy runs `python harness/ci.py` once each 24 hours without a model,
starts the manager once each seven days for broad judgment, and starts it sooner
when workable work, a candidate, checks, claims, tools, inputs, or active work
change. A failed manager advances no state and the next timer retries it. A project may
override the intervals and ordinary check in its uncommitted
`.factory/manager.json`:

    {
      "nightly_hours": 24,
      "weekly_hours": 168,
      "active_attention_minutes": 180,
      "nightly_command": ["python3", "harness/ci.py"]
    }

`idle_pick_minutes` in `.factory/schedule.json` is off by default. Set it only if
the project deliberately needs an AI lap on an empty board.
