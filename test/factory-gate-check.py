"""Drives Cole Medin's own factory/consumer.py, unchanged, through the Forge's plain check (driver/factory-gate.py),
with a stand-in board and stand-in Archon runs, and prints what each tick decided, as JSON. Used by
test/factory-gate.test.mjs. Nothing here starts a real AI or reaches the network."""
import importlib.util
import io
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("factory_gate", HERE.parent / "driver" / "factory-gate.py")
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)
consumer = gate.load(HERE.parent / "factory" / "consumer.py")

work = Path(tempfile.mkdtemp(prefix="forge-gate-"))
root, source = work / "app", work / "source"
(root / ".factory").mkdir(parents=True)
script = source / consumer.MANIFEST["source_directory"] / consumer.MANIFEST["launch_gates"]["archon-loop"]
script.parent.mkdir(parents=True)
script.write_text("// stand-in launch gate\n")
(root / ".factory/trigger.json").write_text(json.dumps(
    {"binding": {"launch": {"workflowName": "archon-loop", "inputs": {"merge": "auto"}}, "capacity": 1}}))
(root / ".factory/schedule.json").write_text(json.dumps({"workflow": "archon-loop", "idle_pick_minutes": 0}))

world = {"board": None, "runs": [], "runs_fail": False, "started": [],
         "marked": {7, 8}, "pulls": {}, "marks_fail": False}


def fake_execute(argv, cwd=None, **kwargs):
    if len(argv) > 1 and argv[1] == str(script):
        if world["board"] is None:
            return subprocess.CompletedProcess(argv, 1, "", "gh: HTTP 502: Bad Gateway")
        return subprocess.CompletedProcess(argv, 0, json.dumps(world["board"]) + "\n", "")
    world["started"].append(list(argv))
    return subprocess.CompletedProcess(argv, 0, "", "")


def fake_native_json(settings, src, args, cwd):
    if world["runs_fail"]:
        raise ValueError("archon: could not reach GitHub")
    return {"runs": list(world["runs"])}


def fake_approved_work(cwd):
    if world["marks_fail"]:
        raise ValueError("gh issue list: HTTP 502")
    return set(world["marked"]), dict(world["pulls"])


consumer.execute, consumer.native_json = fake_execute, fake_native_json
gate.approved_work = fake_approved_work
consumer.shared_root = lambda r: r
gate.gate(consumer)


def stamp(seconds):
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(seconds))


def board(*numbers, pulls=(), updated="2026-12-05T08:00:00Z"):
    items = [{"kind": "issue", "number": n} for n in numbers] + [{"kind": "pull", "number": n} for n in pulls]
    return {"workable": items, "claims": [], "ended": [], "updated": updated}


def tick():
    said, printed = io.StringIO(), io.StringIO()
    stdout, sys.stdout = sys.stdout, printed
    try:
        launched = consumer.launch_decision(root, {}, source, said.write)
    except SystemExit as stop:
        launched = f"stopped {stop.code}"
    finally:
        sys.stdout = stdout
    return {"launched": launched, "said": (said.getvalue() + printed.getvalue()).strip()}


def lap_ended_quickly():
    start = consumer.tick_state(root)["last_launch"]
    world["runs"] = [{"id": f"run-{len(world['runs'])}", "workflow_name": "archon-loop", "status": "completed",
                      "started_at": stamp(start), "completed_at": stamp(start + 120)}]


out = {}
out["unreadable"] = tick()
out["unreadable_recorded"] = "last_launch" in consumer.tick_state(root)
world["board"], world["runs_fail"] = board(7), True
out["runs_unreadable"] = tick()
world["runs_fail"] = False
world["board"] = board()
out["nothing"] = tick()
world["board"] = board(7)
out["workable"] = tick()
lap_ended_quickly()
world["board"] = board(7, updated="2026-12-05T09:30:00Z")
out["comment"] = tick()
world["board"] = board(7, 8, updated="2026-12-05T09:40:00Z")
out["new_item"] = tick()
world["board"] = board(9, updated="2026-12-05T09:50:00Z")
out["unapproved"] = tick()
world["board"] = board(9, 8, updated="2026-12-05T09:55:00Z")
out["mixed"] = tick()
world["board"], world["pulls"] = board(pulls=[20], updated="2026-12-05T10:00:00Z"), {20: {7}}
out["pull_of_approved"] = tick()
world["board"], world["pulls"] = board(pulls=[21], updated="2026-12-05T10:05:00Z"), {21: {9}}
out["pull_of_other"] = tick()
world["board"], world["marks_fail"] = board(7, updated="2026-12-05T10:10:00Z"), True
out["marks_unreadable"] = tick()
world["marks_fail"] = False
world["started"].clear()
consumer.execute(["archon", "workflow", "run", "archon-loop", "--input", "holdout=.factory/holdout/HOLDOUT.md",
                  "--input", "merge=auto", "--detach"], root)
consumer.execute(["archon", "workflow", "run", "archon-manager", "--input", "holdout=.factory/holdout/HOLDOUT.md"], root)
out["lap_args"], out["manager_args"] = world["started"]
print(json.dumps(out))
