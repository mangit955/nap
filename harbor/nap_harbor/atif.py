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
  Harbor's own adapters do. Thinking and text arrive as deltas and are joined.
- ``result``: ``tool.result`` becomes the observation of the step that made the call.
- ``system``: its own system step, because a reader of the transcript needs to see it: a notice
  the agent was shown, a compaction, and a turn that failed, which is where a trial cut off by the
  provider or by Harbor's timeout shows it stopped.
- ``call_extra``: an event about one tool call (its streamed output, the plan it set) goes in the
  ``extra`` of that call's observation result, under ``nap_events``.
- ``step_extra``: anything else goes in the ``extra`` of the step it happened during, under
  ``nap_events``. ``context.usage`` is the exception: it is written just before a model request,
  so it goes with the step that request produced.

Reviews have no events (the reviewer's turn is not in the stream); each is a system step placed
after the turn it reviewed, from ``nap-result.json``. Totals in ``final_metrics`` are
``nap-result.json``'s, which include the reviews' tokens, as Harbor's own figures for the trial do.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any

from nap_harbor.trial import AGENT_NAME, AGENT_VERSION, TRAJECTORY_FILENAME, read_result

#: What Harbor reads as the trial's trajectory, beside Nap's own files in the agent directory.
ATIF_FILENAME = "trajectory.json"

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
    "'verification' is a reviewer sending the agent back. Review rounds are system steps after "
    "the turn they reviewed. Nap events with no ATIF field are kept under extra.nap_events. "
    "final_metrics are nap-result.json's totals, which include the reviews' tokens; Nap records no "
    "dollar cost per trial, so none is given."
)


