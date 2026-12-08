"""Harbor's Codex CLI and Claude Code adapters, set up on a task machine whose apt works.

Each ``setup`` starts with ``nap_harbor/apt.py``'s repair, as Nap's agent's does, and is otherwise
Harbor's own. It is ``setup`` rather than ``install`` because Harbor skips ``install`` under
``skip_install``, and the repair is for the verifier as much as for the install. ``name()`` is
still ``codex`` and ``claude-code``, which is what the reports read.

Each also runs with its built-in web search and fetch off, whatever the job passes: Terminal-Bench's
answers are published, and a Codex trial once passed a task by searching its way to the task's
README. Harbor's own ``disable_web_search`` option does it, which Codex's adapter turns into
``web_search = "disabled"`` in its config and ``-c web_search=disabled``, and Claude Code's into
``--disallowedTools WebSearch,WebFetch``. The network stays up, as some tasks need it, so an agent
can still fetch an answer with ``curl``; the reports flag that (harbor/README.md, "Comparing
agents").
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from harbor.agents.installed.claude_code import ClaudeCode
from harbor.agents.installed.codex import Codex
from harbor.environments.base import BaseEnvironment

from nap_harbor.apt import repair_retired_debian


def _without_web(kwargs: dict[str, Any] | None) -> dict[str, Any]:
    """The job's agent options with the built-in web tools off, even if it asked for them on."""
    return {**(kwargs or {}), "disable_web_search": True}


class CodexAgent(Codex):
    """Harbor's ``codex`` adapter, set up after the apt repair, without web search."""

    @classmethod
    def parse_options(
        cls, kwargs: dict[str, Any] | None = None, env: Mapping[str, str] | None = None
    ):
        # Every path to the options comes through here: the constructor, Harbor's preflight, and
        # its re-parse when a network policy toggles the web tools.
        return super().parse_options(_without_web(kwargs), env)

    async def setup(self, environment: BaseEnvironment) -> None:
        await repair_retired_debian(environment)
        await super().setup(environment)


class ClaudeCodeAgent(ClaudeCode):
    """Harbor's ``claude-code`` adapter, set up after the apt repair, without web search or fetch."""

    @classmethod
    def parse_options(
        cls, kwargs: dict[str, Any] | None = None, env: Mapping[str, str] | None = None
    ):
        return super().parse_options(_without_web(kwargs), env)

    async def setup(self, environment: BaseEnvironment) -> None:
        await repair_retired_debian(environment)
        await super().setup(environment)
