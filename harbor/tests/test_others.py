"""Every agent's setup repairs a retired Debian's apt before it installs anything.

Skips without Harbor. Drives each adapter's whole ``setup`` against a fake task machine, so the
repair is shown to come before the first apt command, which is what makes it count, and to run
when Harbor skips the install too.
"""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

pytest.importorskip("harbor.agents.installed.codex", reason="Harbor is not installed")

from harbor.environments.base import ExecResult  # noqa: E402

from nap_harbor.agent import NapAgent  # noqa: E402
from nap_harbor.apt import repair_command  # noqa: E402
from nap_harbor.others import ClaudeCodeAgent, CodexAgent  # noqa: E402


class FakeMachine:
    """Answers an adapter's install commands like a fresh Debian image with nothing on it."""

    def __init__(self):
        self.commands: list[str] = []

    async def exec(self, command: str, cwd=None, env=None, timeout_sec=None, user=None):
        self.commands.append(command)
        if "for manager in" in command:
            return ExecResult(return_code=0, stdout="apt-get")
        # Nothing is installed yet: no curl, no agent at the requested version. The install
        # commands end in a version check of their own, which succeeds.
        if command.startswith("command -v") or (
            "--version" in command and "install" not in command
        ):
            return ExecResult(return_code=1)
        return ExecResult(return_code=0, stdout="")


ADAPTERS = [(CodexAgent, "codex"), (ClaudeCodeAgent, "claude-code")]


@pytest.mark.parametrize(("adapter", "name"), ADAPTERS)
def test_the_others_repair_before_their_first_apt_command(adapter, name, tmp_path: Path):
    machine = FakeMachine()
    agent = adapter(logs_dir=tmp_path, model_name="openrouter/openai/gpt-6-luna")

    asyncio.run(agent.setup(machine))

    first_apt = next(i for i, c in enumerate(machine.commands) if "apt-get install" in c)
    assert repair_command() in machine.commands[:first_apt]
    # What the reports read the agent's logs by.
    assert agent.to_agent_info().name == name


@pytest.mark.parametrize(("adapter", "name"), ADAPTERS)
def test_the_others_repair_when_the_install_is_skipped(adapter, name, tmp_path: Path):
    machine = FakeMachine()
    agent = adapter(logs_dir=tmp_path, model_name="openrouter/openai/gpt-6-luna", skip_install=True)

    asyncio.run(agent.setup(machine))

    assert repair_command() in machine.commands
    assert not any("apt-get install" in c for c in machine.commands)


def test_naps_setup_repairs_too(tmp_path: Path):
    machine = FakeMachine()

    asyncio.run(NapAgent(logs_dir=tmp_path).setup(machine))

    assert machine.commands == [repair_command()]


def test_codex_runs_without_web_search_even_when_asked_for_it(tmp_path: Path):
    for kwargs in ({}, {"disable_web_search": False}, {"web_search": "live"}):
        agent = CodexAgent(logs_dir=tmp_path, model_name="openrouter/openai/gpt-6-luna", **kwargs)
        # Both places Codex reads it from: the flag on `codex exec`, and the config.toml the
        # adapter writes to $CODEX_HOME.
        assert "-c web_search=disabled" in agent.build_cli_flags()
        assert agent._build_effective_config()["web_search"] == "disabled"


def test_claude_code_runs_without_web_search_or_fetch_even_when_asked_for_them(tmp_path: Path):
    for kwargs in ({}, {"disable_web_search": False}, {"disallowed_tools": "Task"}):
        agent = ClaudeCodeAgent(
            logs_dir=tmp_path, model_name="openrouter/openai/gpt-6-luna", **kwargs
        )
        flags = agent.build_cli_flags()
        assert "--disallowedTools" in flags
        denied = flags.split("--disallowedTools", 1)[1].split()[0].strip("'\"").split(",")
        assert {"WebSearch", "WebFetch"} <= set(denied)
