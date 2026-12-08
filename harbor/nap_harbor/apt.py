"""Points a retired Debian release's security source at archive.debian.org, before any agent runs.

Terminal-Bench 2.1's ``qemu-startup`` and ``qemu-alpine-ssh`` are built on
``debian:bullseye-slim``. Bullseye's security suite is still indexed on deb.debian.org, but its
pool no longer serves the files the index lists: every package with a security update (``curl``,
``libcurl4``, ``nodejs``...) answers 404, and archive.debian.org has them. Two things install from
apt on those images, so both broke:

- Harbor's Codex and Claude Code adapters install ``curl`` and Node before the agent starts, so the
  agent never started and the trial was scored as its harness error;
- each task's own verifier runs ``apt-get install -y curl ...`` and then fetches its test runner
  with ``curl``, so it scored 0 for every agent, Nap included, whatever the agent had done.

Every agent's setup runs this first (``agent.py`` for Nap's, ``others.py`` for the rest), so the
machines stay alike across agents and the verifier works for all of them. Only the security suite
moves: bullseye's main and updates suites are still served by deb.debian.org, and
archive.debian.org's copy of them is older. When Debian drops those too, as it did buster's,
``apt-get update`` will fail again and they will need repointing as well. Standard library only,
so the suite can run it without Harbor.
"""

from __future__ import annotations

import shlex
from typing import Protocol

#: Debian releases whose security suite moved to archive.debian.org while the task images that use
#: them were still published.
RETIRED_RELEASES = ("bullseye",)

_SECURITY = r"https?://(deb|security)\.debian\.org/debian-security"
_ARCHIVE = "http://archive.debian.org/debian-security"


def repair_command(root: str = "") -> str:
    """The shell command, as root, that rewrites the security source on a retired release.

    ``root`` prefixes every path, for the tests; a task machine is repaired at ``/``. Leaves any
    other release, and any source that is not Debian's security suite, as it was.
    """
    r = shlex.quote(root)
    releases = "|".join(RETIRED_RELEASES)
    # sed's in-place flag takes a backup suffix on both GNU and BSD only in this attached form;
    # the backup is removed at once, since apt warns about stray files in sources.list.d.
    return (
        f"r={r}; "
        f"if grep -Eqs '^VERSION_CODENAME=({releases})$' \"$r/etc/os-release\"; then "
        'for f in "$r/etc/apt/sources.list" "$r"/etc/apt/sources.list.d/*.list '
        '"$r"/etc/apt/sources.list.d/*.sources; do '
        'if [ -f "$f" ]; then '
        f'sed -i.nap-orig -E \'s#{_SECURITY}#{_ARCHIVE}#g\' "$f" && rm "$f.nap-orig" || exit 1; '
        "fi; done; fi"
    )


class _Result(Protocol):
    return_code: int
    stdout: str | None
    stderr: str | None


class _Machine(Protocol):
    async def exec(self, command: str, user: str | None = None) -> _Result: ...


async def repair_retired_debian(environment: _Machine) -> None:
    """Runs :func:`repair_command` in the task's machine; raises if it fails."""
    result = await environment.exec(command=repair_command(), user="root")
    if result.return_code != 0:
        raise RuntimeError(
            f"could not repoint a retired Debian security source (exit {result.return_code}): "
            f"{result.stderr or result.stdout or ''}"
        )
