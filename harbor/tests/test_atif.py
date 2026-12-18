"""A Nap trial's events as an ATIF trajectory: nothing dropped, nothing added, no secret kept."""

from __future__ import annotations

import json
import re
from collections import Counter
from pathlib import Path

import pytest

from nap_harbor.atif import (
    EVENT_PLACEMENT,
    REDACTED,
    REVIEW_ATTEMPTS_PER_CLAIM,
    build_trajectory,
    claim_reviews,
    read_events,
    redact,
    secrets_from_environment,
    write_trajectory,
)
from nap_harbor.trial import ATIF_FILENAME, RESULT_FILENAME, TRAJECTORY_FILENAME

REPO = Path(__file__).resolve().parents[2]
EVENTS_TS = REPO / "packages" / "shared" / "src" / "events.ts"
PORTS_REVIEWER_TS = REPO / "packages" / "shared" / "src" / "ports" / "reviewer.ts"
#: Every non-test source file of the agent package, since a turn's emits are split across files.
AGENT_SRC = REPO / "packages" / "agent" / "src"

USAGE = {"inputTokens": 100, "outputTokens": 10, "cacheWriteTokens": 0, "cacheReadTokens": 50}
REVIEW_USAGE = {"inputTokens": 40, "outputTokens": 4, "cacheWriteTokens": 0, "cacheReadTokens": 20}


def ev(seq: int, kind: str, turn: str = "t1", **payload) -> dict:
    return {
        "type": kind,
        "sessionId": "s1",
        "turnId": turn,
        "createdAt": f"2026-12-09T00:00:{seq:02d}.000Z",
        "seq": seq,
        "payload": payload,
    }


def reviewed_then_cut_off() -> tuple[list[dict], dict]:
    """A turn the review sends back, then a second turn the provider cuts off mid-command."""
    events = [
        ev(1, "user.message", text="Write /app/out.txt"),
        ev(2, "turn.started", source="user"),
        ev(
            3,
            "context.usage",
            inputTokens=10,
            source="estimated",
            budgetTokens=9,
            windowTokens=None,
        ),
        ev(4, "agent.thinking", text="**Plan**\n\nLook"),
        ev(5, "agent.thinking", text=" first."),
        ev(
            6, "context.usage", inputTokens=11, source="reported", budgetTokens=9, windowTokens=None
        ),
        # One response's two calls, in the order Nap records them: each runs and is answered
        # before the next call is written.
        ev(7, "tool.call", toolCallId="c1", toolName="run_command", input={"command": "ls"}),
        ev(8, "command.output", toolCallId="c1", stream="stdout", chunk="a\n"),
        ev(9, "tool.result", toolCallId="c1", toolName="run_command", ok=True, output="exit 0\na"),
        ev(10, "tool.call", toolCallId="c2", toolName="todo_write", input={"todos": []}),
        ev(11, "plan.updated", toolCallId="c2", items=[]),
        ev(12, "tool.result", toolCallId="c2", toolName="todo_write", ok=True, output="Plan set"),
        ev(
            13,
            "context.usage",
            inputTokens=12,
            source="estimated",
            budgetTokens=9,
            windowTokens=None,
        ),
        ev(14, "tool.call", toolCallId="c3", toolName="write_file", input={"path": "/app/out.txt"}),
        ev(15, "file.changed", path="/app/out.txt", changeType="created", diff="+x"),
        ev(16, "tool.result", toolCallId="c3", toolName="write_file", ok=False, output="denied"),
        ev(17, "system.notice", level="info", text="A third of the time has gone."),
        ev(18, "agent.message", text="Wrote "),
        ev(19, "agent.message", text="it."),
        ev(20, "turn.completed", usage=USAGE, durationMs=5, commitSha=None),
        ev(21, "user.message", turn="t2", text="A reviewer found problems."),
        ev(22, "turn.started", turn="t2", source="verification"),
        ev(23, "compaction.started", turn="t2", id="k1", trigger="automatic"),
        ev(
            24,
            "compaction.completed",
            turn="t2",
            id="k1",
            result={},
            usage=None,
            beforeTokens=900,
            afterTokens=100,
        ),  # fmt: skip
        ev(
            25,
            "tool.call",
            turn="t2",
            toolCallId="c4",
            toolName="run_command",
            input={"command": "make"},
        ),  # fmt: skip
        ev(26, "command.output", turn="t2", toolCallId="c4", stream="stderr", chunk="building"),
        ev(27, "turn.failed", turn="t2", reason="internal", message="Key limit exceeded."),
    ]
    result = {
        "status": "failed",
        "failure": {"reason": "internal", "message": "Key limit exceeded."},
        "model": "openai/gpt-6-luna",
        "requests": 4,
        "steps": 3,
        "usage": {
            "inputTokens": 140,
            "outputTokens": 14,
            "cacheWriteTokens": 7,
            "cacheReadTokens": 70,
        },
        "reviews": [
            {
                "status": "completed",
                "blocking": 1,
                "notes": 0,
                "failure": None,
                "steps": 2,
                "usage": REVIEW_USAGE,
                "sentBack": True,
                "findings": ["- out.txt is empty"],
                "wrote": [],
                "restored": False,
            }
        ],
        "unreviewed": None,
    }
    return events, result


