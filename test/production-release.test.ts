import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { releaseProduction } from "../scripts/production-release.ts";

const commit = "a".repeat(40);
const config = { commit, renderKey: "render-secret", vercelToken: "vercel-secret" };

function provider({
  fail = "",
  pending = false,
  wrongCommit = false,
  existing = false,
  renderStatus = "live",
  webStatus = "READY",
  workerMigration = "bun packages/db/scripts/migrate.ts",
  rollbackTarget = null as unknown,
  autoAssign = true,
  aliasMoves = true,
} = {}) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  let clock = 0;
  return {
    calls,
    now: () => clock,
    sleep: async () => {
      clock += 20 * 60 * 1000;
    },
    log: () => {},
    request: async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });
      if (fail && url.includes(fail)) return new Response("secret upstream error", { status: 500 });
      let data: unknown;
      if (url.includes("api.vercel.com/v9/projects")) {
        // Production points at the new deployment only once one has been created, as on Vercel.
        const created = calls.some((c) => c.method === "POST" && c.url.includes("api.vercel.com"));
        data = {
          id: "prj_Bq52DMps37jGzCZCoZW9K8puDUeV",
          rootDirectory: "apps/web",
          lastRollbackTarget: rollbackTarget,
          autoAssignCustomDomains: autoAssign,
          targets: { production: { id: created && aliasMoves ? "dpl_web" : "dpl_old" } },
        };
      } else if (url.includes("api.vercel.com")) {
        data = { id: "dpl_web", readyState: webStatus, meta: { githubCommitSha: commit } };
      } else if (url.endsWith("/readyz")) {
        data = { status: "ok" };
      } else if (url.includes("/deploys?")) {
        data = existing
          ? [{ deploy: { id: "dep_existing", status: "live", commit: { id: commit } } }]
          : [];
      } else if (url.includes("/deploys")) {
        data = {
          id: "dep_release",
          status: pending ? "build_in_progress" : renderStatus,
          commit: { id: wrongCommit ? "b".repeat(40) : commit },
        };
      } else {
        data = {
          autoDeploy: "no",
          serviceDetails: { envSpecificDetails: { preDeployCommand: workerMigration } },
        };
      }
      return Response.json(data);
    },
  };
}

