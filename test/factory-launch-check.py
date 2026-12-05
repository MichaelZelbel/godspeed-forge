"""Drives factory/consumer.py's launch gate (launch_decision) with a stand-in board and stand-in Archon runs, and
prints what each tick decided, as JSON. Used by test/factory-launch.test.mjs. Nothing here starts a real AI or
reaches the network: the gate script and the run list are stand-ins."""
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

work = Path(tempfile.mkdtemp(prefix="forge-launch-"))
root, source = work / "app", work / "source"
(root / ".factory").mkdir(parents=True)
script = source / consumer.MANIFEST["source_directory"] / consumer.MANIFEST["launch_gates"]["archon-loop"]
script.parent.mkdir(parents=True)
script.write_text("// stand-in launch gate\n")
(root / ".factory/trigger.json").write_text(json.dumps(
    {"binding": {"launch": {"workflowName": "archon-loop", "inputs": {"merge": "auto"}}, "capacity": 1}}))

world = {"board": None, "runs": []}  # board None: the gate cannot read the board (GitHub answered 502)


def fake_execute(argv, cwd, **kwargs):
    if len(argv) > 1 and argv[1] == str(script):
        if world["board"] is None:
            return subprocess.CompletedProcess(argv, 1, "", "gh: HTTP 502: Bad Gateway")
        return subprocess.CompletedProcess(argv, 0, json.dumps(world["board"]) + "\n", "")
    raise AssertionError(f"the gate started something else: {argv}")


consumer.execute = fake_execute
consumer.shared_root = lambda r: r
consumer.native_json = lambda settings, src, args, cwd: {"runs": list(world["runs"])}


def stamp(seconds):
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(seconds))


def board(*numbers, claims=(), updated="2026-12-05T08:00:00Z"):
    return {"workable": [{"kind": "issue", "number": n} for n in numbers],
            "claims": [{"run": r, "number": 0} for r in claims], "ended": [], "updated": updated}


def tick():
    said = io.StringIO()
    launched = consumer.launch_decision(root, {}, source, said.write)
    return {"launched": launched, "said": said.getvalue().strip()}


def lap_ended_quickly():
    """The lap the last launch started completed within two minutes: it picked nothing."""
    start = consumer.tick_state(root)["last_launch"]
    world["runs"] = [{"id": f"run-{len(world['runs'])}", "workflow_name": "archon-loop", "status": "completed",
                      "started_at": stamp(start), "completed_at": stamp(start + 120)}]


def gate_state():
    return json.loads((root / ".factory/gate.json").read_text()) if (root / ".factory/gate.json").exists() else {}


out = {}

# 1. GitHub does not answer: no launch, nothing recorded as a launch, and the next tick reads the board again.
out["unreadable"] = tick()
out["unreadable_state"] = gate_state()

# 2. Nothing workable for longer than the old idle time, with a schedule that still asks for idle laps
# (and one whose value is not even a number): never a launch, never an error.
consumer.tick_state(root, last_launch=time.time() - 3 * 3600)
world["board"] = board()
(root / ".factory/schedule.json").write_text(json.dumps({"workflow": "archon-loop", "idle_pick_minutes": 60}))
out["idle"] = tick()
(root / ".factory/schedule.json").write_text(json.dumps({"workflow": "archon-loop", "idle_pick_minutes": "often"}))
out["idle_bad_value"] = tick()

# 3. A workable item starts a lap on the first tick that sees it.
world["board"] = board(7)
out["workable"] = tick()

# 4. That lap picked nothing; then someone comments on an open item (the board's `updated` moves, the workable
# items and claims do not): no new lap.
lap_ended_quickly()
world["board"] = board(7, updated="2026-12-05T09:30:00Z")
out["comment_after_empty_lap"] = tick()
out["comment_again"] = tick()

# 5. A new item becomes workable: that is a change, so a lap starts.
world["board"] = board(7, 8, updated="2026-12-05T09:40:00Z")
out["new_item"] = tick()

# 6. That lap picked nothing too; both items are parked (they leave the workable set) and a decision lifts the
# park (they come back, the same set as at the launch): the set changed in between, so that board launches.
lap_ended_quickly()
world["board"] = board()
out["parked"] = tick()
world["board"] = board(7, 8)
out["unparked"] = tick()

# 7. The parallel limit is unchanged: with the only slot busy, a workable item waits.
start = time.time()
world["runs"] = [{"id": "busy", "workflow_name": "archon-loop", "status": "running", "started_at": stamp(start - 7200)}]
world["board"] = board(9, claims=("busy",))
out["slot_busy"] = tick()

# 9 (before 8 changes the record). A record written by the release before, whose board carried `updated` as a third
# part: an empty lap on it, then an unchanged board, starts no lap after the update.
world["runs"] = []
(root / ".factory/gate.json").write_text(json.dumps(
    {"last_launch": time.time(), "last_launch_board": json.dumps([["issue:5"], [], "2026-12-04T10:00:00Z"])}))
lap_ended_quickly()
world["board"] = board(5, updated="2026-12-05T11:00:00Z")
out["old_record"] = tick()

# 8. The unreadable board after all this still launches nothing and keeps the last launch's record.
before = gate_state()
world["runs"] = []
world["board"] = None
out["unreadable_later"] = tick()
out["unreadable_kept"] = gate_state().get("last_launch") == before.get("last_launch")

# 10. A trigger binding that cannot be read starts nothing.
(root / ".factory/trigger.json").write_text("{ not json")
out["bad_trigger"] = tick()

# 11. The manager has no launch gate: it starts only when a frozen candidate waits for its hidden tests (the
# ledger's decision, stood in here), and another workflow without a gate never starts on a tick.
(root / ".factory/trigger.json").write_text(json.dumps(
    {"binding": {"launch": {"workflowName": "archon-manager", "inputs": {}}, "capacity": 1}}))
asked = []
world["candidate"] = "none"
consumer.holdout_decision = lambda r, requested=None, record=True: (asked.append(record), world["candidate"])[1]
out["manager_idle"] = tick()
world["candidate"] = "a" * 40
out["manager_candidate"] = tick()
out["manager_asked_without_recording"] = asked == [False, False]
# The schedule's last manager pass still runs: no second one starts, whatever the ledger would hand out.
start = time.time() - 60
(root / ".factory/holdout-runs.json").write_text(json.dumps({"runs": [
    {"sha": "b" * 40, "ref": "v2.0.0", "state": "handed to a manager", "at": "2026-12-05T10:00:00", "since": start}]}))
world["runs"] = [{"id": "m1", "workflow_name": "archon-manager", "status": "running", "started_at": stamp(start + 1)}]
out["manager_pass_running"] = tick()
world["runs"] = []
(root / ".factory/holdout-runs.json").unlink()
(root / ".factory/trigger.json").write_text(json.dumps(
    {"binding": {"launch": {"workflowName": "archon-improve", "inputs": {}}, "capacity": 1}}))
out["no_gate"] = tick()

# 12. A gate the pinned source should carry but does not: no launch, never a lap that cannot tell whether there is work.
(root / ".factory/trigger.json").write_text(json.dumps(
    {"binding": {"launch": {"workflowName": "archon-loop", "inputs": {}}, "capacity": 1}}))
script.rename(script.with_suffix(".gone"))
out["gate_missing"] = tick()

print(json.dumps(out))
