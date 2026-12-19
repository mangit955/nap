/**
 * The loopback bridge from a host port to a port inside a local Docker container: one listening
 * server per bridged port, and one `docker exec` forwarder per connection. Apart from
 * `computer-local-sandbox.ts` so the manager can be read whole; the manager owns the resources and
 * calls these with them.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createServer, type Server, type Socket } from "node:net";
import type { SandboxError } from "@nap/shared/ports/sandbox-manager";
import type { Result } from "@nap/shared/result";
import { failure, success } from "./computer-local-process.ts";

const MAX_BRIDGE_CONNECTIONS = 32;

type Bridge = {
  port: number;
  server: Server;
  sockets: Set<Socket>;
  children: Set<ChildProcessWithoutNullStreams>;
  closing?: Promise<void>;
};

export type ContainerResource = {
  id: string;
  projectId: string;
  state: "cleanup_failed" | "live" | "removing";
  generation: number;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  bridges: Map<number, Bridge>;
  children: Set<ChildProcessWithoutNullStreams>;
  removal?: Promise<boolean>;
};

export async function openBridge(
  resource: ContainerResource,
  port: number,
): Promise<Result<string, SandboxError>> {
  const sockets = new Set<Socket>();
  const children = new Set<ChildProcessWithoutNullStreams>();
  let bridge: Bridge;
  const server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, (socket) => {
    connectBridge(resource, bridge, socket);
  });
  bridge = { port, server, sockets, children };
  resource.bridges.set(port, bridge);
  const listening = await new Promise<Result<void, SandboxError>>((resolveListening) => {
    const error = () => {
      resource.bridges.delete(port);
      resolveListening(failure("unavailable", "Local Docker bridge could not bind loopback."));
    };
    server.once("error", error);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      server.off("error", error);
      resolveListening(success(undefined));
    });
  });
  if (!listening.ok) return listening;
  if (resource.state !== "live") {
    await closeBridge(bridge);
    return failure("destroyed", "Sandbox is being destroyed.");
  }
  const address = server.address();
  return typeof address === "object" && address !== null
    ? success(`http://127.0.0.1:${address.port}`)
    : failure("unavailable", "Local Docker bridge address is unavailable.");
}

function connectBridge(resource: ContainerResource, bridge: Bridge, socket: Socket): void {
  if (resource.state !== "live" || bridge.sockets.size >= MAX_BRIDGE_CONNECTIONS) {
    socket.destroy();
    return;
  }
  bridge.sockets.add(socket);
  const child = spawn(
    "docker",
    [
      "container",
      "exec",
      "-i",
      "--user",
      "user",
      resource.id,
      "node",
      "/usr/local/lib/nap-local/tcp-forward.mjs",
      String(bridge.port),
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  bridge.children.add(child);
  resource.children.add(child);
  let stderrBytes = 0;
  child.stderr.on("data", (chunk: Buffer) => {
    stderrBytes += chunk.byteLength;
    if (stderrBytes > 65_536) {
      child.kill("SIGKILL");
      socket.destroy();
    }
  });
  child.stdin.once("error", () => {
    socket.destroy();
    child.kill("SIGTERM");
  });
  child.once("error", () => socket.destroy());
  child.once("close", (code) => {
    bridge.children.delete(child);
    resource.children.delete(child);
    if (code === 0) socket.end();
    else socket.destroy();
  });
  socket.once("error", () => child.kill("SIGTERM"));
  socket.once("close", () => {
    bridge.sockets.delete(socket);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  });
  socket.pipe(child.stdin);
  child.stdout.pipe(socket);
  socket.resume();
}

export function closeBridge(bridge: Bridge): Promise<void> {
  if (bridge.closing !== undefined) return bridge.closing;
  bridge.closing = new Promise((resolveClose) => {
    let done = false;
    let force: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      if (force !== undefined) clearTimeout(force);
      resolveClose();
    };
    for (const socket of bridge.sockets) socket.destroy();
    for (const child of bridge.children) child.kill("SIGTERM");
    bridge.server.close(finish);
    force = setTimeout(() => {
      for (const child of bridge.children) child.kill("SIGKILL");
      finish();
    }, 1_000);
    force.unref();
  });
  return bridge.closing;
}
