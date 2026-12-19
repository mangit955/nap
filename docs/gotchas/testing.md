# Gotchas: Testing

Read before writing tests, fakes, mutation checks.

- **A `db` test connects through `testDatabaseUrl()`, its worker's own database; never set `fileParallelism: false` on the project**, which Vitest then runs alone, after everything else. Roles, `pg_stat_activity` and `pg_locks` span the server: scope them per file or database.

- **`docker info` working does not mean testcontainers can reach Docker.** Testcontainers reads `DOCKER_HOST`, then `~/.testcontainers.properties`, then `/var/run/docker.sock`, which Docker Desktop repoints at its own socket; the `db` suite then fails with "Could not find a working container runtime strategy". Set `docker.host=` in the properties file to `docker context inspect --format '{{.Endpoints.docker.Host}}'`.

- **Testcontainers hangs forever under Bun.** A Bun script needing Postgres (`verify-nap:up`, `computer:local`) uses `startDockerPostgres` from `packages/db/src/testing/docker-postgres.ts`, never `startMigratedPostgres`.

- **A runtime test whose turn commits needs a seeded `package.json`.** A committed turn runs the project's checks, and `InMemorySandboxManager` starts empty, so verification ends errored. Pass `seed: { "/home/user/app/package.json": … }` and script the check commands; unscripted ones throw.

- **A convenient fake makes a test pass for the wrong reason; assert on the resource and watch the mutation fail.** A gated store hid a subscribe-after-read bug, a `closed` flag hid a missing `unsubscribe()`, and an "eviction" test whose history fit the budget evicted nothing. Assert on `bus.subscriptions` or `vi.getTimerCount()`, and make the case actually reach the rule it names.

- **`fireEvent.change` types into a disabled field.** Assert `toBeEnabled()` first when the test is about being able to type.

- **A refusal asserted as `ok: false` also passes on bad arguments.** `executeTool` answers both with `ok: false`. Assert on the refusal's words, and keep a case where the same call succeeds.

- **A bare regex inside `toMatchObject` matches any string.** Use `expect.stringMatching(/…/)`.

- **A read returns numbered lines and cuts any single line at a couple of thousand characters**, so a fixture meant to make tool output large needs many lines, not one long one.

- **Test shell behaviour for free with `LocalShellSandbox`** (`packages/agent/src/testing`): a temp directory plus real `bash`. The scripted sandbox only proves which command string was sent.

- **An empty `ScriptedLLMProvider` script cannot prove a model was never asked.** It throws before recording the request. Script a response that would succeed, so a request that reaches it is recorded and changes the outcome.

- **A `findBy` or `waitFor` that sees a render has not seen that render's effects.** React may run `useEffect` a scheduler task later under load, so wait for the effect's own result. To reproduce, make `performance.now` advance 50ms per call before the render.

- **A wall-clock bound is not a linear-time test.** Time two input sizes with `process.threadCpuUsage()` and bound the ratio, taking the fastest of several small runs, and judge each input separately: one quadratic input hides inside a sum. See `redactSecrets`' checks in `apps/api/src/github/pull-request-body.test.ts`.
