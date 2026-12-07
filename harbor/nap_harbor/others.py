"""Harbor's Codex CLI and Claude Code adapters, set up on a task machine whose apt works.

Each ``setup`` starts with ``nap_harbor/apt.py``'s repair, as Nap's agent's does, and is otherwise
Harbor's own. It is ``setup`` rather than ``install`` because Harbor skips ``install`` under
``skip_install``, and the repair is for the verifier as much as for the install. ``name()`` is
still ``codex`` and ``claude-code``, which is what the reports read.
"""

from __future__ import annotations

from harbor.agents.installed.claude_code import ClaudeCode
from harbor.agents.installed.codex import Codex
from harbor.environments.base import BaseEnvironment

from nap_harbor.apt import repair_retired_debian


class CodexAgent(Codex):
    """Harbor's ``codex`` adapter, set up after the apt repair."""

    async def setup(self, environment: BaseEnvironment) -> None:
        await repair_retired_debian(environment)
        await super().setup(environment)


class ClaudeCodeAgent(ClaudeCode):
    """Harbor's ``claude-code`` adapter, set up after the apt repair."""

    async def setup(self, environment: BaseEnvironment) -> None:
        await repair_retired_debian(environment)
        await super().setup(environment)
