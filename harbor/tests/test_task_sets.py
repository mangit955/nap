"""The committed task sets are the seeded draw, and nothing else."""

from __future__ import annotations

import hashlib

import pytest

from nap_harbor.task_sets import (
    COMPARE_SIZE,
    DEV_SIZE,
    POPULATION_FILE,
    SEED,
    SET_FILES,
    TEST_SIZE,
    draw,
    include_flags,
    main,
    read_ids,
    render,
    select,
)


#: The draw's inputs, as literals. Redrawing proves the files match the module, but a seed or a
#: population edited in the module, then written out again, would redraw to match itself; these
#: are what make a friendlier draw fail. Changing one on purpose is a new set and a new baseline.
LOCKED_SEED = 20261117
LOCKED_POPULATION_SHA256 = "8c6cd88ccbf9a4a598d080de1398381fcdd2adeb82df54daeda7830a8bdfe07c"


def test_the_seed_and_population_are_the_locked_ones():
    assert SEED == LOCKED_SEED
    population = "\n".join(sorted(read_ids(POPULATION_FILE))).encode()
    assert hashlib.sha256(population).hexdigest() == LOCKED_POPULATION_SHA256


def test_the_committed_sets_are_exactly_the_seeded_draw():
    drawn = draw(read_ids(POPULATION_FILE))
    for name, path in SET_FILES.items():
        assert path.read_text() == render(name, drawn[name]), f"{path.name} is not the draw"


def test_the_sets_are_the_planned_sizes_and_disjoint():
    test = read_ids(SET_FILES["test"])
    dev = read_ids(SET_FILES["dev"])
    assert len(test) == TEST_SIZE
    assert len(dev) == DEV_SIZE
    assert set(test).isdisjoint(dev)


def test_the_compare_set_is_every_task_outside_dev():
    population = read_ids(POPULATION_FILE)
    compare = read_ids(SET_FILES["compare"])
    dev = read_ids(SET_FILES["dev"])
    assert len(compare) == COMPARE_SIZE == len(population) - DEV_SIZE == 79
    assert len(set(compare)) == len(compare)
    assert set(compare).isdisjoint(dev)
    assert set(compare) | set(dev) == set(population)
    # It holds the test set, so nothing about how test was drawn is undone by drawing this one.
    assert set(read_ids(SET_FILES["test"])) <= set(compare)


def test_every_task_is_a_namespaced_id_from_the_dataset():
    population = read_ids(POPULATION_FILE)
    assert len(population) == 89
    assert all(task.startswith("terminal-bench/") for task in population)
    for path in SET_FILES.values():
        assert set(read_ids(path)) <= set(population)


def test_the_draw_does_not_depend_on_the_listing_order():
    population = read_ids(POPULATION_FILE)
    assert draw(list(reversed(population))) == draw(population)


def test_a_different_seed_gives_a_different_draw():
    population = read_ids(POPULATION_FILE)
    assert draw(population, seed=1)["test"] != draw(population)["test"]


def test_a_set_becomes_harbor_include_flags(capsys):
    assert include_flags(["terminal-bench/a", "terminal-bench/b"]) == [
        "-i",
        "terminal-bench/a",
        "-i",
        "terminal-bench/b",
    ]
    assert main(["dev"]) == 0
    printed = capsys.readouterr().out.split()
    assert printed[0::2] == ["-i"] * DEV_SIZE
    assert main(["compare"]) == 0
    assert capsys.readouterr().out.split()[0::2] == ["-i"] * COMPARE_SIZE
    assert main(["nope"]) == 2


#: Of the compare set, in its file's order: crack-7z-hash comes after query-optimize there.
CUT_OFF = ["terminal-bench/query-optimize", "terminal-bench/crack-7z-hash"]


def test_select_keeps_the_named_tasks_in_the_sets_order():
    compare = read_ids(SET_FILES["compare"])
    chosen = select("compare", "crack-7z-hash, terminal-bench/query-optimize")
    assert sorted(chosen) == sorted(CUT_OFF)
    assert chosen == [task for task in compare if task in CUT_OFF]


@pytest.mark.parametrize(
    ("only", "refusal"),
    [
        ("", "names no task"),
        (" , ", "names no task"),
        ("crack-7z-hash nope", "not in the compare set: terminal-bench/nope"),
        # A dev task is in the dataset but not in compare: the rerun of a compare run stays in it.
        (f"{read_ids(SET_FILES['dev'])[0]}", "not in the compare set"),
        ("crack-7z-hash terminal-bench/crack-7z-hash", "named twice: terminal-bench/crack-7z-hash"),
    ],
)
def test_select_refuses_a_list_that_is_not_a_subset_of_the_set(only, refusal):
    with pytest.raises(ValueError, match=refusal):
        select("compare", only)


def test_the_cli_prints_a_chosen_subset_one_id_a_line(capsys):
    assert main(["compare", "--only", "crack-7z-hash query-optimize"]) == 0
    assert sorted(capsys.readouterr().out.split()) == sorted(CUT_OFF)
    assert main(["compare", "--only", "nope"]) == 2
    assert "not in the compare set" in capsys.readouterr().err