def accounted(document: dict) -> tuple[Counter, str, str]:
    """Every event the document holds, by type, and the thinking and text it carries."""
    held: Counter = Counter()
    thinking = text = ""
    for step in document["steps"]:
        extra = step.get("extra") or {}
        if "nap_event" in extra:
            held[extra["nap_event"]["type"]] += 1
        held.update(e["type"] for e in extra.get("nap_events", []))
        held["tool.call"] += len(step.get("tool_calls") or [])
        for result in (step.get("observation") or {}).get("results", []):
            result_extra = result.get("extra") or {}
            held.update(e["type"] for e in result_extra.get("nap_events", []))
            if not result_extra.get("no_result_recorded"):
                held["tool.result"] += 1
        if step["source"] == "agent":
            thinking += step.get("reasoning_content", "")
            text += step["message"]
    return held, thinking, text


def assert_every_event_kept_once(events: list[dict], document: dict) -> None:
    recorded = Counter(
        e["type"] for e in events if e["type"] not in ("agent.thinking", "agent.message")
    )
    held, thinking, text = accounted(document)
    assert held == recorded
    assert thinking == "".join(
        e["payload"]["text"] for e in events if e["type"] == "agent.thinking"
    )
    assert text == "".join(e["payload"]["text"] for e in events if e["type"] == "agent.message")


class TestEventContract:
    def test_every_nap_event_type_has_a_deliberate_place(self):
        """A new event type must be placed on purpose, never fall through unnoticed."""
        declared = set(re.findall(r'^\s*event\("([a-z.]+)"', EVENTS_TS.read_text(), re.MULTILINE))

        assert declared, f"no event types found in {EVENTS_TS}"
        assert set(EVENT_PLACEMENT) == declared

    def test_context_usage_is_written_where_the_step_boundary_assumes(self):
        """Steps end at the usage before a request, counting one before and one after each
        (``_USAGES_PER_RESPONSE``), plus native compaction's. A new or removed emit fails here,
        so whoever changes it checks the boundary rule in ``_Builder.usage`` too."""
        emits = sum(
            path.read_text().count('type: "context.usage"')
            for path in AGENT_SRC.rglob("*.ts")
            # Tests and the published fakes (testing/) are not the agent's own emits.
            if not path.name.endswith(".test.ts")
            and "testing" not in path.relative_to(AGENT_SRC).parts
        )

        assert emits == 3, f"{AGENT_SRC} now writes context.usage {emits} times"

    def test_retries_a_claims_review_as_often_as_nap_does(self):
        found = re.search(r"REVIEW_ATTEMPTS_PER_CLAIM = (\d+);", PORTS_REVIEWER_TS.read_text())

        assert found, f"REVIEW_ATTEMPTS_PER_CLAIM not found in {PORTS_REVIEWER_TS}"
        assert int(found.group(1)) == REVIEW_ATTEMPTS_PER_CLAIM


