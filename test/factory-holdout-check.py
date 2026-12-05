"""Drives factory/consumer.py against a throwaway git repository with a stand-in Archon CLI and prints
what Archon would have been started with, as JSON. Used by test/factory-holdout.test.mjs."""
import contextlib
import io
import json
import subprocess
import sys
import tempfile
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
consumer.record_handed(root, out["handed_again"])  # this one started
consumer.clean_trigger(root, manager)
out["handed_after_dispatch"] = json.loads(manager.read_text())["binding"]["launch"]["inputs"]["holdout_run"]
out["fifth_ledger"] = [e for e in json.loads((root / ".factory/holdout-runs.json").read_text())["runs"] if e["sha"] == fifth]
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
out["exclude"] = (root / ".git/info/exclude").read_text().splitlines()
print(json.dumps(out))
