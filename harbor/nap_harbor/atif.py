"""A Nap trial's recorded events as an ATIF trajectory, the transcript Harbor Hub shows for a trial.

Harbor uploads ``<trial>/agent/trajectory.json`` as the trial's trajectory when the file exists
(``harbor/upload/uploader.py``), and the Hub renders it step by step; without it a Nap trial shows
only metadata and a raw archive. Nap's own record of a trial is ``trajectory.jsonl`` (its event
stream) and ``nap-result.json`` (the outcome, the totals and the reviews), so this module derives
the ATIF file from those two and nothing else: no figure is computed that the record does not hold.

Standard library only, like ``trial.py``. The file is checked against Harbor's own ATIF models
(``harbor.models.trajectories.Trajectory``) by whoever writes it: ``agent.py`` after a trial, and
``python -m nap_harbor.atif`` for a job already run.

How each event is placed (``EVENT_PLACEMENT``; ``tests/test_atif.py`` fails when an event type in
``packages/shared/src/events.ts`` has no entry here):

- ``user``: its own user step. ``user.message`` is the prompt, including a reviewer's send-back,
  which Nap gives the agent as its next prompt; ``steer.applied`` is a message read mid-turn.
- ``agent``: thinking, text and tool calls, grouped into one agent step per model response, as
  Harbor's own adapters do. Thinking and text arrive as deltas and are joined. A response's calls
  run one after another, each answered before the next is recorded, so a result does not end the
  response; the ``context.usage`` written before the next model request does (``_Builder``).
- ``result``: ``tool.result`` becomes the observation of the step that made the call.
- ``system``: its own system step, because a reader of the transcript needs to see it: a notice
  the agent was shown, a compaction, and a turn that failed, which is where a trial cut off by the
  provider or by Harbor's timeout shows it stopped.
- ``call_extra``: an event about one tool call (its streamed output, the plan it set) goes in the
  ``extra`` of that call's observation result, under ``nap_events``.
- ``step_extra``: anything else goes in the ``extra`` of the step it happened during, under
  ``nap_events``. ``context.usage`` is the exception: a request writes one before it and one after
  it, and both go with the step that request produced.

Reviews have no events (the reviewer's turn is not in the stream); each attempt is a system step
from ``nap-result.json``, placed after the turn whose claim of done it reviewed. Totals in
``final_metrics`` are ``nap-result.json``'s, which include the reviews' tokens, as Harbor's own
figures for the trial do.
"""

from __future__ import annotations

import argparse
import itertools
import json
import os
import re
import sys
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any

from nap_harbor.trial import (
    AGENT_NAME,
    AGENT_VERSION,
    ATIF_FILENAME,
    TRAJECTORY_FILENAME,
    read_result,
)

#: The newest ATIF the Harbor this package pins can read; Codex's adapter writes v1.7 too.
SCHEMA_VERSION = "ATIF-v1.7"

#: Where each of Nap's event types goes. See the module docstring.
EVENT_PLACEMENT: dict[str, str] = {
    "user.message": "user",
    "steer.applied": "user",
    "agent.thinking": "agent",
    "agent.message": "agent",
    "tool.call": "agent",
    "tool.result": "result",
    "system.notice": "system",
    "turn.failed": "system",
    "compaction.started": "system",
    "compaction.completed": "system",
    "compaction.failed": "system",
    "command.output": "call_extra",
    "plan.updated": "call_extra",
    "plan.proposed": "call_extra",
    "agent.question": "call_extra",
    "subagent.started": "call_extra",
    "skill.loaded": "call_extra",
    "computer.screenshot": "call_extra",
    "computer.status": "call_extra",
    "context.usage": "step_extra",
    "turn.started": "step_extra",
    "turn.completed": "step_extra",
    "file.changed": "step_extra",
    "steer.received": "step_extra",
    "steer.dropped": "step_extra",
    "subagent.completed": "step_extra",
    "skills.discovered": "step_extra",
    "test.started": "step_extra",
    "test.recording": "step_extra",
    "test.annotation": "step_extra",
    "test.completed": "step_extra",
    "preview.ready": "step_extra",
    "preview.stopped": "step_extra",
    "project.renamed": "step_extra",
    "job.started": "step_extra",
    "job.checkpointed": "step_extra",
    "job.completed": "step_extra",
    "verification.started": "step_extra",
    "verification.completed": "step_extra",
    "review.completed": "step_extra",
}

