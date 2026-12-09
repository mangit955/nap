"""How a task set is split across GitHub runners so that each runner's job fits GitHub's limit.

A hosted job is stopped at 360 minutes, and a trial the stop cuts off counts as a failure. The
compare set's agent limits sum to about 37 hours, over 9 at four trials at once, so it runs as
several shards, one runner each. Every shard runs as many trials at once as the dispatch asked
for, at most four (the runner has four cores), as on a dev run, so a trial's resources match the
dev runs' and the scores stay comparable. Fewer at once means more shards, not longer ones.

A shard's worst case is its trials all using their full agent limit, plus a fixed allowance each
for what surrounds it. Harbor starts a trial whenever one of its slots is free, in an order this
module does not control, so the bound holds for any order: the trial that ends last started no
later than when the others' work, spread over the slots, ran out, so the shard ends by
``(sum - longest) / slots + longest``. The split keeps that under ``BUDGET_MINUTES``, and
``tests/test_shards.py`` checks every shard of every split set against it at every concurrency
the workflow allows, and that each task is in exactly one shard.

The agent limits come from ``task-sets/terminal-bench-2-1-limits.txt``, read from the dataset's
``task.toml`` files by ``--write-limits``. A split set must have a limit for every task.

Standard library only. ``python -m nap_harbor.shards <set> <slots>`` prints the shard numbers as
a JSON list for the workflow's matrix; ``python -m nap_harbor.shards <set> <slots> <n>`` prints
Harbor's ``-i`` flags for shard ``n``. ``<slots>`` is the trials at once on each runner. Either
takes ``--only <tasks>`` to run just those tasks of the set (``task_sets.select``), split the same
way, and refuses a task outside it.
"""

from __future__ import annotations

import json
import sys
import tomllib
from pathlib import Path

from nap_harbor.task_sets import (
    POPULATION_FILE,
    SET_FILES,
    TASK_SETS_DIR,
    include_flags,
    read_ids,
    select,
)

LIMITS_FILE = TASK_SETS_DIR / "terminal-bench-2-1-limits.txt"

#: Most trials at once on one runner: its four cores. The workflow refuses more.
MAX_SLOTS = 4
#: What a trial costs beyond its agent limit, in minutes. Agent setup is capped at Harbor's 360
#: seconds times the workflow's multiplier of 3, so 18; the other 10 cover the task's machine
#: starting and the tests running, which took at most 46 and 36 seconds on the dev run of
#: 2026-12-08. A verifier's own limit is not counted: build-pov-ray's agent and verifier limits
#: are 200 minutes each, more than any hosted job may run, so no split could fit both in full.
ALLOWANCE_MINUTES = 28
#: A shard's worst case may reach this, of the 360 a job may run: the rest is for installing
#: before the run and writing and uploading the report after it, and the run step is stopped at
#: 330 so the report is written even then.
BUDGET_MINUTES = 300
#: The sets run as shards. The others run as one job, as they always have.
SPLIT_SETS = frozenset({"compare"})


def read_limits(path: Path = LIMITS_FILE) -> dict[str, float]:
    """Each task's agent limit in minutes, from lines of ``<task> <seconds>``."""
    limits: dict[str, float] = {}
    for line in read_ids(path):
        task, seconds = line.split()
        limits[task] = float(seconds) / 60
    return limits


def worst_case(limits: list[float], slots: int) -> float:
    """Minutes a shard can take when every trial uses its full limit, whatever order they start."""
    if not limits:
        return 0.0
    costs = [limit + ALLOWANCE_MINUTES for limit in limits]
    return (sum(costs) - max(costs)) / slots + max(costs)


def split(ids: list[str], limits: dict[str, float], slots: int) -> list[list[str]]:
    """Shards whose worst cases all fit the budget, each task in exactly one: the fewest this
    greedy fill finds.

    Longest first, each into the shard whose worst case it raises least: deterministic, so every
    runner of one dispatch computes the same split. Shard order and task order within a shard
    follow the set's own order, so a shard's flags read like the set file.
    """
    missing = [task for task in ids if task not in limits]
    if missing:
        raise ValueError(f"no agent limit for {', '.join(missing)}: rerun --write-limits")
    order = sorted(ids, key=lambda task: (-limits[task], task))
    for count in range(1, len(ids) + 1):
        shards: list[list[str]] = [[] for _ in range(count)]
        minutes: list[list[float]] = [[] for _ in range(count)]
        for task in order:
            # min keeps the first of equal shards, so a tie goes to the lowest-numbered one.
            target = min(range(count), key=lambda n: worst_case([*minutes[n], limits[task]], slots))
            shards[target].append(task)
            minutes[target].append(limits[task])
        if all(worst_case(shard, slots) <= BUDGET_MINUTES for shard in minutes):
            position = {task: n for n, task in enumerate(ids)}
            ordered = [sorted(shard, key=position.__getitem__) for shard in shards]
            return sorted(ordered, key=lambda shard: position[shard[0]])
    raise ValueError(f"a single task's worst case is over {BUDGET_MINUTES} minutes")


def shards_of(name: str, slots: int, only: str | None = None) -> list[list[str]]:
    """A set's shards at ``slots`` trials at once: the whole set unless it is in ``SPLIT_SETS``.

    With ``only``, just the tasks it names (``task_sets.select``), split as the set would be.
    """
    if not 1 <= slots <= MAX_SLOTS:
        raise ValueError(f"slots must be 1 to {MAX_SLOTS}, not {slots}")
    ids = read_ids(SET_FILES[name]) if only is None else select(name, only)
    return split(ids, read_limits(), slots) if name in SPLIT_SETS else [ids]


def write_limits(dataset_dir: Path, population: list[str]) -> str:
    """The limits file's text, read from ``<dataset_dir>/<short name>/task.toml`` for each task."""
    lines = [
        "# Each Terminal-Bench 2.1 task's agent limit in seconds, from its task.toml, written by",
        "# nap_harbor/shards.py --write-limits. Read by the workflow to split a set across runners.",
    ]
    for task in population:
        config = tomllib.loads((dataset_dir / task.split("/", 1)[1] / "task.toml").read_text())
        lines.append(f"{task} {int(config['agent']['timeout_sec'])}")
    return "\n".join(lines) + "\n"


def main(argv: list[str]) -> int:
    only = None
    if len(argv) >= 2 and argv[-2] == "--only":
        argv, only = argv[:-2], argv[-1]
    if len(argv) in (2, 3) and argv[0] in SET_FILES and all(a.isdigit() for a in argv[1:]):
        try:
            shards = shards_of(argv[0], int(argv[1]), only)
        except ValueError as refusal:
            print(refusal, file=sys.stderr)
            return 2
        if len(argv) == 2:
            print(json.dumps(list(range(len(shards)))))
            return 0
        shard = int(argv[2])
        if shard >= len(shards):
            print(f"{argv[0]} has {len(shards)} shards", file=sys.stderr)
            return 2
        print(" ".join(include_flags(shards[shard])))
        return 0
    if len(argv) == 2 and argv[0] == "--write-limits" and only is None:
        LIMITS_FILE.write_text(write_limits(Path(argv[1]), read_ids(POPULATION_FILE)))
        return 0
    print(
        "usage: python -m nap_harbor.shards <set> <slots> [<shard>] [--only <tasks>]"
        " | --write-limits <dataset-dir>",
        file=sys.stderr,
    )
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
