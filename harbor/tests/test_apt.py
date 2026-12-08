"""The retired-Debian apt repair, run by ``sh`` against a fake ``/etc``. Needs no Harbor.

``sh``, not bash: Harbor runs commands with ``sh -c``, which is dash on Debian, so a bash-only
construct here would pass on bash and fail in every task machine.
"""

from __future__ import annotations

import asyncio
import subprocess
from dataclasses import dataclass
from pathlib import Path

import pytest

from nap_harbor.apt import repair_command, repair_retired_debian

BULLSEYE_LIST = (
    "deb http://deb.debian.org/debian bullseye main\n"
    "deb http://deb.debian.org/debian-security bullseye-security main\n"
    "deb http://deb.debian.org/debian bullseye-updates main\n"
)


def machine(root: Path, codename: str, sources: dict[str, str]) -> Path:
    (root / "etc/apt/sources.list.d").mkdir(parents=True)
    (root / "etc/os-release").write_text(f'NAME="Debian GNU/Linux"\nVERSION_CODENAME={codename}\n')
    for path, text in sources.items():
        (root / path).write_text(text)
    return root


def repair(root: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["sh", "-c", repair_command(str(root))], capture_output=True, text=True, check=False
    )


def test_bullseye_security_moves_to_the_archive(tmp_path: Path):
    root = machine(tmp_path, "bullseye", {"etc/apt/sources.list": BULLSEYE_LIST})

    assert repair(root).returncode == 0
    assert (root / "etc/apt/sources.list").read_text() == (
        "deb http://deb.debian.org/debian bullseye main\n"
        "deb http://archive.debian.org/debian-security bullseye-security main\n"
        "deb http://deb.debian.org/debian bullseye-updates main\n"
    )


def test_every_source_file_form_is_rewritten_and_no_backup_is_left(tmp_path: Path):
    root = machine(
        tmp_path,
        "bullseye",
        {
            "etc/apt/sources.list.d/security.list": (
                "deb https://security.debian.org/debian-security bullseye-security main\n"
            ),
            "etc/apt/sources.list.d/debian.sources": (
                "Types: deb\nURIs: http://deb.debian.org/debian-security\n"
                "Suites: bullseye-security\n"
            ),
        },
    )

    assert repair(root).returncode == 0
    parts = root / "etc/apt/sources.list.d"
    assert sorted(p.name for p in parts.iterdir()) == ["debian.sources", "security.list"]
    for part in parts.iterdir():
        assert "http://archive.debian.org/debian-security" in part.read_text()
        assert "deb.debian.org/debian-security" not in part.read_text()


@pytest.mark.parametrize("codename", ["bookworm", "noble", "trixie"])
def test_a_live_release_is_left_alone(tmp_path: Path, codename: str):
    text = BULLSEYE_LIST.replace("bullseye", codename)
    root = machine(tmp_path, codename, {"etc/apt/sources.list": text})

    assert repair(root).returncode == 0
    assert (root / "etc/apt/sources.list").read_text() == text


def test_a_machine_without_apt_or_os_release_is_left_alone(tmp_path: Path):
    assert repair(tmp_path).returncode == 0
    assert list(tmp_path.iterdir()) == []


def test_a_source_it_cannot_rewrite_fails_the_command(tmp_path: Path):
    root = machine(tmp_path, "bullseye", {"etc/apt/sources.list": BULLSEYE_LIST})
    (root / "etc/apt/sources.list.d/z.list").write_text(BULLSEYE_LIST)
    # sed writes its backup and its output beside the file, so a read-only directory stops it;
    # the loop must not carry on to the next file and exit 0.
    (root / "etc/apt").chmod(0o555)
    try:
        assert repair(root).returncode != 0
    finally:
        (root / "etc/apt").chmod(0o755)


@dataclass
class Result:
    return_code: int
    stdout: str | None = None
    stderr: str | None = None


class Recorder:
    def __init__(self, return_code: int = 0):
        self.return_code = return_code
        self.calls: list[tuple[str, str | None]] = []

    async def exec(self, command: str, user: str | None = None) -> Result:
        self.calls.append((command, user))
        return Result(self.return_code, stderr="sed: denied")


def test_runs_as_root_at_the_machines_own_root():
    machine = Recorder()

    asyncio.run(repair_retired_debian(machine))

    assert machine.calls == [(repair_command(), "root")]


def test_a_failed_repair_is_an_error_not_a_silent_skip():
    with pytest.raises(RuntimeError, match="sed: denied"):
        asyncio.run(repair_retired_debian(Recorder(return_code=1)))
