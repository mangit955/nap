# ADR-0038 — Load testing and the Kubernetes deployment are retired to the archive

**Status:** Accepted, 2026-12-16. Retires what [ADR-0009](0009-turns-execute-on-workers-behind-a-postgres-queue.md)
and [ADR-0010](0010-event-fanout-is-notify-then-read.md) were proven with. The decisions those ADRs
record stand; only the tooling that measured them leaves `main`.

## Context

The load harness (`packages/loadgen`, the k6 ramp, `bun run loadgen:*`) and the Kubernetes
deployment (`infra/k8s`, its manifest tests and kind-cluster proof) answered one question: does Nap
keep its queue, lease and fanout guarantees across processes at 100 concurrent turns? They answered
it in August 2026, and both had been frozen since. Production runs on Render (`render.yaml`), one
API, one worker and one reaper.

Frozen code still costs. An agent that searches for the queue or a pool size lands in 65 files of
manifests, harness and reports, reads gotchas for a ramp nobody runs, and keeps their tests,
comments and docs in step with every change nearby.

## Decision

**Delete both from `main`. Their code and reports stay at tag `pre-slim-2026-12`.** Read them with
`git show pre-slim-2026-12:<path>`, or at
`https://github.com/mangit955/nap/tree/pre-slim-2026-12/infra/k8s`. The public `/docs` page and
the landing footer link the two reports at that tag, so their links cannot break.

What stays:

- `docs/scaling-design.md`, the queue and lease design that shipped code and ADRs cite.
- What the cluster used that Render does not, kept so every process behaves exactly as before:
  `/livez` and `/readyz`, `/metrics` and its `nap_ws_connections` gauge, `NAP_WORKER_HEARTBEAT_FILE`,
  and a production image on plain http at a loopback host. No environment variable is removed.
- The fixture scripts' pieces of the harness: `loopingLLMProvider` and the wide-ceiling config
  moved into `apps/api/scripts/` as `looping-llm-provider.ts` and `fixture-config.ts`.

`purgeDemoUsers` went too. Only `loadgen:teardown` called it, to delete the anonymous users a
deployed load run left behind.

## Consequences

- A new load or multi-pod claim needs a new harness, or the archived one restored from the tag.
  The archived figures describe the code at that tag, not what `main` has become since.
- `test/connection-budget.test.ts` budgets only the Render deployment.
- Scaling past one replica per process is still the edit `docs/DEPLOY.md` describes. Nothing in
  the repo now shows a multi-pod deployment working.
