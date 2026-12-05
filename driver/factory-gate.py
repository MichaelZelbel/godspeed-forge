#!/usr/bin/env python3
"""The Forge's plain check before Cole Medin's factory starts a lap.

Each project's factory timer runs this in place of `factory/consumer.py schedule fire` (a systemd drop-in the Forge
writes beside his unit). It loads his consumer.py exactly as his installer wrote it and runs his own command, with
three differences, all in what his code is shown and none in his file:
- GitHub could not be read (the job board or the run list): the tick ends and no lap starts, where his would start one;
- the board's newest-change time is left out, so a comment alone never starts another lap after one that found nothing;
- a lap is never handed the hidden scenarios (an `--input holdout=...`): they run once per release candidate.
His hourly idle lap is off through the project's schedule (idle_pick_minutes 0), which the Forge writes.
Nothing here starts an AI: only his code starts a lap, and only when the board shows approved work.
"""
from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

LAP = "archon-loop"


def no_launch(why: str) -> None:
    print(f"No launch: GitHub could not be read ({str(why).strip()[-300:]}).", flush=True)
    raise SystemExit(0)


def without_holdout(argv: list) -> list:
    """A lap's arguments without the hidden scenarios; any other run's arguments as they were."""
    if LAP not in [str(a) for a in argv]:
        return argv
    out, skip = [], False
    for i, arg in enumerate(argv):
        if skip:
            skip = False
            continue
        text = str(arg)
        if text == "--input" and i + 1 < len(argv) and str(argv[i + 1]).startswith("holdout="):
            skip = True
            continue
        if text.startswith("--input=holdout="):
            continue
        out.append(arg)
    return out


def load(consumer_path: Path):
    sys.path.insert(0, str(consumer_path.parent))
    spec = importlib.util.spec_from_file_location("consumer", consumer_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def gate(consumer) -> None:
    boards = {Path(str(g)).name for g in consumer.MANIFEST.get("launch_gates", {}).values()}
    execute, native_json = consumer.execute, consumer.native_json

    def gated_execute(argv, *args, **kwargs):
        argv = without_holdout(list(argv))
        result = execute(argv, *args, **kwargs)
        if boards and argv and Path(str(argv[-1])).name in boards:
            if result.returncode:
                no_launch(result.stderr or result.stdout or f"the job board exited {result.returncode}")
            lines = (result.stdout or "").strip().splitlines()
            try:
                board = json.loads(lines[-1])
            except (IndexError, ValueError):
                no_launch("the job board gave no answer")
            if isinstance(board, dict):
                board.pop("updated", None)
            result.stdout = "\n".join(lines[:-1] + [json.dumps(board)]) + "\n"
        return result

    def gated_native_json(settings, source, args, *rest, **kwargs):
        args = without_holdout(list(args))
        try:
            return native_json(settings, source, args, *rest, **kwargs)
        except Exception as error:
            if [str(a) for a in args[:2]] == ["workflow", "runs"]:
                no_launch(str(error))
            raise

    consumer.execute, consumer.native_json = gated_execute, gated_native_json


def main(argv: list) -> int:
    if not argv or not str(argv[0]).endswith("consumer.py"):
        print("usage: factory-gate.py <project>/factory/consumer.py schedule fire", file=sys.stderr)
        return 2
    path = Path(argv[0]).resolve()
    sys.argv = [str(path), *argv[1:]]  # as when his file is run itself
    consumer = load(path)
    gate(consumer)
    return consumer.main(list(argv[1:]))


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
