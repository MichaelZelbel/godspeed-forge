"""Drives factory/consumer.py against a throwaway git repository with a stand-in Archon CLI and prints
what Archon would have been started with, as JSON. Used by test/factory-holdout.test.mjs."""
import contextlib
import io
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "factory"))
import consumer  # noqa: E402

work = Path(tempfile.mkdtemp(prefix="forge-holdout-run-"))
origin, root = work / "origin.git", work / "app"


def git(*args, cwd=root):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


subprocess.run(["git", "init", "-q", "--bare", str(origin)], check=True)
subprocess.run(["git", "clone", "-q", str(origin), str(root)], check=True, capture_output=True)
git("config", "user.email", "t@example.com")
git("config", "user.name", "t")


def commit(text):
    (root / "f.txt").write_text(text)
    git("add", "f.txt")
    git("commit", "-q", "-m", text)
    return git("rev-parse", "HEAD")


(root / ".factory").mkdir()
(root / ".factory/schedule.json").write_text(json.dumps({
    "workflow": "archon-loop", "inputs": {"holdout": "/holdouts/app/HOLDOUT.md", "merge": "auto"}}))
first = commit("one")
git("tag", "-a", "v1.0.0", "-m", "one")
git("push", "-q", "origin", "HEAD", "--tags")

calls = []
failing = []  # the next archon launch fails when this holds True
real_execute = consumer.execute


def fake_execute(argv, cwd, **kwargs):
    if argv[0] == "archon":
        calls.append(argv[argv.index("--workflow-source") + 2:] if "--workflow-source" in argv else argv)
        return subprocess.CompletedProcess(argv, 1 if failing and failing.pop() else 0, "", "")
    return real_execute(argv, cwd, **kwargs)


consumer.execute = fake_execute
consumer.read_settings = lambda root: {"revision": "r"}
consumer.verify_source = lambda settings: work
consumer.discover = lambda settings, source: {"archon-loop": None, "archon-manager": None}
consumer.validate = lambda settings, source, name: None
consumer.cli = lambda settings, source: ["archon"]
consumer.whoami = lambda settings, source, root: "owner"
consumer.repository_slug = lambda root: "owner/app"
consumer.base_branch = lambda root, data: "main"


def run(*args):
    calls.clear()
    with contextlib.redirect_stdout(io.StringIO()):
        consumer.invoke(root, "run", list(args))
    return list(calls[0])


def holdout_run(*extra):
    argv = run("archon-manager", "--input", "holdout=/holdouts/app/HOLDOUT.md", *extra)
    values = [argv[i + 1].partition("=")[2] for i, a in enumerate(argv) if a == "--input" and argv[i + 1].startswith("holdout_run=")]
    assert len(values) == 1, argv
    return values[0]


out = {"first": first}
# Laps: every way to supply a holdout, none reaches the workflow.
out["laps"] = [
    run("archon-loop"),
    run("archon-loop", "--input", "holdout=/y/H.md", "--detach"),
    run("archon-loop", "--input=holdout=/z/H.md", "--input", "merge=approve"),
    run("archon-loop", "--input", "light=true", "--input", "holdout=/y/H.md", "--", "talk about --input holdout=/m"),
]
config = consumer.trigger_config(root, {"revision": "r"}, work, 300)
out["trigger_inputs"] = config["binding"]["launch"]["inputs"]
stale = root / ".factory/trigger.json"
stale.write_text(json.dumps({"binding": {"launch": {"workflowName": "archon-loop",
                 "inputs": {"holdout": "/old/H.md", "merge": "auto"}}}}))
consumer.clean_trigger(root, stale)
out["cleaned_trigger_inputs"] = json.loads(stale.read_text())["binding"]["launch"]["inputs"]

# Manager: the install seeds the ledger with v1.0.0, so nothing runs on it.
out["seeded_none"] = holdout_run()
out["seeded_ledger"] = json.loads((root / ".factory/holdout-runs.json").read_text())["runs"]
second = commit("two")
git("tag", "-a", "v1.1.0", "-m", "two")
git("push", "-q", "origin", "HEAD", "--tags")
out["second"] = second
out["manager_launches"] = [holdout_run(), holdout_run(), holdout_run("--input", f"holdout_run={second}"),
                           holdout_run("--input", f"holdout_run={first}")]
third = commit("three")  # a commit nobody tagged, handed in by the caller
out["third"] = third
out["caller_commit_twice"] = [holdout_run("--input", f"holdout_run={third}"), holdout_run("--input", f"holdout_run={third}")]
fourth = commit("four")
with contextlib.redirect_stdout(io.StringIO()):
    consumer.invoke(root, "holdouts", ["request", "HEAD"])