class TestBuildTrajectory:
    def test_keeps_every_event_exactly_once(self):
        events, result = reviewed_then_cut_off()

        document = build_trajectory(events, result)

        assert document is not None
        assert_every_event_kept_once(events, document)

    def test_one_agent_step_per_model_response(self):
        events, result = reviewed_then_cut_off()

        steps = build_trajectory(events, result)["steps"]
        agent = [s for s in steps if s["source"] == "agent"]

        assert [s["step_id"] for s in steps] == list(range(1, len(steps) + 1))
        assert agent[0]["reasoning_content"] == "**Plan**\n\nLook first."
        assert [c["tool_call_id"] for c in agent[0]["tool_calls"]] == ["c1", "c2"]
        assert [r["source_call_id"] for r in agent[0]["observation"]["results"]] == ["c1", "c2"]
        assert agent[0]["observation"]["results"][0]["extra"]["nap_events"][0]["chunk"] == "a\n"
        assert [e["source"] for e in agent[0]["extra"]["nap_events"]] == ["estimated", "reported"]
        assert agent[1]["observation"]["results"][0]["extra"]["ok"] is False
        assert agent[1]["extra"]["nap_events"][1]["type"] == "file.changed"
        assert agent[2]["message"] == "Wrote it."

    def test_review_follows_the_turn_it_reviewed(self):
        events, result = reviewed_then_cut_off()

        steps = build_trajectory(events, result)["steps"]
        sources = [(s["source"], s["message"][:20]) for s in steps]
        review_at = next(i for i, s in enumerate(steps) if "nap_review" in s.get("extra", {}))

        assert steps[review_at - 1]["extra"]["nap_events"][-1]["type"] == "turn.completed"
        assert steps[review_at + 1]["message"] == "A reviewer found problems."
        assert steps[review_at]["message"].startswith("Review 1: completed. 1 blocking")
        assert "- out.txt is empty" in steps[review_at]["message"]
        assert steps[review_at]["extra"]["nap_review"] == result["reviews"][0], sources

    def test_a_cut_off_trial_shows_where_it_stopped(self):
        events, result = reviewed_then_cut_off()

        steps = build_trajectory(events, result)["steps"]
        unanswered = steps[-2]["observation"]["results"][0]

        assert steps[-1]["source"] == "system"
        assert steps[-1]["message"] == "The turn failed (internal): Key limit exceeded."
        assert unanswered["source_call_id"] == "c4"
        assert unanswered["content"] == "building"
        assert unanswered["extra"]["no_result_recorded"] is True

    def test_events_that_stop_mid_turn_say_so(self):
        events, result = reviewed_then_cut_off()

        steps = build_trajectory(events[:-1], result)["steps"]

        assert steps[-1]["message"].startswith("The recorded events stop here, mid-turn")

    def test_totals_are_nap_results_own(self):
        events, result = reviewed_then_cut_off()

        document = build_trajectory(events, result)

        assert document["agent"] == {
            "name": "nap",
            "version": "1.0.0",
            "model_name": "openai/gpt-6-luna",
        }
        assert document["final_metrics"] == {
            "total_steps": len(document["steps"]),
            "total_prompt_tokens": 140,
            "total_completion_tokens": 14,
            "total_cached_tokens": 70,
            "extra": {"total_cache_write_input_tokens": 7, "model_requests": 4, "model_steps": 3},
        }
        assert "total_cost_usd" not in document["final_metrics"]
        assert "reviews" not in document["extra"]["nap_result"]

    def test_says_why_the_last_turn_went_unreviewed(self):
        events, result = reviewed_then_cut_off()
        result["unreviewed"] = "too_late"

        steps = build_trajectory(events, result)["steps"]

        assert steps[-1]["message"] == "The last turn was not reviewed: too_late."

    def test_keeps_an_event_type_it_does_not_know(self):
        events, result = reviewed_then_cut_off()
        events.insert(5, ev(99, "something.new", detail=1))

        document = build_trajectory(events, result)

        assert_every_event_kept_once(events, document)

    def test_a_new_request_starts_a_new_step_even_with_only_thinking(self):
        usage = {"budgetTokens": 9, "windowTokens": None}
        events = [
            ev(1, "user.message", text="go"),
            ev(2, "context.usage", inputTokens=1, source="estimated", **usage),
            ev(3, "agent.thinking", text="one"),
            ev(4, "context.usage", inputTokens=2, source="reported", **usage),
            ev(5, "context.usage", inputTokens=3, source="estimated", **usage),
            ev(6, "agent.thinking", text="two"),
            ev(7, "context.usage", inputTokens=4, source="reported", **usage),
            ev(8, "turn.completed", usage=USAGE, durationMs=1, commitSha=None),
        ]

        document = build_trajectory(events, None)
        agent = [s for s in document["steps"] if s["source"] == "agent"]

        assert [s["reasoning_content"] for s in agent] == ["one", "two"]
        assert_every_event_kept_once(events, document)

    def test_a_notice_between_a_usage_and_its_response_leaves_them_together(self):
        usage = {"budgetTokens": 9, "windowTokens": None}
        events = [
            ev(1, "user.message", text="go"),
            ev(2, "context.usage", inputTokens=1, source="estimated", **usage),
            ev(3, "system.notice", level="info", text="A third of the time has gone."),
            ev(4, "context.usage", inputTokens=2, source="estimated", **usage),
            ev(5, "agent.thinking", text="1"),
            ev(6, "context.usage", inputTokens=3, source="reported", **usage),
            ev(7, "agent.thinking", text="2"),
            ev(8, "context.usage", inputTokens=4, source="reported", **usage),
            ev(9, "turn.completed", usage=USAGE, durationMs=1, commitSha=None),
        ]

        document = build_trajectory(events, None)
        agent = [s for s in document["steps"] if s["source"] == "agent"]

        assert [s["reasoning_content"] for s in agent] == ["1", "2"]
        assert_every_event_kept_once(events, document)

    def test_without_a_budget_text_after_a_result_is_a_new_response(self):
        events = [
            ev(1, "user.message", text="go"),
            ev(2, "tool.call", toolCallId="c1", toolName="run_command", input={}),
            ev(3, "tool.result", toolCallId="c1", toolName="run_command", ok=True, output="x"),
            ev(4, "agent.message", text="done"),
        ]

        agent = [s for s in build_trajectory(events, None)["steps"] if s["source"] == "agent"]

        assert [(len(s.get("tool_calls", [])), s["message"]) for s in agent] == [
            (1, ""),
            (0, "done"),
        ]

    def test_an_event_about_a_call_after_its_result_is_kept_on_it(self):
        events = [
            ev(1, "user.message", text="go"),
            ev(2, "tool.call", toolCallId="c1", toolName="run_command", input={}),
            ev(3, "tool.result", toolCallId="c1", toolName="run_command", ok=True, output="x"),
            ev(4, "command.output", toolCallId="c1", stream="stdout", chunk="late"),
        ]

        document = build_trajectory(events, None)
        result = document["steps"][1]["observation"]["results"][0]

        assert result["extra"]["nap_events"][0]["chunk"] == "late"
        assert_every_event_kept_once(events, document)

    def test_a_retried_review_stays_with_the_turn_it_reviewed(self):
        events, result = reviewed_then_cut_off()
        events[-1] = ev(27, "turn.completed", turn="t2", usage=USAGE, durationMs=5, commitSha=None)
        failed = {**result["reviews"][0], "status": "failed", "failure": "provider error",
                  "sentBack": False, "blocking": 0, "findings": []}  # fmt: skip
        passed = {**result["reviews"][0], "sentBack": False, "blocking": 0, "findings": []}
        result["reviews"] = [failed, result["reviews"][0], passed]

        steps = build_trajectory(events, result)["steps"]
        second_prompt = next(
            i for i, s in enumerate(steps) if s["message"] == "A reviewer found problems."
        )
        reviews_before = [s for s in steps[:second_prompt] if "nap_review" in s.get("extra", {})]

        assert [r["extra"]["nap_review"]["status"] for r in reviews_before] == [
            "failed",
            "completed",
        ]
        assert reviews_before[-1]["extra"]["nap_review"]["sentBack"] is True
        assert "nap_review" in steps[-1]["extra"]
        assert steps[-1]["message"].startswith("Review 3: completed")

    def test_groups_attempts_by_the_claim_they_reviewed(self):
        failed = {"status": "failed", "failure": "x", "sentBack": False}
        decided = {"status": "completed", "failure": None, "sentBack": False}
        sent_back = {"status": "failed", "failure": "x", "sentBack": True}

        assert claim_reviews([failed, sent_back, decided]) == [[failed, sent_back], [decided]]
        assert claim_reviews([failed, failed, decided]) == [[failed, failed], [decided]]
        assert claim_reviews([failed]) == [[failed]]

    def test_nothing_recorded_is_no_trajectory(self):
        assert build_trajectory([], None) is None


