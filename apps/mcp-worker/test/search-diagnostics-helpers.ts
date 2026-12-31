import { createMcpWorkerApp } from "../src/app.js";
import type { McpWorkerBindings } from "../src/types.js";
import { createWorkerClient } from "./mcp-worker-helpers.js";

export type CapturedHttp = { status: number; requestId: string | null };

export function createCapturingClient(params: {
  app: ReturnType<typeof createMcpWorkerApp>;
  bindings: McpWorkerBindings;
  token: string;
}) {
  const captured: CapturedHttp[] = [];
  const client = createWorkerClient({
    ...params,
    captureSearchHttp: (entry) => captured.push(entry),
  });
  return { ...client, captured };
}

export function lastSearchHttp(captured: CapturedHttp[]): CapturedHttp {
  const match = captured.at(-1);
  if (!match) throw new Error("missing captured HTTP response");
  return match;
}

export function searchEvents(logs: Record<string, unknown>[]) {
  return logs.filter(
    (entry) =>
      entry.event === "search.completed" ||
      entry.event === "search.failed" ||
      entry.event === "search.provider.completed",
  );
}

export function terminalSearchEvents(logs: Record<string, unknown>[]) {
  return logs.filter(
    (entry) =>
      entry.event === "search.completed" || entry.event === "search.failed",
  );
}

export function collectLogs() {
  const logs: Record<string, unknown>[] = [];
  return {
    logs,
    sink(entry: object) {
      logs.push({ ...entry });
    },
  };
}
