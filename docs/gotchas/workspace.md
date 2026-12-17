# Gotchas: Workspace, build and tooling

Read before touching package layout, imports, `bun`, turbo, Biome, Next config.

- **`computer:local` runs the web app with `--webpack`; keep it.** Under Turbopack a long-lived dev process served corrupt CSS-variable bytes after a `globals.css` hot reload. A cold compile does not show it.

- **Import a package by module (`@nap/shared/version`), never by its root.** Packages resolve to TypeScript source through `"exports": { "./*": "./src/*.ts" }`; there is no build step and no root barrel.

- **Relative imports carry an explicit `.ts` extension.** `tsc` never emits; Vite and Bun transpile.

- **A new cross-package dependency needs `bun install`** to create the workspace symlink, or it typechecks and fails at runtime.

- **Run `bun run …` from the repo root.** It resolves against the nearest `package.json` and the shell's cwd persists, so a stray `cd` has run one package's tests, or `bun add` into the wrong workspace.

- **Anything the root `vitest.config.ts` or a `test/` file imports must be a root devDependency.** Resolution for repo-level files happens from the root: a plugin installed in `apps/web` fails with `ERR_MODULE_NOT_FOUND`, and a `@nap/*` package nothing at the root depends on does not resolve.

- **A `PostToolUse` hook runs Biome on each file you write**, so an `Edit` whose `old_string` came from text you wrote earlier may no longer match. Re-read the file.

- **`next dev` writes `apps/web/AGENTS.md` and `apps/web/CLAUDE.md`** and re-creates them if deleted, so they are committed. Next 16 differs from most training data: its docs are in `apps/web/node_modules/next/dist/docs/`.

- **Turbo runs tasks in strict env mode.** An exported variable reaches a task only if that task's `passThroughEnv` in `turbo.json` lists it; `.env` files, which Bun auto-loads, are the normal path.

- **A root file a package task reads belongs in turbo's `globalDependencies`**, or editing it replays the task from cache, green. Files no package task reads (`biome.json`, `README.md`) stay out.

- **Bun installs and dispatches; Node executes Vitest and Next.** Vitest stays the runner because `bun test` lacks named projects and `*.test-d.ts`. In a container with no `node`, `bunx vitest` runs on Bun and fails with `undefined is not an object (evaluating 'z.enum')`: run `node node_modules/vitest/vitest.mjs`.

- **`process.loadEnvFile` is Node-only.** `test/integration-setup.ts` (Vitest, so Node) uses it to load `apps/api/.env`; under `bun run` it throws, so scripts parse the file themselves.

- **`apps/api/scripts/fixtures/reliability/` is excluded from Biome on purpose.** The recorded runs in `docs/computer-use-reliability.md` were made against those exact bytes; a lint fix would change the app being measured.

- **A workspace package `apps/web` imports must be in `transpilePackages` in `next.config.ts`.** Only `bun run build` catches a missing entry, and CI does not run it; Vercel's build does.