describe("production release", () => {
  it("reads the worker migration command where Render reports it", async () => {
    // The shape of a real GET /v1/services/:id for the worker once the command is set: Render
    // nests it under envSpecificDetails and leaves no top-level field. A PATCH with a top-level
    // preDeployCommand is ignored by the API, which is how this was found.
    const io = provider();
    await releaseProduction(config, {
      ...io,
      request: async (url, init) => {
        if (url.endsWith("/services/srv-dbc2vg3rjlhs73al1lng"))
          return Response.json({
            autoDeploy: "no",
            serviceDetails: {
              plan: "standard",
              envSpecificDetails: {
                dockerfilePath: "./Dockerfile",
                preDeployCommand: "bun packages/db/scripts/migrate.ts",
              },
            },
          });
        return io.request(url, init);
      },
    });
    expect(io.calls.filter((call) => call.method === "POST")).toHaveLength(4);
  });

  it("does not accept a top-level migration command in place of the one Render runs", async () => {
    const io = provider();
    await expect(
      releaseProduction(config, {
        ...io,
        request: async (url, init) => {
          if (url.endsWith("/services/srv-dbc2vg3rjlhs73al1lng"))
            return Response.json({
              autoDeploy: "no",
              serviceDetails: {
                preDeployCommand: "bun packages/db/scripts/migrate.ts",
                envSpecificDetails: { preDeployCommand: "echo skip migrations" },
              },
            });
          return io.request(url, init);
        },
      }),
    ).rejects.toThrow();
    expect(io.calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("waits for the migrated worker, then API readiness and reaper before publishing the exact web commit", async () => {
    const io = provider();
    await releaseProduction(config, io);
    const writes = io.calls.filter((c) => c.method === "POST");
    expect(writes.map((c) => c.url)).toEqual([
      "https://api.render.com/v1/services/srv-dbc2vg3rjlhs73al1lng/deploys",
      "https://api.render.com/v1/services/srv-dbc2u5m1egvs739agesg/deploys",
      "https://api.render.com/v1/services/srv-dbc2vg8n74is73f6cg10/deploys",
      "https://api.vercel.com/v13/deployments?teamId=team_wMX8jYWlNAfotw26ahY1ldcJ",
    ]);
    for (const c of writes.slice(0, 3)) expect(c.body).toEqual({ commitId: commit });
    expect(writes[3]?.body).toMatchObject({
      target: "production",
      gitSource: { ref: "main", sha: commit },
    });
    expect(io.calls.findIndex((c) => c.url.endsWith("/readyz"))).toBeLessThan(
      io.calls.indexOf(writes[2]!),
    );
    for (const write of writes.slice(0, 3)) {
      const index = io.calls.indexOf(write);
      expect(io.calls[index + 1]?.url).toBe(`${write.url}/dep_release`);
    }
  });

  it.each(["", "echo skip migrations"])(
    "refuses to deploy anything with worker migration command %j",
    async (workerMigration) => {
      const io = provider({ workerMigration });
      await expect(releaseProduction(config, io)).rejects.toThrow();
      expect(io.calls.some((call) => call.method === "POST")).toBe(false);
    },
  );

  it("refuses an existing worker whose response has no migration setting", async () => {
    const io = provider();
    await expect(
      releaseProduction(config, {
        ...io,
        request: async (url, init) => {
          if (url.endsWith("/services/srv-dbc2vg3rjlhs73al1lng"))
            return Response.json({ autoDeploy: "no" });
          return io.request(url, init);
        },
      }),
    ).rejects.toThrow();
    expect(io.calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("does not start the API while the worker is still replacing old processes", async () => {
    const io = provider();
    let checks = 0;
    await releaseProduction(config, {
      ...io,
      sleep: async () => {
        expect(
          io.calls.some(
            (call) => call.method === "POST" && call.url.includes("srv-dbc2u5m1egvs739agesg"),
          ),
        ).toBe(false);
      },
      request: async (url, init) => {
        const response = await io.request(url, init);
        if (url.endsWith("srv-dbc2vg3rjlhs73al1lng/deploys/dep_release")) {
          checks += 1;
          return Response.json({
            id: "dep_release",
            status: checks === 1 ? "update_in_progress" : "live",
            commit: { id: commit },
          });
        }
        return response;
      },
    });
    expect(checks).toBe(2);
  });

  it("fails before starting any deployment when credentials are missing", async () => {
    const io = provider();
    await expect(releaseProduction({ ...config, vercelToken: "" }, io)).rejects.toThrow();
    expect(io.calls).toEqual([]);
  });

  it("preflights Vercel credentials before changing Render", async () => {
    const io = provider({ fail: "api.vercel.com" });
    await expect(releaseProduction(config, io)).rejects.toThrow("HTTP 500");
    expect(io.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("stops the release when a backend deployment fails without logging its response body", async () => {
    const io = provider({ fail: "srv-dbc2u5m1egvs739agesg/deploys/" });
    await expect(releaseProduction(config, io)).rejects.toThrow("HTTP 500");
    expect(io.calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });

  it("rejects a deployment that reports a different commit", async () => {
    const io = provider({ wrongCommit: true });
    await expect(releaseProduction(config, io)).rejects.toThrow("commit mismatch");
    expect(io.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("times out a stalled deploy before starting the next service", async () => {
    const io = provider({ pending: true });
    await expect(releaseProduction(config, io)).rejects.toThrow("timed out");
    expect(io.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("reuses backend deployments already live at the release commit on a retry", async () => {
    const io = provider({ existing: true });
    await releaseProduction(config, io);
    expect(io.calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(io.calls.find((c) => c.method === "POST")?.url).toContain("api.vercel.com");
  });

  it("stops before the reaper when API readiness fails", async () => {
    const io = provider({ fail: "/readyz" });
    await expect(releaseProduction(config, io)).rejects.toThrow("HTTP 500");
    expect(io.calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });

  it("rejects a failed Render deployment instead of continuing to the web", async () => {
    const io = provider({ renderStatus: "build_failed" });
    await expect(releaseProduction(config, io)).rejects.toThrow("build_failed");
    expect(io.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("reports a failed Vercel build as a failed release", async () => {
    const io = provider({ webStatus: "ERROR" });
    await expect(releaseProduction(config, io)).rejects.toThrow("web: ERROR");
  });

  // After `vercel rollback`, Vercel builds new production deployments but stops assigning the
  // domain to them until one is promoted. A release then would report success on an old site.
  it.each([
    ["a rollback target", { rollbackTarget: { fromDeploymentId: "dpl_new" } }],
    ["domain assignment off", { autoAssign: false }],
  ])("refuses to release while production is pinned by %s", async (_, pinned) => {
    const io = provider(pinned);
    await expect(releaseProduction(config, io)).rejects.toThrow("rolled back");
    expect(io.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("fails when the web deployment is ready but production still serves another", async () => {
    const io = provider({ aliasMoves: false });
    await expect(releaseProduction(config, io)).rejects.toThrow(
      "web: production still serves dpl_old, not dpl_web",
    );
  });

  it("waits for the production domain to move to the new deployment", async () => {
    const io = provider();
    let reads = 0;
    await releaseProduction(config, {
      ...io,
      sleep: async () => {},
      request: async (url, init) => {
        const response = await io.request(url, init);
        if (!url.includes("/v9/projects/") || !io.calls.some((c) => c.url.includes("v13")))
          return response;
        reads += 1;
        const project = (await response.json()) as { targets: { production: { id: string } } };
        if (reads === 1) project.targets.production.id = "dpl_old";
        return Response.json(project);
      },
    });
    expect(reads).toBe(2);
  });

  it("gives the domain its own time when the build finishes near the timeout", async () => {
    // Ready at 19.5 of the build's 20 minutes, the domain moving a minute later: a wait that
    // shared the build's deadline would fail a release that is about to be healthy.
    const minute = 60 * 1000;
    const io = provider();
    let clock = 0;
    await releaseProduction(config, {
      ...io,
      now: () => clock,
      sleep: async () => {
        clock += minute / 2;
      },
      request: async (url, init) => {
        const response = await io.request(url, init);
        if (url.includes("/v13/deployments/dpl_web"))
          return Response.json({
            id: "dpl_web",
            readyState: clock >= 19.5 * minute ? "READY" : "BUILDING",
            meta: { githubCommitSha: commit },
          });
        if (url.includes("/v9/projects/") && io.calls.some((c) => c.url.includes("v13"))) {
          const project = (await response.json()) as { targets: { production: { id: string } } };
          if (clock < 20.5 * minute) project.targets.production.id = "dpl_old";
          return Response.json(project);
        }
        return response;
      },
    });
  });

  it("gates production on both CI jobs and prevents main releases from cancelling each other", () => {
    const workflow = parse(
      readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
    );
    expect(workflow.concurrency).toEqual({
      // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expressions are literal configuration here.
      group: "${{ github.workflow }}-${{ github.ref }}",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expressions are literal configuration here.
      "cancel-in-progress": "${{ github.ref != 'refs/heads/main' }}",
    });
    expect(workflow.jobs.production.needs).toEqual(["check", "python"]);
    expect(workflow.jobs.production.if).toBe(
      "github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')",
    );
    const vercel = JSON.parse(
      readFileSync(new URL("../apps/web/vercel.json", import.meta.url), "utf8"),
    );
    expect(vercel.git.deploymentEnabled).toEqual({ main: false });
    const render = parse(readFileSync(new URL("../render.yaml", import.meta.url), "utf8"));
    expect(
      render.services.map((service: { autoDeployTrigger: string }) => service.autoDeployTrigger),
    ).toEqual(["off", "off", "off"]);
    const worker = render.services.find(
      (service: { name: string }) => service.name === "nap-worker",
    );
    expect(worker.preDeployCommand).toBe("bun packages/db/scripts/migrate.ts");
  });
});