class TestRedaction:
    def test_removes_credentials_and_keeps_task_fixtures(self):
        key = "sk-or-v1-" + "a1" * 20
        text = (
            f"auth {key} url https://openrouter.ai/workspaces/default/keys/{'ab' * 20} "
            f"env SECRET-VALUE-123 fixture ghp_aBcDeFgHiJ"
        )

        cleaned, count = redact({"a": [text]}, secrets=["SECRET-VALUE-123"])

        assert cleaned["a"][0] == (
            f"auth {REDACTED} url https://openrouter.ai/workspaces/default/keys/{REDACTED} "
            f"env {REDACTED} fixture ghp_aBcDeFgHiJ"
        )
        assert count == 3

    def test_secrets_are_the_values_of_secret_named_variables(self):
        environ = {"OPENROUTER_API_KEY": "x" * 20, "GITHUB_TOKEN": "short", "PATH": "/usr/bin" * 3}

        assert secrets_from_environment(environ) == ["x" * 20]


def write_trial(agent_dir: Path) -> None:
    """The fixture trial on disk, as the entrypoint leaves it, with a key in its prompt."""
    events, result = reviewed_then_cut_off()
    events[0]["payload"]["text"] = "token sk-ant-" + "Z" * 30
    agent_dir.mkdir(parents=True, exist_ok=True)
    (agent_dir / TRAJECTORY_FILENAME).write_text("".join(json.dumps(e) + "\n" for e in events))
    (agent_dir / RESULT_FILENAME).write_text(json.dumps(result))


