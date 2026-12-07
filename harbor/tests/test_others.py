"""Codex's and Claude Code's installs, run against a fake task machine.

Skips without Harbor. Drives each adapter's whole ``install`` rather than the one method
``nap_harbor/others.py`` overrides, so a Harbor that stops asking for Node through
``ensure_system_dependencies`` fails here instead of quietly bringing the 404 back.
"""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

pytest.importorskip("harbor.agents.installed.codex", reason="Harbor is not installed")

from harbor.agents.installed.claude_code import ClaudeCode  # noqa: E402
from harbor.agents.installed.codex import Codex  # noqa: E402
from harbor.environments.base import ExecResult  # noqa: E402

from nap_harbor.others import NEEDS_PACKAGED_NODE, ClaudeCodeAgent, CodexAgent  # noqa: E402


class FakeMachine:
    """Answers an adapter's install commands like a fresh image with nothing on it."""

    def __init__(self, *, musl: bool, manager: str):
        self.musl = musl
        self.manager = manager
        self.commands: list[str] = []

    async def exec(self, command: str, cwd=None, env=None, timeout_sec=None, user=None):
        self.commands.append(command)
        if command == NEEDS_PACKAGED_NODE:
            return ExecResult(return_code=0 if self.musl else 1)
        if "for manager in" in command:
            return ExecResult(return_code=0, stdout=self.manager)
        # Nothing is installed yet: no curl, no agent at the requested version. The install
        # commands end in a version check of their own, which succeeds.
        if command.startswith("command -v") or (
            "--version" in command and "install" not in command
        ):
            return ExecResult(return_code=1)
        return ExecResult(return_code=0, stdout="")

    def package_installs(self) -> list[str]:
        return [c for c in self.commands if "apt-get install" in c or "apk add" in c]


def install(agent_class, machine: FakeMachine, tmp_path: Path) -> list[str]:
    agent = agent_class(logs_dir=tmp_path, model_name="openrouter/openai/gpt-6-luna")
    asyncio.run(agent.install(machine))
    installs = machine.package_installs()
    assert len(installs) == 1, machine.commands
    return installs[0].split()


ADAPTERS = [(CodexAgent, Codex, "codex"), (ClaudeCodeAgent, ClaudeCode, "claude-code")]


@pytest.mark.parametrize(("ours", "harbors", "name"), ADAPTERS)
class TestNodeOnlyWhereUsed:
    def test_a_glibc_image_is_not_asked_for_packaged_node(self, ours, harbors, name, tmp_path):
        words = install(ours, FakeMachine(musl=False, manager="apt-get"), tmp_path)

        assert "curl" in words
        assert "nodejs" not in words
        assert "npm" not in words

    def test_harbors_own_adapter_asks_for_it(self, ours, harbors, name, tmp_path):
        # Why the subclass exists: if this starts failing, Harbor fixed it and the subclass can go.
        words = install(harbors, FakeMachine(musl=False, manager="apt-get"), tmp_path)

        assert "nodejs" in words

    def test_a_musl_image_still_gets_it(self, ours, harbors, name, tmp_path):
        words = install(ours, FakeMachine(musl=True, manager="apk"), tmp_path)

        assert "nodejs" in words
        assert "npm" in words

    def test_keeps_the_name_the_reports_read(self, ours, harbors, name, tmp_path):
        assert ours.name() == name
