"""A whole Harbor trial of Nap's agent, run by Harbor itself, on a scripted model: free and offline.

The other end-to-end test (``test_nap_entrypoint.py``) answers the entrypoint from a container
directly. This one goes through Harbor's own ``harbor trials start``, because two things can only
be seen from inside a real trial:

- the time limit. Harbor never hands it to an agent like Nap's, and ``agent.py`` reads it from
  Harbor's own call stack (``harbor_time_limit``). The task here sets one limit and the run a
  multiplier, so the number Nap records can only be right if it came from the trial: not the
  task's figure, and not a constant.
- a reviewed, uncapped turn on a task's machine, as a compare run makes one: the review's commands
  pass the task machine's guard, the review proves the claim of done false and sends the agent
  back, the agent goes on, the turn ends, and what the review wrote in the task's directory is gone
  before the verifier looks.

Needs Harbor installed, ``bun`` with the checkout installed, and Docker. Skipped without them,
unless ``NAP_HARBOR_TRIAL_E2E=required``, which CI sets in the run that installs Harbor.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from nap_harbor.atif import ATIF_FILENAME
from nap_harbor.trial import RESULT_FILENAME, TRAJECTORY_FILENAME, default_repo_root

REQUIRED = os.environ.get("NAP_HARBOR_TRIAL_E2E") == "required"

#: The task's own limit, and the run's multiplier on it: Harbor stops the agent at their product.
TASK_TIMEOUT_SEC = 400
MULTIPLIER = 1.5


def _missing() -> str | None:
    try:
        import harbor.trial.trial  # noqa: F401
    except ImportError:
        return "Harbor is not installed"
    if shutil.which("bun") is None:
        return "bun is not installed"
    if not (default_repo_root() / "node_modules").is_dir():
        return "the checkout has no node_modules; run bun install"
    if shutil.which("docker") is None:
        return "docker is not installed"
    if subprocess.run(["docker", "info"], capture_output=True, check=False).returncode != 0:
        return "docker is not running"
    return None


def _task(root: Path) -> Path:
    """A task with Terminal-Bench's shape: a Debian image working in ``/app``, and a verifier."""
    task = root / "nap-wiring"
    (task / "environment").mkdir(parents=True)
    (task / "tests").mkdir()
    (task / "task.toml").write_text(
        'schema_version = "1.4"\n\n[metadata]\n\n'
        "[verifier]\ntimeout_sec = 120.0\n\n"
        f"[agent]\ntimeout_sec = {TASK_TIMEOUT_SEC}.0\n\n"
        "[environment]\nbuild_timeout_sec = 600.0\n"
    )
    (task / "instruction.md").write_text("Write a marker file in /app.\n")
    (task / "environment" / "Dockerfile").write_text("FROM debian:bookworm-slim\nWORKDIR /app\n")
    # The verifier records what the task's directory holds when it is judged, for the test to read.
    (task / "tests" / "test.sh").write_text(
        "#!/bin/bash\nls -a /app > /logs/verifier/app-listing.txt\n"
        "echo 1 > /logs/verifier/reward.txt\n"
    )
    (task / "tests" / "test.sh").chmod(0o755)
    return task


@pytest.fixture
def trial_dir(tmp_path: Path) -> Path:
    missing = _missing()
    if missing is not None:
        if REQUIRED:
            pytest.fail(f"NAP_HARBOR_TRIAL_E2E=required, but {missing}")
        pytest.skip(missing)
    harbor = Path(sys.executable).parent / "harbor"
    completed = subprocess.run(
        [
            str(harbor),
            "trials",
            "start",
            "-p",
            str(_task(tmp_path)),
            "-a",
            "nap_harbor.agent:NapAgent",
            "--agent-timeout-multiplier",
            str(MULTIPLIER),
            "--trials-dir",
            str(tmp_path / "trials"),
            "--trial-name",
            "nap-wiring",
        ],
        env={**os.environ, "NAP_HARBOR_FLAGS": "--scripted --review --uncapped"},
        capture_output=True,
        text=True,
        timeout=900,
        check=False,
    )
    trial = tmp_path / "trials" / "nap-wiring"
    assert completed.returncode == 0, completed.stdout[-4000:] + completed.stderr[-4000:]
    return trial


def test_a_harbor_trial_tells_nap_its_limit_and_reviews_an_uncapped_turn(trial_dir: Path):
    agent = trial_dir / "agent"
    result = json.loads((agent / RESULT_FILENAME).read_text())

    # The limit Harbor stops the agent at, read from the trial: the task's 400 seconds times the
    # run's 1.5. A constant, or the task's own figure, would be some other number.
    assert result["timeLimitSeconds"] == TASK_TIMEOUT_SEC * MULTIPLIER

    # The first review proved the claim false and sent the agent back; it went on, wrote its fix,
    # and the second review let the claim stand, so the turn ended completed.
    assert result["status"] == "completed", result["failure"]
    reviews = result["reviews"]
    assert [review["sentBack"] for review in reviews] == [True, False]
    assert all(review["status"] == "completed" for review in reviews)
    assert all(review["failure"] is None for review in reviews)
    # The review's command wrote in the task's directory, and that was put back each time.
    assert all(review["wrote"] == ["./nap-review-scratch.txt"] for review in reviews)
    assert all(review["restored"] for review in reviews)
    # The reviewer's steps are its own, and its tokens are in the trial's, which is what is priced.
    assert result["steps"] == 5
    assert sum(review["steps"] for review in reviews) == 4
    assert result["usage"]["inputTokens"] == 1_000 + 1_100 + 1_500 + 1_600 + 2 * (500 + 600)

    events = [json.loads(line) for line in (agent / TRAJECTORY_FILENAME).read_text().splitlines()]
    prompts = [event["payload"]["text"] for event in events if event["type"] == "user.message"]
    assert len(prompts) == 2
    assert "A reviewer checked your work" in prompts[1]

    # The transcript Harbor uploads to the Hub: valid ATIF, both reviews in place, and the trial's
    # own figures untouched by it (no per-step metrics, so Harbor derives no model usage from it).
    from harbor.models.trajectories import Trajectory

    trajectory = Trajectory.model_validate_json((agent / ATIF_FILENAME).read_text())
    review_steps = [s for s in trajectory.steps if s.extra and "nap_review" in s.extra]
    assert [s.extra["nap_review"]["sentBack"] for s in review_steps] == [True, False]
    assert trajectory.final_metrics.total_prompt_tokens == result["usage"]["inputTokens"]
    trial_result = json.loads((trial_dir / "result.json").read_text())
    assert trial_result["agent_result"]["model_usage"] is None
    assert trial_result["agent_result"]["n_input_tokens"] == result["usage"]["inputTokens"]

    # What the verifier saw: both of the agent's files, and nothing the review wrote.
    listing = (trial_dir / "verifier" / "app-listing.txt").read_text().split()
    assert "nap-scripted.txt" in listing
    assert "nap-fixed.txt" in listing
    assert "nap-review-scratch.txt" not in listing
