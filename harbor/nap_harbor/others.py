"""Harbor's Codex CLI and Claude Code adapters, run on a task machine whose apt works.

Each install starts with ``nap_harbor/apt.py``'s repair, as Nap's agent's setup does, and is
otherwise Harbor's own. ``name()`` is still ``codex`` and ``claude-code``, which is what the
reports read.
"""

from __future__ import annotations

from harbor.agents.installed.claude_code import ClaudeCode
from harbor.agents.installed.codex import Codex
from harbor.environments.base import BaseEnvironment

from nap_harbor.apt import repair_retired_debian


class CodexAgent(Codex):
    """Harbor's ``codex`` adapter, installed after the apt repair."""

    async def install(self, environment: BaseEnvironment) -> None:
        await repair_retired_debian(environment)
        await super().install(environment)


class ClaudeCodeAgent(ClaudeCode):
    """Harbor's ``claude-code`` adapter, installed after the apt repair."""

    async def install(self, environment: BaseEnvironment) -> None:
        await repair_retired_debian(environment)
        await super().install(environment)