out["fourth"] = fourth
out["requested_twice"] = [holdout_run(), holdout_run()]
out["explicit_none"] = holdout_run("--input", "holdout_run=none")
# The schedule's manager: the trigger is handed the candidate, and the ledger records it only once the pass was
# dispatched, so a dispatch that failed leaves the candidate to the next tick.
fifth = commit("five")
git("tag", "-a", "v1.2.0", "-m", "five")
git("push", "-q", "origin", "HEAD", "--tags")
manager = root / ".factory/trigger.json"
manager.write_text(json.dumps({"binding": {"launch": {"workflowName": "archon-manager", "inputs": {}}}}))
consumer.clean_trigger(root, manager)
out["fifth"] = fifth
out["handed_before_dispatch"] = consumer.handed_commit(manager)
consumer.clean_trigger(root, manager)  # the dispatch failed: the next tick decides again
out["handed_again"] = consumer.handed_commit(manager)
fifth_since = time.time() - 90000
consumer.record_handed(root, out["handed_again"], fifth_since)  # this one started
consumer.clean_trigger(root, manager)
out["handed_after_dispatch"] = json.loads(manager.read_text())["binding"]["launch"]["inputs"]["holdout_run"]
out["fifth_ledger"] = [e for e in json.loads((root / ".factory/holdout-runs.json").read_text())["runs"] if e["sha"] == fifth]
# that pass completed (Archon lists it), so a manager by hand may start again
consumer.native_json = lambda settings, source, args, cwd: {"runs": [{"workflow_name": "archon-manager", "status": "completed",
                                                                      "started_at": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(fifth_since + 1))}]}
consumer.settle_scheduled_passes(root, {}, work, lambda text: None)
# A manager run by hand that fails gives its commit back; the next run gets it, and after that it is used.
sixth = commit("six")
git("tag", "-a", "v1.3.0", "-m", "six")
git("push", "-q", "origin", "HEAD", "--tags")
out["sixth"] = sixth
failing.append(True)
with contextlib.redirect_stderr(io.StringIO()) as said:
    out["manual_failed"] = holdout_run()
out["manual_failed_said"] = said.getvalue().strip()
out["manual_after_failure"] = [holdout_run(), holdout_run()]
# The schedule's manager pass, after it was dispatched: while it runs nothing else starts; one that failed gives its
# commit back, up to three passes; one that completed has used it; runs that cannot be read start nothing.
seventh = commit("seven")
git("tag", "-a", "v1.4.0", "-m", "seven")
git("push", "-q", "origin", "HEAD", "--tags")
out["seventh"] = seventh
listing = {"runs": None}


def fake_runs(settings, source, args, cwd):
    if listing["runs"] is None:
        raise ValueError("Invalid native response: database is locked")
    return {"runs": listing["runs"]}


consumer.native_json = fake_runs
stamp = lambda seconds: time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(seconds))  # noqa: E731


def settle(status, since, started=None):
    listing["runs"] = [] if status is None else [
        {"id": "m-early", "workflow_name": "archon-manager", "status": "failed", "started_at": stamp(since - 600)},
        {"id": "loop", "workflow_name": "archon-loop", "status": "failed", "started_at": stamp(since + 1)},
        {"id": "m", "workflow_name": "archon-manager", "status": status, "started_at": stamp(started or since + 2)}]
    said = io.StringIO()
    settled = consumer.settle_scheduled_passes(root, {}, work, said.write)
    return {"settled": settled, "said": said.getvalue().strip(), "next": consumer.holdout_decision(root, record=False)}


out["fifth_settled"] = settle("completed", fifth_since)
now = time.time()
consumer.record_handed(root, seventh, now - 4000)
out["pass_running"] = settle("running", now - 4000)
listing["runs"] = None
said = io.StringIO()
out["pass_unreadable"] = {"settled": consumer.settle_scheduled_passes(root, {}, work, said.write), "said": said.getvalue().strip()}
out["pass_failed"] = [settle("failed", now - 4000)]
consumer.record_handed(root, seventh, now - 3000)
out["pass_failed"].append(settle("cancelled", now - 3000))
consumer.record_handed(root, seventh, now - 2000)
out["pass_failed"].append(settle(None, now - 2000))  # dispatched, and no run showed up in ten minutes
out["seventh_ledger"] = [e["state"] for e in json.loads((root / ".factory/holdout-runs.json").read_text())["runs"] if e["sha"] == seventh]
eighth = commit("eight")
git("tag", "-a", "v1.5.0", "-m", "eight")
git("push", "-q", "origin", "HEAD", "--tags")
out["eighth"] = eighth
out["eighth_before"] = consumer.holdout_decision(root, record=False)
consumer.record_handed(root, eighth, now - 1000)
out["pass_completed"] = settle("completed", now - 1000)
consumer.record_handed(root, eighth, now)  # used already: nothing new is recorded
out["eighth_ledger"] = [e["state"] for e in json.loads((root / ".factory/holdout-runs.json").read_text())["runs"] if e["sha"] == eighth]
ninth = commit("nine")
git("tag", "-a", "v1.6.0", "-m", "nine")
git("push", "-q", "origin", "HEAD", "--tags")
consumer.record_handed(root, ninth, time.time())
out["pass_not_listed_yet"] = settle(None, time.time())
# Archon's list does not say which run the trigger started, so a manager run by hand at the same time counts too: the
# pass completed only when every manager run since the dispatch completed.
t = time.time() - 100
manager_run = lambda status, at: {"workflow_name": "archon-manager", "status": status, "started_at": stamp(at)}  # noqa: E731
out["outcomes"] = [consumer.pass_outcome({"since": t}, [manager_run("completed", t + 1), manager_run("failed", t + 3)]),
                   consumer.pass_outcome({"since": t}, [manager_run("completed", t + 1), manager_run("completed", t + 3)]),
                   consumer.pass_outcome({"since": t}, [manager_run("completed", t + 1), manager_run("running", t + 3)]),
                   consumer.pass_outcome({"since": t}, [manager_run("completed", t - 60)])]
