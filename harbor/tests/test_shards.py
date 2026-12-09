"""A split set runs every task exactly once, and every shard fits a hosted job in the worst case."""

from __future__ import annotations

import heapq
import itertools
import json

import pytest

from nap_harbor.shards import (
    ALLOWANCE_MINUTES,
    BUDGET_MINUTES,
    MAX_SLOTS,
    SPLIT_SETS,
    read_limits,
    shards_of,
    split,
    worst_case,
    write_limits,
)
from nap_harbor.shards import main as shards_main
from nap_harbor.task_sets import POPULATION_FILE, SET_FILES, include_flags, read_ids

#: Every concurrency the workflow lets a dispatch ask for.
CONCURRENCIES = range(1, MAX_SLOTS + 1)


def test_every_task_of_the_dataset_has_an_agent_limit():
    assert set(read_limits()) == set(read_ids(POPULATION_FILE))


@pytest.mark.parametrize("slots", CONCURRENCIES)
@pytest.mark.parametrize("name", sorted(SET_FILES))
def test_the_shards_hold_each_task_of_the_set_exactly_once(name, slots):
    shards = shards_of(name, slots)
    flat = [task for shard in shards for task in shard]
    assert sorted(flat) == sorted(read_ids(SET_FILES[name]))
    assert len(flat) == len(set(flat))
    assert all(shards)


@pytest.mark.parametrize("slots", CONCURRENCIES)
@pytest.mark.parametrize("name", sorted(SPLIT_SETS))
def test_every_shard_of_a_split_set_fits_the_budget_with_every_limit_used(name, slots):
    limits = read_limits()
    for shard in shards_of(name, slots):
        assert worst_case([limits[task] for task in shard], slots) <= BUDGET_MINUTES


def test_the_compare_set_is_split_and_the_others_are_one_job():
    assert len(shards_of("compare", 4)) > 1
    assert len(shards_of("dev", 4)) == len(shards_of("test", 4)) == 1


def test_fewer_trials_at_once_means_more_shards():
    assert len(shards_of("compare", 2)) > len(shards_of("compare", 4))


def makespan(limits: list[float], slots: int) -> float:
    """When the last trial ends if Harbor starts them in this order, each as a slot frees."""
    free = [0.0] * slots
    end = 0.0
    for limit in limits:
        start = heapq.heappop(free)
        end = max(end, start + limit + ALLOWANCE_MINUTES)
        heapq.heappush(free, start + limit + ALLOWANCE_MINUTES)
    return end


@pytest.mark.parametrize("slots", CONCURRENCIES)
def test_the_worst_case_covers_every_order_the_trials_can_start_in(slots):
    # Mixed limits as the compare set has them, small enough to try every order.
    limits = [200.0, 60.0, 60.0, 30.0, 20.0, 15.0, 15.0]
    longest = max(makespan(list(order), slots) for order in itertools.permutations(limits))
    assert longest <= worst_case(limits, slots)


def test_the_worst_case_is_met_when_the_longest_trial_starts_last():
    limits = [10.0, 10.0, 10.0, 10.0, 100.0]
    assert makespan(limits, 4) == worst_case(limits, 4)


def test_split_refuses_a_task_with_no_limit():
    with pytest.raises(ValueError, match="no agent limit for t/unknown"):
        split(["t/a", "t/unknown"], {"t/a": 15.0}, 4)


def test_split_refuses_a_task_too_long_for_any_shard():
    with pytest.raises(ValueError, match="over"):
        split(["t/huge"], {"t/huge": float(BUDGET_MINUTES)}, 4)


def test_shards_of_refuses_more_trials_at_once_than_the_runner_has_cores():
    with pytest.raises(ValueError, match="slots must be 1 to 4"):
        shards_of("compare", MAX_SLOTS + 1)


def test_split_is_the_same_on_every_call():
    assert shards_of("compare", 4) == shards_of("compare", 4)


def test_the_cli_prints_the_matrix_and_each_shards_flags(capsys):
    assert shards_main(["compare", "4"]) == 0
    numbers = json.loads(capsys.readouterr().out)
    assert numbers == list(range(len(shards_of("compare", 4))))
    assert shards_main(["compare", "4", "0"]) == 0
    assert capsys.readouterr().out.split() == include_flags(shards_of("compare", 4)[0])
    assert shards_main(["compare", "4", str(len(numbers))]) == 2


def test_an_unsplit_set_prints_one_shard_with_the_whole_set(capsys):
    assert shards_main(["dev", "2"]) == 0
    assert json.loads(capsys.readouterr().out) == [0]
    assert shards_main(["dev", "2", "0"]) == 0
    assert capsys.readouterr().out.split() == include_flags(read_ids(SET_FILES["dev"]))


@pytest.mark.parametrize("slots", CONCURRENCIES)
def test_a_subset_of_a_split_set_is_split_too_and_fits_the_budget(slots):
    only = "crack-7z-hash install-windows-3.11 make-mips-interpreter train-fasttext rstan-to-pystan"
    limits = read_limits()
    shards = shards_of("compare", slots, only)
    flat = sorted(task for shard in shards for task in shard)
    assert flat == sorted(f"terminal-bench/{task}" for task in only.split())
    for shard in shards:
        assert worst_case([limits[task] for task in shard], slots) <= BUDGET_MINUTES


def test_the_cli_runs_only_the_named_tasks(capsys):
    only = ["--only", "crack-7z-hash,query-optimize"]
    assert shards_main(["compare", "4", *only]) == 0
    assert json.loads(capsys.readouterr().out) == [0]
    assert shards_main(["compare", "4", "0", *only]) == 0
    assert sorted(capsys.readouterr().out.split()[1::2]) == [
        "terminal-bench/crack-7z-hash",
        "terminal-bench/query-optimize",
    ]
    assert shards_main(["compare", "4", "--only", "nope"]) == 2
    assert "not in the compare set" in capsys.readouterr().err


def test_write_limits_reads_each_tasks_agent_limit_from_its_task_toml(tmp_path):
    for short, seconds in (("a", 900.0), ("b", 12000.0)):
        (tmp_path / short).mkdir()
        (tmp_path / short / "task.toml").write_text(
            f"[verifier]\ntimeout_sec = 60.0\n\n[agent]\ntimeout_sec = {seconds}\n"
        )
    text = write_limits(tmp_path, ["terminal-bench/a", "terminal-bench/b"])
    path = tmp_path / "limits.txt"
    path.write_text(text)
    assert text.splitlines()[-2:] == ["terminal-bench/a 900", "terminal-bench/b 12000"]
    assert read_limits(path) == {"terminal-bench/a": 15.0, "terminal-bench/b": 200.0}
