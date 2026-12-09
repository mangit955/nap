"""Nap's agent, as an agent Harbor runs inside a task's own machine.

The task's container is the workspace and Harbor's verifier is the judge (see ``docs/adr/0035``,
which says what changed since ``0014``, when NapBench's retired adapter ran the trial on the
host). The agent loop is TypeScript and runs as a ``bun`` child; this class hands it the
instruction, answers the commands it sends with ``environment.exec``, and files what it counted.
Nothing here decides anything about the task.
"""

from __future__ import annotations

import asyncio
import inspect
import os

from harbor.agents.base import BaseAgent
from harbor.agents.capabilities import AgentCapabilities
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext
from harbor.trial.trial import Trial

from nap_harbor.apt import repair_retired_debian
from nap_harbor.atif import harbor_validator, secrets_from_environment, write_trajectory
from nap_harbor.channel import LINE_LIMIT, ExecOutcome, finish, serve
from nap_harbor.trial import (
    AGENT_NAME,
    AGENT_VERSION,
    INSTRUCTION_FILENAME,
    LOG_FILENAME,
    TrialError,
    context_from_result,
    default_repo_root,
    entrypoint_command,
    metadata_from_result,
    read_result,
)

#: Further flags for the entrypoint, as one string — ``--max-steps=20``, say. ``--spend`` is
#: the one that allows a model that is not free.
FLAGS_ENV = "NAP_HARBOR_FLAGS"


#: The method that runs an agent under Harbor's timeout. Its code object, not its name, is what
#: the lookup below matches, so a method of the same name elsewhere can never be taken for it.
_RUN_AGENT_PHASE = Trial._run_agent_phase.__code__


def harbor_time_limit() -> float | None:
    """The seconds Harbor gives this agent before it stops the trial, or ``None``.

    Harbor 0.26 tells only its own oracle agent the timeout (``Trial._init_agent``). Every other
    agent is run as ``asyncio.wait_for(agent.run(...), timeout=timeout_sec)`` inside
    ``Trial._run_agent_phase`` and never told. On Python 3.12 and later ``wait_for`` awaits the
    coroutine in the caller's own task, so the frame running ``_run_agent_phase`` is on the chain
    of whoever calls this from ``run``, and its ``timeout_sec`` is the exact number Harbor stops the
    agent at: the task's own limit after any override, cap and multiplier. A Harbor that moved it
    returns ``None`` here, which ``tests/test_harbor_trial.py`` fails on rather than letting a run
    quietly go untold.
    """
    frame = inspect.currentframe()
    try:
        while frame is not None:
            if frame.f_code is _RUN_AGENT_PHASE:
                value = frame.f_locals.get("timeout_sec")
                is_seconds = isinstance(value, int | float) and not isinstance(value, bool)
                return float(value) if is_seconds and value > 0 else None
            frame = frame.f_back
        return None
    finally:
        # A frame held in a local keeps every frame above it alive; let them go.
        del frame


class NapAgent(BaseAgent):
    """Runs one Nap turn on a task's instruction, inside the task's machine."""

    #: It writes ``agent/trajectory.json`` (``nap_harbor/atif.py``), which Harbor uploads as the
    #: trial's trajectory.
    capabilities = AgentCapabilities(atif=True)

    @staticmethod
    def name() -> str:
        return AGENT_NAME

    def version(self) -> str:
        return AGENT_VERSION

    async def setup(self, environment: BaseEnvironment) -> None:
        """Nothing to install: the agent stays outside, and reaches in through ``exec``.

        It still repairs a retired Debian's apt as every other agent's setup does, so the task's
        verifier, which installs from apt, can score it (``nap_harbor/apt.py`` says why).
        """
        await repair_retired_debian(environment)

    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        repo_root = default_repo_root()
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        (self.logs_dir / INSTRUCTION_FILENAME).write_text(instruction)

        time_limit = harbor_time_limit()
        if time_limit is None:
            self.logger.warning("Harbor's time limit could not be read; Nap is not told one")
        command = entrypoint_command(
            repo_root=repo_root,
            job_dir=self.logs_dir,
            model=self.model_name,
            extra_args=os.environ.get(FLAGS_ENV, "").split(),
            time_limit_sec=time_limit,
        )
        self.logger.info("running Nap's agent: %s", " ".join(command))

        async def run_in_task_machine(command: str, timeout_sec: int | None) -> ExecOutcome:
            result = await environment.exec(command, timeout_sec=timeout_sec)
            return ExecOutcome(
                exit_code=result.return_code,
                stdout=result.stdout or "",
                stderr=result.stderr or "",
            )

        with (self.logs_dir / LOG_FILENAME).open("ab") as log:
            process = await asyncio.create_subprocess_exec(
                *command,
                cwd=repo_root,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=log,
                limit=LINE_LIMIT,
            )
            assert process.stdin is not None and process.stdout is not None
            stdin = process.stdin

            async def reply(line: bytes) -> None:
                stdin.write(line)
                await stdin.drain()

            exit_code: int | None = None
            try:
                await serve(
                    process.stdout,
                    reply,
                    run_in_task_machine,
                    lambda line: self.logger.info("nap: %s", line),
                )
            finally:
                # However this ended, including Harbor cancelling it at the task's timeout: the
                # child is told to stop, and whatever it counted is filed before anything else.
                exit_code = await finish(process)
                result = read_result(self.logs_dir)
                for key, value in context_from_result(result).items():
                    setattr(context, key, value)
                context.metadata = metadata_from_result(result, exit_code)
                self._write_trajectory()

        if result is None:
            # Raised rather than scored: no result means the agent never ran, which is a broken
            # harness. Whether the task was done is the verifier's to say, and it still runs.
            raise TrialError(
                f"Nap's agent wrote no result to {self.logs_dir} — it exited {exit_code}; "
                f"see {LOG_FILENAME}"
            )

    def _write_trajectory(self) -> None:
        """The ATIF transcript Harbor Hub shows, from what the trial recorded.

        A transcript is for reading, never for scoring: a failure here is logged and the trial
        goes on exactly as it would have without one.
        """
        try:
            write_trajectory(self.logs_dir, harbor_validator(), secrets_from_environment())
        except Exception:
            self.logger.warning("could not write the ATIF trajectory", exc_info=True)
