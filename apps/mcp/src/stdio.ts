import {
  serveStdio,
  type StdioServerHandle,
} from "@modelcontextprotocol/server/stdio";
import {
  AgentRuntimeError,
  POROS_VERSION,
  createAgentRuntime,
  resolveExecutionConfig,
  type AgentHostBounds,
} from "@workspace/agent-runtime";
import { redactSecretText } from "@workspace/gateway-contracts";
import { createPorosMcpServer } from "./server.js";

export interface StartStdioOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly hostBounds?: Partial<AgentHostBounds>;
  readonly stderr?: { write(chunk: string): unknown };
}

export interface RunningStdioServer {
  readonly handle: StdioServerHandle;
  readonly shutdown: () => Promise<void>;
}

function writeDiagnostic(
  stderr: { write(chunk: string): unknown },
  message: string,
  secrets: readonly string[],
) {
  stderr.write(`[poros-mcp] ${redactSecretText(message, secrets)}\n`);
}

export function startPorosStdioServer(
  options: StartStdioOptions = {},
): RunningStdioServer {
  const env = options.env ?? process.env;
  const stderr = options.stderr ?? process.stderr;
  const rawSecrets = [env.POROS_GATEWAY_TOKEN].filter(
    (value): value is string => Boolean(value),
  );

  // External agent MCP defaults to Gateway mode (never silently falling back to Direct).
  // Direct and Fixture modes require explicit POROS_EXECUTION_MODE opt-in.
  const executionConfig = resolveExecutionConfig({
    env,
    defaultMode: "gateway",
    allowDirectMode: true,
    allowFixtureMode: true,
    deferMissingGatewayCredentials: true,
  });

  const oauthExtensionBoundary =
    executionConfig.mode === "gateway"
      ? "Gateway Bearer token authentication is configured via the local stdio runtime environment. OAuth is not enabled on stdio transport."
      : executionConfig.mode === "direct"
        ? "Direct local stdio mode uses provider credentials from the runtime environment. Host authentication and OAuth are not enabled."
        : "Offline fixture stdio mode uses synthetic data without host authentication or OAuth.";

  const runtime = createAgentRuntime({
    executionConfig,
    availableExecutionModes: ["gateway", "direct", "fixture"],
    hostBounds: options.hostBounds,
    directEnv: executionConfig.mode === "direct" ? env : undefined,
    authMetadata: {
      required: executionConfig.mode === "gateway",
      scheme: executionConfig.mode === "gateway" ? "bearer-token" : "none",
      credentialSource:
        executionConfig.mode === "gateway" ? "runtime-environment" : "none",
      oauthSupported: false,
      oauthExtensionBoundary,
    },
    version: POROS_VERSION,
  });

  const secrets = runtime.getRedactSecrets();
  const allSecrets = [...new Set([...rawSecrets, ...secrets])];

  if (executionConfig.mode === "gateway" && executionConfig.gateway === null) {
    writeDiagnostic(
      stderr,
      `Gateway configuration incomplete: ${executionConfig.configError} Search and provider-list calls will fail until POROS_GATEWAY_URL and POROS_GATEWAY_TOKEN are configured.`,
      allSecrets,
    );
  } else {
    writeDiagnostic(
      stderr,
      `Started Poros MCP v${POROS_VERSION} over stdio (mode=${executionConfig.mode}).`,
      allSecrets,
    );
  }

  const shutdownController = new AbortController();

  const handle = serveStdio(
    () =>
      createPorosMcpServer({
        runtime,
        shutdownSignal: shutdownController.signal,
      }),
    {
      legacy: "serve",
      onerror: (error) => {
        writeDiagnostic(
          stderr,
          `Transport error: ${error.message || "unknown error"}`,
          allSecrets,
        );
      },
    },
  );

  let closing: Promise<void> | undefined;
  const shutdown = () => {
    if (!closing) {
      shutdownController.abort(
        new DOMException("Server shutting down", "AbortError"),
      );
      closing = handle.close().catch(() => {});
    }
    return closing;
  };

  return { handle, shutdown };
}

export async function runStdioCli(): Promise<void> {
  const env = process.env;
  const secrets = [env.POROS_GATEWAY_TOKEN].filter((value): value is string =>
    Boolean(value),
  );

  let running: RunningStdioServer;
  try {
    running = startPorosStdioServer({ env });
  } catch (error) {
    const message =
      error instanceof AgentRuntimeError
        ? error.message
        : "Failed to start Poros MCP stdio server.";
    writeDiagnostic(process.stderr, message, secrets);
    process.exitCode = 2;
    return;
  }

  const onSignal = (signal: NodeJS.Signals) => {
    writeDiagnostic(
      process.stderr,
      `Received ${signal}; cancelling active searches and shutting down.`,
      secrets,
    );
    void running.shutdown().finally(() => {
      process.exit(0);
    });
  };

  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
}
