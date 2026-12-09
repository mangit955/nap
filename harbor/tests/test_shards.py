"""A split set runs every task exactly once, and every shard fits a hosted job in the worst case."""

from __future__ import annotations

import json

import pytest

from nap_harbor.shards import (
    BUDGET_MINUTES,
    SLOTS,
    SPLIT_SETS,
    read_limits,
    shards_of,
    split,
    worst_case,
)
from nap_harbor.shards import main as shards_main
from nap_harbor.task_sets import POPULATION_FILE, SET_FILES, include_flags, read_ids


def test_every_task_of_the_dataset_has_an_agent_limit():
    assert set(read_limits()) == set(read_ids(POPULATION_FILE))


@pytest.mark.parametrize("name", sorted(SET_FILES))
def test_the_shards_hold_each_task_of_the_set_exactly_once(name):
    shards = shards_of(name)
    flat = [task for shard in shards for task in shard]
    assert sorted(flat) == sorted(read_ids(SET_FILES[name]))
    assert len(flat) == len(set(flat))
    assert all(shards)


@pytest.mark.parametrize("name", sorted(SPLIT_SETS))
def test_every_shard_of_a_split_set_fits_the_budget_with_every_limit_used(name):
    limits = read_limits()
    for shard in shards_of(name):
        assert worst_case([limits[task] for task in shard]) <= BUDGET_MINUTES


def test_the_compare_set_is_split_and_the_others_are_one_job():
    assert len(shards_of("compare")) > 1
    assert len(shards_of("dev")) == len(shards_of("test")) == 1


def test_the_worst_case_holds_whatever_order_the_trials_start():
    # Four slots, five trials: the last to start waits for the first slot to free up. The bound
    # must cover the order where that last one is the longest.
    limits = [10.0, 10.0, 10.0, 10.0, 100.0]
    allowance = worst_case([0.0]) - 0.0
    costs = [limit + allowance for limit in limits]
    longest_last = costs[0] + costs[-1]
    assert worst_case(limits) >= longest_last
    assert worst_case(limits) == (sum(costs) - max(costs)) / SLOTS + max(costs)


def test_split_refuses_a_task_with_no_limit():
    with pytest.raises(ValueError, match="no agent limit for t/unknown"):
        split(["t/a", "t/unknown"], {"t/a": 15.0})


def test_split_refuses_a_task_too_long_for_any_shard():
    with pytest.raises(ValueError, match="over"):
        split(["t/huge"], {"t/huge": float(BUDGET_MINUTES)})


def test_split_is_the_same_on_every_call():
    assert shards_of("compare") == shards_of("compare")


def test_the_cli_prints_the_matrix_and_each_shards_flags(capsys):
    assert shards_main(["compare"]) == 0
    numbers = json.loads(capsys.readouterr().out)
    assert numbers == list(range(len(shards_of("compare"))))
    assert shards_main(["compare", "0"]) == 0
    assert capsys.readouterr().out.split() == include_flags(shards_of("compare")[0])
    assert shards_main(["compare", str(len(numbers))]) == 2


def test_an_unsplit_set_prints_one_shard_with_the_whole_set(capsys):
    assert shards_main(["dev"]) == 0
    assert json.loads(capsys.readouterr().out) == [0]
    assert shards_main(["dev", "0"]) == 0
    assert capsys.readouterr().out.split() == include_flags(read_ids(SET_FILES["dev"]))
