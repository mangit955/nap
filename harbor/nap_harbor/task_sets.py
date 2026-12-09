"""The locked Terminal-Bench task sets a scored run uses, and how they were drawn.

A score is only comparable with another on the same tasks, and only honest if nobody chose the
tasks after seeing how the agent did on them. So the sets are drawn once, by a seeded shuffle of
the whole dataset, and committed before any scored run: **test** is what a reported number comes
from and is never tuned against; **dev** is what a change is tried on first. The two are disjoint.
**compare** is every task outside dev, run once each, for scoring Nap beside another agent: three
runs of the 25 test tasks are not three independent samples, and 79 different tasks are.

``tests/test_task_sets.py`` pins the seed below and a hash of the population as literals, and
redraws both sets and fails if a committed list differs, so a list edited by hand, a seed changed
to get a friendlier draw, or a population edited and redrawn is caught. Changing either on
purpose means a new set and a new baseline, never a quiet edit.

A run may also take a named part of a set (``select``), to rerun the trials a provider cut off
(harbor/README.md, "Rerunning what the provider cut off"). It stays inside the set: the part is
checked against the set's file, so a rerun can only repeat tasks the locked set already holds.

Standard library only. ``python -m nap_harbor.task_sets <dev|test|compare>`` prints Harbor's ``-i`` flags
for a set, for a local run; ``... <set> --only <tasks>`` prints the chosen part's ids, one a line,
or refuses it. The benchmark workflow passes a set through ``nap_harbor.shards``.
"""

from __future__ import annotations

import random
import sys
from pathlib import Path

#: Fixed before the draw and recorded here; the date the sets were drawn.
SEED = 20261117
TEST_SIZE = 25
DEV_SIZE = 10
#: Every task of the 89 but the dev set's.
COMPARE_SIZE = 79

TASK_SETS_DIR = Path(__file__).resolve().parents[1] / "task-sets"
POPULATION_FILE = TASK_SETS_DIR / "terminal-bench-2-1.txt"
SET_FILES = {
    "test": TASK_SETS_DIR / "terminal-bench-test.txt",
    "dev": TASK_SETS_DIR / "terminal-bench-dev.txt",
    "compare": TASK_SETS_DIR / "terminal-bench-compare.txt",
}


def read_ids(path: Path) -> list[str]:
    """Task ids in a set file, in order: one per line, ``#`` comments and blank lines skipped."""
    lines = (line.strip() for line in path.read_text().splitlines())
    return [line for line in lines if line and not line.startswith("#")]


def draw(population: list[str], seed: int = SEED) -> dict[str, list[str]]:
    """Test first, then dev from what is left, from one shuffle of the sorted population; compare
    is that shuffle without dev, so it holds test and leaves the first two draws as they were.

    Sorted first so the draw depends on which tasks exist, not on the order a listing gave them.
    """
    shuffled = sorted(population)
    random.Random(seed).shuffle(shuffled)
    dev_end = TEST_SIZE + DEV_SIZE
    return {
        "test": shuffled[:TEST_SIZE],
        "dev": shuffled[TEST_SIZE:dev_end],
        "compare": shuffled[:TEST_SIZE] + shuffled[dev_end:],
    }


def select(name: str, only: str) -> list[str]:
    """The tasks of set ``name`` that ``only`` names, in the set's order.

    ``only`` is task ids separated by commas or whitespace, each with or without the dataset's
    ``terminal-bench/`` prefix. Raises ``ValueError`` for an empty list, a task outside the set,
    or one named twice: each would make the run something other than a part of the locked set.
    """
    named = [
        task if "/" in task else f"terminal-bench/{task}" for task in only.replace(",", " ").split()
    ]
    if not named:
        raise ValueError("the task list names no task")
    twice = sorted({task for task in named if named.count(task) > 1})
    if twice:
        raise ValueError(f"named twice: {', '.join(twice)}")
    ids = read_ids(SET_FILES[name])
    outside = [task for task in named if task not in ids]
    if outside:
        raise ValueError(f"not in the {name} set: {', '.join(outside)}")
    return [task for task in ids if task in named]


def include_flags(ids: list[str]) -> list[str]:
    """Harbor's ``-i`` flags for a set, one pair per task."""
    return [flag for task in ids for flag in ("-i", task)]


def render(name: str, ids: list[str]) -> str:
    """A set file's text: a header that says how it was drawn, then its ids."""
    header = [
        f"# The Terminal-Bench {name} set: {len(ids)} tasks, drawn with seed {SEED} by",
        "# nap_harbor/task_sets.py from terminal-bench-2-1.txt. Never edit by hand; see that module.",
    ]
    return "\n".join([*header, *ids]) + "\n"


def main(argv: list[str]) -> int:
    if len(argv) == 1 and argv[0] in SET_FILES:
        print(" ".join(include_flags(read_ids(SET_FILES[argv[0]]))))
        return 0
    if len(argv) == 3 and argv[0] in SET_FILES and argv[1] == "--only":
        try:
            print("\n".join(select(argv[0], argv[2])))
        except ValueError as refusal:
            print(refusal, file=sys.stderr)
            return 2
        return 0
    if argv == ["--write"]:
        for name, ids in draw(read_ids(POPULATION_FILE)).items():
            SET_FILES[name].write_text(render(name, ids))
        return 0
    print(
        "usage: python -m nap_harbor.task_sets <dev|test|compare> [--only <tasks>] | --write",
        file=sys.stderr,
    )
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