# The schedule's own fire, end to end: the commit is in the ledger before the pass is dispatched, so a tick that dies
# in between never hands it out twice; a dispatch that fails takes it back out, and the next tick dispatches it.
settle("completed", time.time())
tenth = commit("ten")
git("tag", "-a", "v1.7.0", "-m", "ten")
git("push", "-q", "origin", "HEAD", "--tags")
out["tenth"] = tenth
seen = []


def states(sha):
    return [e["state"] for e in json.loads((root / ".factory/holdout-runs.json").read_text())["runs"] if e["sha"] == sha]


def firing_execute(argv, cwd, **kwargs):
    if argv[:3] == ["archon", "trigger", "fire"]:
        seen.append(states(tenth))
    return fake_execute(argv, cwd, **kwargs)


consumer.execute = firing_execute
listing["runs"] = []
# A manager run by hand that takes the commit after the trigger was written and before the pass is recorded: the tick
# dispatches nothing, so the commit never gets a second pass.
original_clean = consumer.clean_trigger


def clean_then_taken(root_, path_):
    original_clean(root_, path_)
    consumer.append_handed(root_, consumer.holdout_ledger(root_), tenth, "caller")


consumer.clean_trigger = clean_then_taken
with contextlib.redirect_stderr(io.StringIO()) as said:
    consumer.schedule(root, ["fire"])
out["fire_taken"] = {"fires": len(seen), "after": states(tenth), "said": said.getvalue()}
consumer.forget_handed(root, tenth)  # the run by hand taken back out, so the cases below start as before


# A manager run by hand that takes the commit after the tick saw it and before the trigger is written: the trigger then
# hands the manager no candidate, and a manager without one has no job, so nothing is dispatched either.
def taken_then_clean(root_, path_):
    consumer.append_handed(root_, consumer.holdout_ledger(root_), tenth, "caller")
    original_clean(root_, path_)


consumer.clean_trigger = taken_then_clean
with contextlib.redirect_stderr(io.StringIO()) as said:
    consumer.schedule(root, ["fire"])
out["fire_taken_first"] = {"fires": len(seen), "after": states(tenth), "said": said.getvalue(),
                           "inputs": json.loads(manager.read_text())["binding"]["launch"]["inputs"]}
consumer.clean_trigger = original_clean
consumer.forget_handed(root, tenth)
failing.append(True)
with contextlib.redirect_stderr(io.StringIO()) as said:
    consumer.schedule(root, ["fire"])
out["fire_failed"] = {"seen": seen[-1], "after": states(tenth), "said": said.getvalue()}
with contextlib.redirect_stderr(io.StringIO()) as said:
    consumer.schedule(root, ["fire"])
out["fire_started"] = {"seen": seen[-1], "after": states(tenth), "said": said.getvalue(), "fires": len(seen)}
with contextlib.redirect_stderr(io.StringIO()) as said:
    consumer.schedule(root, ["fire"])  # the pass is not in Archon's list yet: it still counts as running
out["fire_while_running"] = {"said": said.getvalue(), "fires": len(seen)}
consumer.execute = fake_execute
# No manager by hand while that pass has not ended (Archon's list could not tell the two apart); once it ended, it runs.
try:
    with contextlib.redirect_stderr(io.StringIO()):
        holdout_run()
    out["manual_while_pass_open"] = "started"
except ValueError as error:
    out["manual_while_pass_open"] = str(error)
open_since = [e for e in json.loads((root / ".factory/holdout-runs.json").read_text())["runs"] if e["sha"] == tenth][-1]["since"]
listing["runs"] = [{"id": "m10", "workflow_name": "archon-manager", "status": "completed", "started_at": stamp(open_since + 1)}]
out["manual_after_pass"] = holdout_run()
out["tenth_after"] = states(tenth)
out["exclude"] = (root / ".git/info/exclude").read_text().splitlines()
print(json.dumps(out))
