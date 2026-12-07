"""Harbor's Codex CLI and Claude Code adapters, with one install step taken out.

Both adapters start by asking the image's package manager for ``nodejs`` and ``npm``. On a
glibc image they then never use them: Codex installs Node 22 through nvm and Claude Code
downloads a native binary. The packaged Node is used only on musl (Alpine), where neither of
those runs. Asking for it anyway made the install fail on images whose apt index has gone stale:
on Terminal-Bench's ``qemu-startup`` and ``qemu-alpine-ssh`` (Debian bullseye), apt's
``nodejs`` from ``debian-security`` answered 404, the agent never started, and the trial was
scored as that agent's harness error, which ``harbor-compare`` counts as its loss.

So on an image that is not musl, these classes drop ``nodejs`` and ``npm`` from the system
packages asked for, and leave every other step of the adapter as Harbor ships it. Their
``name()`` is still ``codex`` and ``claude-code``, which is what the reports read.
"""

from __future__ import annotations

from harbor.agents.installed.base import BaseInstalledAgent
from harbor.agents.installed.claude_code import ClaudeCode
from harbor.agents.installed.codex import Codex
from harbor.environments.base import BaseEnvironment

#: What an adapter's own Node install replaces on glibc.
NODE_PACKAGES = ("nodejs", "npm")

#: True (exit 0) where the adapters fall back to the packaged Node: musl, Alpine, or apk. Codex
#: tests the first two and Claude Code the third; any of them keeps the packages. ``|| true``
#: because musl's ``ldd --version`` exits 1.
NEEDS_PACKAGED_NODE = (
    "{ ldd --version 2>&1 || true; } | grep -qi musl"
    " || [ -f /etc/alpine-release ]"
    " || command -v apk >/dev/null 2>&1"
)


class _NodeOnlyWhereUsed(BaseInstalledAgent):
    async def ensure_system_dependencies(
        self,
        environment: BaseEnvironment,
        dependencies: tuple[str, ...],
    ) -> None:
        if any(dependency in NODE_PACKAGES for dependency in dependencies):
            check = await environment.exec(command=NEEDS_PACKAGED_NODE, user="root")
            if check.return_code != 0:
                dependencies = tuple(d for d in dependencies if d not in NODE_PACKAGES)
        await super().ensure_system_dependencies(environment, dependencies)


class CodexAgent(_NodeOnlyWhereUsed, Codex):
    """Harbor's ``codex`` adapter, without the packaged Node on glibc."""


class ClaudeCodeAgent(_NodeOnlyWhereUsed, ClaudeCode):
    """Harbor's ``claude-code`` adapter, without the packaged Node on glibc."""