class _Builder:
    def __init__(self) -> None:
        self.steps: list[dict[str, Any]] = []
        self.call_step: dict[str, dict[str, Any]] = {}
        self.call_extras: dict[str, list[dict[str, Any]]] = {}
        self.pending_usage: list[dict[str, Any]] = []
        # The agent step still taking a model response's thinking, text and calls; closed by a
        # tool result (the response is over) or by any other kind of step.
        self.open_agent: dict[str, Any] | None = None

    def add(self, source: str, timestamp: str | None, message: str, **fields: Any) -> dict:
        step = {"source": source, "timestamp": timestamp, "message": message, **fields}
        if self.pending_usage:
            step.setdefault("extra", {}).setdefault("nap_events", []).extend(self.pending_usage)
            self.pending_usage = []
        self.steps.append(step)
        self.open_agent = step if source == "agent" else None
        return step

    def agent_step(self, timestamp: str | None) -> dict[str, Any]:
        return self.open_agent or self.add("agent", timestamp, "")

    def extra_on_last(self, entry: dict[str, Any]) -> None:
        if not self.steps:
            self.pending_usage.append(entry)
            return
        self.steps[-1].setdefault("extra", {}).setdefault("nap_events", []).append(entry)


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
    return f"Compaction failed: {payload.get('message', '')}"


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
    b = _Builder()
    reviews = list((result or {}).get("reviews") or [])
    turn_ends = 0
    turn_open = False

    for event in events:
        kind = event.get("type", "")
        payload = event.get("payload") or {}
        at = event.get("createdAt")
        placement = EVENT_PLACEMENT.get(kind, "step_extra")

        if placement == "user":
            b.add("user", at, str(payload.get("text", "")), extra={"nap_event": _entry(event)})
        elif placement == "agent":
            step = b.agent_step(at)
            if kind == "agent.thinking":
                step["reasoning_content"] = step.get("reasoning_content", "") + payload["text"]
            elif kind == "agent.message":
                step["message"] += payload["text"]
            else:
                call_id = payload["toolCallId"]
                arguments = payload.get("input")
                step.setdefault("tool_calls", []).append(
                    {
                        "tool_call_id": call_id,
                        "function_name": payload["toolName"],
                        "arguments": arguments
                        if isinstance(arguments, dict)
                        else {"input": arguments},
                    }
                )
                b.call_step[call_id] = step
        elif placement == "result":
            call_id = payload.get("toolCallId")
            step = b.call_step.get(call_id)
            result_entry: dict[str, Any] = {"content": payload.get("output")}
            extra = {"ok": payload.get("ok")}
            if call_id in b.call_extras:
                extra["nap_events"] = b.call_extras.pop(call_id)
            result_entry["extra"] = extra
            if step is None:
                # A result for a call the stream never recorded: kept, but not linked to one.
                b.add("system", at, "", observation={"results": [result_entry]})
                continue
            result_entry["source_call_id"] = call_id
            step.setdefault("observation", {"results": []})["results"].append(result_entry)
            if step is b.open_agent:
                b.open_agent = None
        elif placement == "system":
            b.add("system", at, _system_message(kind, payload), extra={"nap_event": _entry(event)})
        elif placement == "call_extra" and payload.get("toolCallId") in b.call_step:
            b.call_extras.setdefault(payload["toolCallId"], []).append(_entry(event))
        elif kind == "context.usage":
            if b.open_agent is not None:
                b.extra_on_last(_entry(event))
            else:
                b.pending_usage.append(_entry(event))
        else:
            b.extra_on_last(_entry(event))

        if kind == "turn.started":
            turn_open = True
        if kind in ("turn.completed", "turn.failed"):
            turn_open = False
            if turn_ends < len(reviews):
                review = reviews[turn_ends]
                b.add(
                    "system",
                    None,
                    _review_message(turn_ends + 1, review),
                    extra={"nap_review": review},
                )
            turn_ends += 1

    # A tool call whose result never arrived: the trial stopped while it ran. What it streamed
    # is its output so far.
    for call_id, step in b.call_step.items():
        answered = {
            r.get("source_call_id") for r in (step.get("observation") or {}).get("results", [])
        }
        if call_id in answered:
            continue
        streamed = b.call_extras.pop(call_id, [])
        output = "".join(e.get("chunk", "") for e in streamed if e.get("type") == "command.output")
        step.setdefault("observation", {"results": []})["results"].append(
            {
                "source_call_id": call_id,
                "content": output or None,
                "extra": {"no_result_recorded": True, "nap_events": streamed},
            }
        )

    for number, review in enumerate(reviews[turn_ends:], start=turn_ends + 1):
        b.add("system", None, _review_message(number, review), extra={"nap_review": review})
    if turn_open:
        b.add(
            "system",
            None,
            "The recorded events stop here, mid-turn: no turn.completed or turn.failed was written.",
        )
    unreviewed = (result or {}).get("unreviewed")
    if unreviewed:
        b.add("system", None, f"The last turn was not reviewed: {unreviewed}.")
    if not b.steps:
        return None
    for entry in b.pending_usage:
        b.steps[-1].setdefault("extra", {}).setdefault("nap_events", []).append(entry)

    steps = []
    for index, step in enumerate(b.steps, start=1):
        steps.append({"step_id": index, **{k: v for k, v in step.items() if v is not None}})

    usage = (result or {}).get("usage") or {}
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
            ("model_requests", (result or {}).get("requests")),
            ("model_steps", (result or {}).get("steps")),
        )
        if value is not None
    }
    if metrics_extra:
        final_metrics["extra"] = metrics_extra

    agent: dict[str, Any] = {"name": AGENT_NAME, "version": AGENT_VERSION}
    if result and result.get("model"):
        agent["model_name"] = result["model"]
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
            if secret in text:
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
    """Every event the trial recorded, in the order it was written; a torn last line is skipped."""
    path = agent_dir / TRAJECTORY_FILENAME
    if not path.exists():
        return []
    events = []
    for line in path.read_text().splitlines():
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
        except Exception as error:  # noqa: BLE001 - one bad trial must not stop the job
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
