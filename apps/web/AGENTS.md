<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# apps/web

Rules for every edit here. Before touching components, the landing page or browser checks, list
the rest with `bun run gotchas web` and read the ones that touch your change.

- **A web test is `.test.tsx`, even without JSX**; a `.test.ts` here runs in Node with no DOM.
- **Every failure's wording lives in `src/errors/failure-copy.ts`.**
- **React Compiler skips some components and changes impure ones**: no clock reads or other
  impure work during render.
- **Links inside the app are `next/link`.**
- **Prove a UI change in a real browser** with the `verify-nap` skill (`bun run verify-nap:up`).
