import babel from "@rolldown/plugin-babel";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// A commit hook runs the suite with git's own variables exported — `GIT_DIR` and `GIT_INDEX_FILE`
// among them — and any git a test then starts acts on *this* repository, whatever its cwd. A
// fixture's `git init` and `git commit` have committed onto the branch being committed and set
// `core.bare` on the shared repository that way. Removing them here, before any worker starts,
// covers every test; one that needs a variable sets it itself.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("GIT_")) delete process.env[name];
}

// The paid suite, added to the projects below only on request.
const integration = {
  test: {
    name: "integration",
    include: [
      "{packages,apps}/*/src/**/*.integration.test.ts",
      "{packages,apps}/*/scripts/**/*.integration.test.ts",
    ],
    // Real credentials live in apps/api/.env. Bun loads that for the API; Vitest
    // runs under Node, which does not — so the suite loads it explicitly.
    setupFiles: ["./test/integration-setup.ts"],
    // Real sandboxes and real models are slow; the default 5s timeout would fail
    // on cold start alone.
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
};

// Suites split by filename rather than directory, so a package can hold several
// kinds side by side — the SandboxManager conformance suite is run by the fake
// (unit) and by the E2B adapter (integration) from the same folder.
// See docs/testing.md.
//
// Each project exists because it needs a *different environment*, not for tidiness:
// node, tsc, jsdom, and a Postgres container respectively. A test placed in the
// wrong one does not fail — it is silently never collected.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          // test/ holds repo-wide tests that belong to no single package —
          // currently the dependency-direction check in test/architecture.ts.
          // `scripts/` as well as `src/`: the harnesses there are real code with real
          // logic, and a test written beside one is otherwise never collected.
          // Every project below globs it too, `types` through `tsconfig.test-d.json` as
          // well, because a suite that covers `scripts` in one project and not the next
          // is the silent-miss trap in a new place.
          include: [
            "{packages,apps}/*/src/**/*.test.ts",
            "{packages,apps}/*/scripts/**/*.test.ts",
            "test/**/*.test.ts",
          ],
          // These still match `*.test.ts` — the infix does not stop the glob — so without
          // excluding them here they would be collected twice, and the `db` ones would run a
          // second time with no database behind them.
          exclude: ["**/*.integration.test.ts", "**/*.db.test.ts", "**/*.computer.test.ts"],
        },
      },
      {
        // The computer-use suites that start real processes — the desktop start script and the
        // local Docker sandbox's transport among them — and take tens of seconds each. Same
        // node environment as `unit`; split out only so `test:fast` stays fast. `bun run test` and
        // CI still run them. The `.computer` infix still matches `*.test.ts`, hence the exclude
        // above.
        test: {
          name: "computer",
          include: [
            "{packages,apps}/*/src/**/*.computer.test.ts",
            "{packages,apps}/*/scripts/**/*.computer.test.ts",
          ],
          // Vitest's 5 s default is a unit test's budget. A test here starts several real
          // processes: the slowest takes about 3 s alone and has gone past 5 s under the full
          // suite. 30 s is ten times the slowest seen alone, the figure the other suites here
          // already give their tests one by one, and still well short of a hang going unnoticed.
          testTimeout: 30_000,
        },
      },
      {
        // Type-level tests. These are compile-time only: `expectTypeOf` has no
        // runtime effect, so without this project a `*.test-d.ts` file is never
        // collected and a wrong assertion in it passes silently.
        test: {
          name: "types",
          typecheck: {
            enabled: true,
            include: [
              "{packages,apps}/*/src/**/*.test-d.ts",
              "{packages,apps}/*/scripts/**/*.test-d.ts",
            ],
            tsconfig: "./tsconfig.test-d.json",
          },
          // The type tests *are* the suite here; there are no runtime tests to run.
          include: [],
        },
      },
      {
        // Tests against a real Postgres in a container. Free and deterministic, so
        // docs/testing.md puts them in the default suite — but they need Docker and cost
        // seconds rather than milliseconds, which is why they are separable: run
        // `bun run test:fast` for the unit + type loop when Docker is not around.
        test: {
          name: "db",
          include: [
            "{packages,apps}/*/src/**/*.db.test.ts",
            "{packages,apps}/*/scripts/**/*.db.test.ts",
          ],
          // One shared container, and in it one database per worker, so these files run in
          // parallel with each other and with every other project. Leaving parallelism on is what
          // keeps them there: Vitest runs a project with `fileParallelism: false` alone, after
          // all the rest. See packages/db/src/testing/test-database.ts.
          globalSetup: ["./packages/db/src/testing/global-setup.ts"],
        },
      },
      {
        // React component tests. `.tsx` is what routes a test here, and it needs both a
        // JSX transform and a DOM — neither of which the `unit` project has.
        //
        // React Compiler runs here as it does in `next build`, so these tests exercise the
        // components that ship: compiled code differs from its source wherever a component
        // breaks the Rules of React. Next compiles only the browser bundle, so `app/`, where every
        // file is a server page or layout, is left alone as it is in production. Passing
        // `exclude` replaces the plugin's default, so node_modules is listed again: Next never
        // compiles a dependency. `apps/web/src/testing/react-compiler.test.tsx` fails if the
        // compiler or the `app/` exclusion goes.
        plugins: [
          react(),
          babel({
            presets: [reactCompilerPreset()],
            exclude: [/[/\\]node_modules[/\\]/, /\/apps\/web\/src\/app\//],
          }),
        ],
        test: {
          name: "web",
          include: ["{packages,apps}/*/src/**/*.test.tsx"],
          environment: "jsdom",
          setupFiles: ["./apps/web/src/testing/setup.ts"],
          // Node 25 turned on its own Web Storage, whose `localStorage` is undefined without a
          // backing file and shadows jsdom's — every test touching it then throws on `.clear()`.
          execArgv: ["--no-experimental-webstorage"],
        },
      },
      // The integration suite spends money, so it exists only when `bun run test:integration` sets
      // NAP_INTEGRATION. Filtering cannot keep it out: positional arguments are substring filters
      // across every project, and `--project` matches case-insensitively and takes `!` negation,
      // so `vitest run .test.ts`, `--project INTEGRATION` and `--project '!unit'` all reached it.
      // test/integration-gate.test.ts holds this.
      // biome-ignore lint/suspicious/noUndeclaredEnvVars: Vitest runs directly, outside Turbo.
      ...(process.env.NAP_INTEGRATION === "1" ? [integration] : []),
    ],
  },
});