#: Credentials a trajectory must never carry: the model provider's and the sandbox's key shapes,
#: and the key's own page on OpenRouter, which a spent-limit error quotes. Task fixtures that only
#: look like tokens (a task about scrubbing a fake ``ghp_`` from a repo) are the task, and stay.
SECRET_PATTERNS = (
    re.compile(r"sk-(?:or-v1|ant|proj)-[A-Za-z0-9_-]{16,}"),
    re.compile(r"\bsk-[A-Za-z0-9]{40,}"),
    re.compile(r"\be2b_[A-Za-z0-9]{16,}"),
    re.compile(r"(?<=/keys/)[0-9a-f]{32,}"),
)
REDACTED = "[redacted]"
#: Environment variables whose values are secrets of the process writing the file.
_SECRET_ENV = re.compile(r"(KEY|TOKEN|SECRET|PASSWORD)$")
_MIN_SECRET_LENGTH = 12

NOTES = (
    "Converted from Nap's event stream (trajectory.jsonl) and nap-result.json by "
    "nap_harbor/atif.py. One agent step per model response. A user step whose turn started from "
    "'verification' is a reviewer sending the agent back. Review attempts are system steps after "
    "the turn they reviewed. Nap events with no ATIF field are kept under extra.nap_events. "
    "final_metrics are nap-result.json's totals, which include the reviews' tokens; Nap records no "
    "dollar cost per trial, so none is given."
)


#: How many times Nap reviews one claim of done before giving up on it, as ``ports/reviewer.ts``'s
#: ``REVIEW_ATTEMPTS_PER_CLAIM``; ``tests/test_atif.py`` fails when the two differ.
REVIEW_ATTEMPTS_PER_CLAIM = 2

#: A model request writes one ``context.usage`` before it (``packages/agent/src/turn-context.ts``)
#: and, usually, one after it (``turn.ts``), when the turn has a context budget; a third is the next
#: request's. Compaction's is in ``turn-context.ts`` too.
_USAGES_PER_RESPONSE = 2


def _note(step: dict[str, Any], *entries: dict[str, Any]) -> None:
    """Keep events with no ATIF field on ``step``, under ``extra.nap_events``."""
    step.setdefault("extra", {}).setdefault("nap_events", []).extend(entries)


def _observe(step: dict[str, Any], result: dict[str, Any]) -> None:
    step.setdefault("observation", {"results": []})["results"].append(result)


class _Builder:
    def __init__(self) -> None:
        self.steps: list[dict[str, Any]] = []
        self.call_step: dict[str, dict[str, Any]] = {}
        self.call_result: dict[str, dict[str, Any]] = {}
        self.call_extras: dict[str, list[dict[str, Any]]] = {}
        # Events that belong to a step not made yet: the usage written before a model request,
        # and anything recorded before the first step.
        self.pending_extra: list[dict[str, Any]] = []
        # The agent step still taking one model response: its thinking and text, then its tool
        # calls, which Nap runs one after another, each answered before the next is recorded.
        self.open_agent: dict[str, Any] | None = None

    @property
    def open_answered(self) -> bool:
        return self.open_agent is not None and "observation" in self.open_agent

    @property
    def open_usages(self) -> int:
        if self.open_agent is None:
            return 0
        held = (self.open_agent.get("extra") or {}).get("nap_events", [])
        return sum(1 for e in held if e.get("type") == "context.usage")

    def add(
        self, source: str, timestamp: str | None, message: str, **fields: Any
    ) -> dict[str, Any]:
        """A new step, taking what was waiting for one."""
        step = {"source": source, "timestamp": timestamp, "message": message, **fields}
        if self.pending_extra:
            _note(step, *self.pending_extra)
            self.pending_extra = []
        self.steps.append(step)
        self.open_agent = step if source == "agent" else None
        return step

    def notice(self, timestamp: str | None, message: str, **fields: Any) -> None:
        """A notice: Nap writes it between a request's usage and that request, so when a usage is
        waiting, the response after the notice still takes it."""
        if not self.pending_extra:
            self.add("system", timestamp, message, **fields)
            return
        self.steps.append(
            {"source": "system", "timestamp": timestamp, "message": message, **fields}
        )

    def agent_step(self, timestamp: str | None, *, text: bool) -> dict[str, Any]:
        """The step this response's event belongs to, opening one when a new response began.

        Text after a tool result is a new response: a model's thinking and text stream before its
        calls run. That is the only boundary a turn without a context budget records.
        """
        if self.open_agent is None or (text and self.open_answered):
            return self.add("agent", timestamp, "")
        return self.open_agent

    def usage(self, entry: dict[str, Any]) -> None:
        in_response = not self.open_answered and self.open_usages < _USAGES_PER_RESPONSE
        if self.open_agent is not None and in_response:
            _note(self.open_agent, entry)
            return
        # The usage before the next request: the response in hand is over. Its calls answered is
        # enough to know, as a request can end without writing the usage after it.
        self.open_agent = None
        self.pending_extra.append(entry)

    def call(self, step: dict[str, Any], payload: dict[str, Any]) -> None:
        arguments = payload.get("input")
        step.setdefault("tool_calls", []).append(
            {
                "tool_call_id": payload["toolCallId"],
                "function_name": payload["toolName"],
                "arguments": arguments if isinstance(arguments, dict) else {"input": arguments},
            }
        )
        self.call_step[payload["toolCallId"]] = step

    def result(self, event: dict[str, Any]) -> None:
        payload = event.get("payload") or {}
        call_id = payload.get("toolCallId")
        entry: dict[str, Any] = {
            "content": payload.get("output"),
            "extra": {"ok": payload.get("ok")},
        }
        if call_id in self.call_extras:
            entry["extra"]["nap_events"] = self.call_extras.pop(call_id)
        step = self.call_step.get(call_id)
        if step is None:
            # A result for a call the stream never recorded: kept, but not linked to one.
            message = f"A result for a tool call that was not recorded ({call_id})."
            self.add("system", event.get("createdAt"), message, observation={"results": [entry]})
            return
        entry["source_call_id"] = call_id
        _observe(step, entry)
        self.call_result[call_id] = entry

    def call_extra(self, call_id: str, entry: dict[str, Any]) -> None:
        answered = self.call_result.get(call_id)
        if answered is not None:
            _note(answered, entry)
        else:
            self.call_extras.setdefault(call_id, []).append(entry)

    def extra_on_last(self, *entries: dict[str, Any]) -> None:
        if self.steps:
            _note(self.steps[-1], *entries)
        else:
            self.pending_extra.extend(entries)