class TestWriteTrajectory:
    def test_writes_the_validated_redacted_document_beside_the_events(self, tmp_path: Path):
        write_trial(tmp_path)
        seen: list[dict] = []

        path = write_trajectory(tmp_path, seen.append)

        assert path == tmp_path / ATIF_FILENAME
        written = json.loads(path.read_text())
        assert written == seen[0]
        assert written["steps"][0]["message"] == f"token {REDACTED}"
        assert written["extra"]["redactions"] == 2  # the message, and its event in extra

    def test_writes_nothing_the_validator_refuses(self, tmp_path: Path):
        write_trial(tmp_path)

        def refuse(_: dict) -> None:
            raise ValueError("not ATIF")

        with pytest.raises(ValueError):
            write_trajectory(tmp_path, refuse)
        assert not (tmp_path / ATIF_FILENAME).exists()

    def test_reads_an_event_holding_a_character_splitlines_would_break_on(self, tmp_path: Path):
        event = ev(1, "tool.result", toolCallId="c1", toolName="read_file", ok=True,
                   output="jpeg \u0085 bytes \u2028 here")  # fmt: skip
        (tmp_path / TRAJECTORY_FILENAME).write_text(
            json.dumps(event, ensure_ascii=False) + "\n" + '{"torn":'
        )

        assert read_events(tmp_path) == [event]

    def test_a_trial_with_no_events_gets_no_file(self, tmp_path: Path):
        assert write_trajectory(tmp_path, lambda _: None) is None
        assert not (tmp_path / ATIF_FILENAME).exists()


class TestHarborReadsIt:
    """Harbor's own ATIF model is the judge of the file; skipped where Harbor is not installed."""

    def test_harbor_accepts_the_document(self):
        trajectories = pytest.importorskip("harbor.models.trajectories")
        events, result = reviewed_then_cut_off()

        trajectory = trajectories.Trajectory.model_validate(build_trajectory(events, result))

        assert trajectory.steps[-1].source == "system"

    def test_the_converter_backfills_a_job_directory(self, tmp_path: Path, capsys):
        pytest.importorskip("harbor.models.trajectories")
        from nap_harbor.atif import main

        agent_dir = tmp_path / "job" / "task__abc" / "agent"
        write_trial(agent_dir)

        assert main([str(tmp_path / "job")]) == 0
        assert (agent_dir / ATIF_FILENAME).exists()
        assert main([str(tmp_path / "job")]) == 0
        assert "already there" in capsys.readouterr().out