def _entry(event: dict[str, Any]) -> dict[str, Any]:
    return {"type": event.get("type"), "at": event.get("createdAt"), **(event.get("payload") or {})}


def _system_message(event_type: str, payload: dict[str, Any]) -> str:
    if event_type == "system.notice":
        return str(payload.get("text", ""))
    if event_type == "turn.failed":
        return f"The turn failed ({payload.get('reason')}): {payload.get('message', '')}"
    if event_type == "compaction.started":
        return f"Compacting the context ({payload.get('trigger')})."
    if event_type == "compaction.completed":
        before, after = payload.get("beforeTokens"), payload.get("afterTokens")
        return f"Context compacted: {before} tokens before, {after} after."
    if event_type == "compaction.failed":
        return f"Compaction failed: {payload.get('message', '')}"
    return event_type


def _decides(review: dict[str, Any]) -> bool:
    """Whether one attempt settled its claim, as ``reviewDecided`` in ``review-round.ts`` decides.

    A copy of that rule with no test tying the two together (only the attempt count has one):
    ``nap-result.json`` does not record which claim an attempt reviewed. Change both at once.
    """
    return bool(review.get("sentBack")) or (
        review.get("status") == "completed" and review.get("failure") is None
    )


def claim_reviews(reviews: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """The reviews grouped by the claim of done they reviewed, in order.

    Nap tries a claim's review again when an attempt neither finished cleanly nor proved a
    problem, up to ``REVIEW_ATTEMPTS_PER_CLAIM`` attempts, and records every attempt.
    """
    claims: list[list[dict[str, Any]]] = []
    current: list[dict[str, Any]] = []
    for review in reviews:
        current.append(review)
        if _decides(review) or len(current) == REVIEW_ATTEMPTS_PER_CLAIM:
            claims.append(current)
            current = []
    if current:
        claims.append(current)
    return claims


def _review_message(number: int, review: dict[str, Any]) -> str:
    sent_back = "yes" if review.get("sentBack") else "no"
    lines = [
        f"Review {number}: {review.get('status')}. {review.get('blocking')} blocking finding(s), "
        f"{review.get('notes')} note(s). Sent back for more work: {sent_back}."
    ]
    if review.get("failure"):
        lines.append(f"Failure: {json.dumps(review['failure'])}")
    lines.extend(str(finding) for finding in review.get("findings") or [])
    return "\n\n".join(lines)


def build_trajectory(events: list[dict[str, Any]], result: dict[str, Any] | None) -> dict | None:
    """The ATIF document for one trial, or ``None`` when it recorded no events at all.

    Unknown event types are kept like ``step_extra`` ones, so a newer Nap's events are never lost
    by an older converter; the contract test is what makes a new type get a deliberate place.
    """
    if not events:
        return None
    recorded = result or {}
    b = _Builder()
    # Each turn but the first exists because a review sent the agent back, so the n-th claim's
    # reviews follow the n-th turn's end.
    claims = claim_reviews(list(recorded.get("reviews") or []))
    review_numbers = itertools.count(1)
    turn_ends = 0
    turn_open = False

    def show_reviews(claim: list[dict[str, Any]]) -> None:
        for review in claim:
            message = _review_message(next(review_numbers), review)
            b.add("system", None, message, extra={"nap_review": review})

    for event in events:
        kind = event.get("type", "")
        payload = event.get("payload") or {}
        at = event.get("createdAt")
        placement = EVENT_PLACEMENT.get(kind, "step_extra")

        if placement == "user":
            b.add("user", at, str(payload.get("text", "")), extra={"nap_event": _entry(event)})
        elif placement == "agent":
            step = b.agent_step(at, text=kind != "tool.call")
            if kind == "agent.thinking":
                step["reasoning_content"] = step.get("reasoning_content", "") + payload["text"]
            elif kind == "agent.message":
                step["message"] += payload["text"]
            else:
                b.call(step, payload)
        elif placement == "result":
            b.result(event)
        elif kind == "system.notice":
            b.notice(at, _system_message(kind, payload), extra={"nap_event": _entry(event)})
        elif placement == "system":
            b.add("system", at, _system_message(kind, payload), extra={"nap_event": _entry(event)})
        elif placement == "call_extra" and payload.get("toolCallId") in b.call_step:
            b.call_extra(payload["toolCallId"], _entry(event))
        elif kind == "context.usage":
            b.usage(_entry(event))
        else:
            b.extra_on_last(_entry(event))

        if kind == "turn.started":
            turn_open = True
        if kind in ("turn.completed", "turn.failed"):
            turn_open = False
            if turn_ends < len(claims):
                show_reviews(claims[turn_ends])
            turn_ends += 1

    # A tool call whose result never arrived: the trial stopped while it ran. What it streamed
    # is its output so far.
    for call_id, step in b.call_step.items():
        if call_id in b.call_result:
            continue
        streamed = b.call_extras.pop(call_id, [])
        output = "".join(e.get("chunk", "") for e in streamed if e.get("type") == "command.output")
        _observe(
            step,
            {
                "source_call_id": call_id,
                "content": output or None,
                "extra": {"no_result_recorded": True, "nap_events": streamed},
            },
        )

    for claim in claims[turn_ends:]:
        show_reviews(claim)
    if turn_open:
        b.add(
            "system",
            None,
            "The recorded events stop here, mid-turn: "
            "no turn.completed or turn.failed was written.",
        )
    unreviewed = recorded.get("unreviewed")
    if unreviewed:
        b.add("system", None, f"The last turn was not reviewed: {unreviewed}.")
    if not b.steps:
        return None
    pending, b.pending_extra = b.pending_extra, []
    if pending:
        b.extra_on_last(*pending)

    steps = [
        {"step_id": index, **{k: v for k, v in step.items() if v is not None}}
        for index, step in enumerate(b.steps, start=1)
    ]

    usage = recorded.get("usage") or {}
    final_metrics: dict[str, Any] = {"total_steps": len(steps)}
    for field, key in (
        ("total_prompt_tokens", "inputTokens"),
        ("total_completion_tokens", "outputTokens"),
        ("total_cached_tokens", "cacheReadTokens"),
    ):
        if key in usage:
            final_metrics[field] = usage[key]
    metrics_extra = {
        name: value
        for name, value in (
            ("total_cache_write_input_tokens", usage.get("cacheWriteTokens")),
            ("model_requests", recorded.get("requests")),
            ("model_steps", recorded.get("steps")),
        )
        if value is not None
    }
    if metrics_extra:
        final_metrics["extra"] = metrics_extra

    agent: dict[str, Any] = {"name": AGENT_NAME, "version": AGENT_VERSION}
    if recorded.get("model"):
        agent["model_name"] = recorded["model"]
    document: dict[str, Any] = {
        "schema_version": SCHEMA_VERSION,
        "session_id": events[0].get("sessionId"),
        "agent": agent,
        "steps": steps,
        "notes": NOTES,
        "final_metrics": final_metrics,
    }
    if result is not None:
        document["extra"] = {"nap_result": {k: v for k, v in result.items() if k != "reviews"}}
    return {k: v for k, v in document.items() if v is not None}


def secrets_from_environment(environ: dict[str, str] | None = None) -> list[str]:
    """The values of this process's secret-named variables, long enough to be a credential."""
    source = os.environ if environ is None else environ
    return [v for k, v in source.items() if _SECRET_ENV.search(k) and len(v) >= _MIN_SECRET_LENGTH]


def redact(value: Any, secrets: Iterable[str] = ()) -> tuple[Any, int]:
    """``value`` with every credential replaced, and how many were."""
    known = sorted(set(secrets), key=len, reverse=True)
    count = 0

    def scrub(text: str) -> str:
        nonlocal count
        for secret in known:
            count += text.count(secret)
            text = text.replace(secret, REDACTED)
        for pattern in SECRET_PATTERNS:
            text, n = pattern.subn(REDACTED, text)
            count += n
        return text

    def walk(node: Any) -> Any:
        if isinstance(node, str):
            return scrub(node)
        if isinstance(node, dict):
            return {key: walk(item) for key, item in node.items()}
        if isinstance(node, list):
            return [walk(item) for item in node]
        return node

    return walk(value), count


def read_events(agent_dir: Path) -> list[dict[str, Any]]:
    """Every event the trial recorded, in the order written; a line that is not JSON is skipped."""
    path = agent_dir / TRAJECTORY_FILENAME
    if not path.exists():
        return []
    events = []
    # Split on newlines alone: JSON strings may hold U+0085 or U+2028 raw, which ``splitlines``
    # would also break on, losing a whole event.
    for line in path.read_text().split("\n"):
        if not line.strip():
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(event, dict):
            events.append(event)
    return events


def write_trajectory(
    agent_dir: Path,
    validate: Callable[[dict[str, Any]], object],
    secrets: Iterable[str] = (),
) -> Path | None:
    """Write ``agent_dir``'s ATIF trajectory after ``validate`` accepts it; ``None`` if no events.

    ``validate`` raises on a document Harbor would not read; nothing is written then.
    """
    document = build_trajectory(read_events(agent_dir), read_result(agent_dir))
    if document is None:
        return None
    document, redactions = redact(document, secrets)
    if redactions:
        document.setdefault("extra", {})["redactions"] = redactions
    validate(document)
    path = agent_dir / ATIF_FILENAME
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(document, indent=2, ensure_ascii=False) + "\n")
    tmp.replace(path)
    return path


def harbor_validator() -> Callable[[dict[str, Any]], object]:
    """Harbor's own ATIF model, as a validator. Needs Harbor installed."""
    from harbor.models.trajectories import Trajectory

    return Trajectory.model_validate


def agent_dirs(roots: Iterable[Path]) -> list[Path]:
    """Every trial's agent directory under ``roots``: a job, a trial, or an agent directory."""
    found: set[Path] = set()
    for root in roots:
        found.update(p.parent for p in root.rglob(TRAJECTORY_FILENAME) if p.parent.name == "agent")
    return sorted(found)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m nap_harbor.atif",
        description="Write agent/trajectory.json (ATIF) for every Nap trial under a job directory.",
    )
    parser.add_argument("paths", nargs="+", type=Path, help="job, trial or agent directories")
    parser.add_argument(
        "--overwrite", action="store_true", help="replace a trajectory.json already there"
    )
    args = parser.parse_args(argv)
    try:
        validate = harbor_validator()
    except ImportError:
        print("Harbor is not installed: run with `uv run --extra harbor`.", file=sys.stderr)
        return 2

    dirs = agent_dirs(args.paths)
    if not dirs:
        print("No Nap trials (agent/trajectory.jsonl) found.", file=sys.stderr)
        return 1
    secrets = secrets_from_environment()
    failed = 0
    for agent_dir in dirs:
        label = agent_dir.parent.name
        if (agent_dir / ATIF_FILENAME).exists() and not args.overwrite:
            print(f"skip  {label}: {ATIF_FILENAME} already there (--overwrite replaces it)")
            continue
        try:
            path = write_trajectory(agent_dir, validate, secrets)
        except Exception as error:  # one bad trial must not stop the job
            failed += 1
            print(f"FAIL  {label}: {error}", file=sys.stderr)
            continue
        if path is None:
            print(f"skip  {label}: no events recorded")
        else:
            steps = len(json.loads(path.read_text())["steps"])
            print(f"wrote {label}: {steps} steps")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
