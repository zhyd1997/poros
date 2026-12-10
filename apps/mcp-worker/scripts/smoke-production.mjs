#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { GatewayClient } from "@workspace/gateway-client";
import {
  GATEWAY_CONTRACT_MIN_REQUIRED,
  GATEWAY_CONTRACT_VERSION,
  healthResponseSchema,
  isGatewayContractCompatible,
  mcpHealthResponseSchema,
  redactSecretText,
} from "@workspace/gateway-contracts";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const REQUIRED_TOOLS = [
  "poros_get_capabilities",
  "poros_list_providers",
  "poros_search",
  "poros_validate_request",
];

export class SmokeConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "SmokeConfigError";
  }
}

export class SmokeCheckError extends Error {
  constructor(step, message) {
    super(`[${step}] ${message}`);
    this.name = "SmokeCheckError";
    this.step = step;
  }
}

function validateEndpointUrl(raw, name, allowInsecureLocal) {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || !URL.canParse(trimmed)) {
    throw new SmokeConfigError(`${name} must be a valid URL.`);
  }
  const url = new URL(trimmed);
  if (url.username || url.password || url.search || url.hash) {
    throw new SmokeConfigError(
      `${name} must not contain credentials, query params, or fragments.`,
    );
  }
  if (url.protocol === "http:") {
    const isLoopback = LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
    if (!allowInsecureLocal || !isLoopback) {
      throw new SmokeConfigError(
        `${name} must use HTTPS (plain HTTP requires loopback + POROS_SMOKE_ALLOW_INSECURE_LOCAL=true).`,
      );
    }
  } else if (url.protocol !== "https:") {
    throw new SmokeConfigError(`${name} must use HTTPS.`);
  }
  return url;
}

export function normalizeSmokeEndpoints(env) {
  const allowInsecureLocal =
    String(env.POROS_SMOKE_ALLOW_INSECURE_LOCAL ?? "")
      .trim()
      .toLowerCase() === "true";

  const gatewayUrl = validateEndpointUrl(
    env.POROS_GATEWAY_URL,
    "POROS_GATEWAY_URL",
    allowInsecureLocal,
  );
  const mcpUrlInput = validateEndpointUrl(
    env.POROS_MCP_URL,
    "POROS_MCP_URL",
    allowInsecureLocal,
  );

  const token =
    typeof env.POROS_GATEWAY_TOKEN === "string"
      ? env.POROS_GATEWAY_TOKEN.trim()
      : "";
  if (!token || token.length < 8) {
    throw new SmokeConfigError(
      "POROS_GATEWAY_TOKEN must be set to a valid scoped Gateway Bearer token.",
    );
  }

  const rawTimeout = env.POROS_SMOKE_TIMEOUT_MS?.trim();
  const timeoutMs = rawTimeout ? Number(rawTimeout) : 15_000;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1000 ||
    timeoutMs > 60_000
  ) {
    throw new SmokeConfigError(
      "POROS_SMOKE_TIMEOUT_MS must be an integer between 1000 and 60000.",
    );
  }

  const enableRealSearch =
    String(env.POROS_SMOKE_ENABLE_REAL_SEARCH ?? "")
      .trim()
      .toLowerCase() === "true";
  const searchProvider = env.POROS_SMOKE_SEARCH_PROVIDER?.trim() || undefined;
  const searchQuery =
    env.POROS_SMOKE_SEARCH_QUERY?.trim() || "Software Engineer";

  const gatewayBaseUrl = gatewayUrl.href.replace(/\/+$/, "");
  const mcpOrigin = mcpUrlInput.origin;
  const mcpEndpointUrl =
    mcpUrlInput.pathname === "/" || mcpUrlInput.pathname === ""
      ? `${mcpOrigin}/mcp`
      : mcpUrlInput.href.replace(/\/+$/, "");

  return {
    gatewayBaseUrl,
    gatewayHealthUrl: `${gatewayBaseUrl}/health`,
    mcpHealthUrl: `${mcpOrigin}/health`,
    mcpEndpointUrl,
    token,
    allowInsecureLocal,
    timeoutMs,
    enableRealSearch,
    searchProvider,
    searchQuery,
  };
}

/**
 * Parse JSON-RPC payloads from an SSE (`text/event-stream`) response body.
 */
export function parseSseJsonRpcMessages(sseText) {
  const normalized = sseText.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  const messages = [];

  for (const block of blocks) {
    if (!block.trim()) continue;
    const dataLines = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload) continue;
    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      throw new Error("Invalid JSON payload inside SSE data frame.");
    }
    messages.push(parsed);
  }
  return messages;
}

/**
 * Parse a Streamable HTTP MCP response supporting both `application/json` and
 * `text/event-stream` framing, and validate that at least one JSON-RPC 2.0
 * message was returned.
 */
export async function parseMcpRpcResponse(response) {
  const contentType =
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ??
    "";
  const bodyText = await response.text();

  if (contentType === "application/json") {
    let parsed;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      throw new Error("MCP endpoint returned invalid JSON body.");
    }
    return {
      framing: "json",
      messages: Array.isArray(parsed) ? parsed : [parsed],
    };
  }

  if (contentType === "text/event-stream") {
    const messages = parseSseJsonRpcMessages(bodyText);
    if (messages.length === 0) {
      throw new Error("MCP SSE response contained no JSON-RPC data frames.");
    }
    return { framing: "sse", messages };
  }

  throw new Error(
    `Unexpected MCP response Content-Type: ${contentType || "(missing)"}.`,
  );
}

function createStepSignal(parentSignal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return parentSignal
    ? AbortSignal.any([parentSignal, timeoutSignal])
    : timeoutSignal;
}

async function boundedFetch(fetchImpl, url, init, parentSignal, timeoutMs) {
  const signal = createStepSignal(parentSignal, timeoutMs);
  return fetchImpl(url, {
    ...init,
    signal,
    redirect: "manual",
    credentials: "omit",
  });
}

function assertNoSecretLeak(value, secrets, step) {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of secrets) {
    if (secret && serialized.includes(secret)) {
      throw new SmokeCheckError(
        step,
        "Response output unexpectedly contained a secret credential.",
      );
    }
  }
}

export async function runProductionSmokeTest(options = {}) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const signal = options.signal;
  const log = options.log ?? ((line) => console.log(line));

  const config = normalizeSmokeEndpoints(env);
  const secrets = [config.token];
  const safeLog = (line) => log(redactSecretText(line, secrets));
  const results = [];

  async function runStep(name, fn) {
    if (signal?.aborted) {
      throw new DOMException("Smoke test cancelled.", "AbortError");
    }
    const start = Date.now();
    try {
      const detail = await fn();
      const durationMs = Math.max(0, Date.now() - start);
      const safeDetail = detail ? redactSecretText(detail, secrets) : "";
      results.push({ name, status: "pass", durationMs, detail: safeDetail });
      safeLog(
        `PASS  [${name}] (${durationMs}ms)${safeDetail ? ` — ${safeDetail}` : ""}`,
      );
    } catch (error) {
      const durationMs = Math.max(0, Date.now() - start);
      const rawMsg =
        error instanceof Error ? error.message : "Unexpected smoke test error";
      const safeMsg = redactSecretText(rawMsg, secrets);
      results.push({ name, status: "fail", durationMs, detail: safeMsg });
      safeLog(`FAIL  [${name}] (${durationMs}ms) — ${safeMsg}`);
      if (error instanceof SmokeCheckError) throw error;
      throw new SmokeCheckError(name, safeMsg);
    }
  }

  let gatewayCapabilities;
  let listedProviders;

  // 1. Gateway /health
  await runStep("gateway.health", async () => {
    const res = await boundedFetch(
      fetchImpl,
      config.gatewayHealthUrl,
      { method: "GET", headers: { Accept: "application/json" } },
      signal,
      config.timeoutMs,
    );
    if (res.status !== 200) {
      throw new SmokeCheckError(
        "gateway.health",
        `Expected HTTP 200, received HTTP ${res.status}.`,
      );
    }
    const data = await res.json();
    const parsed = healthResponseSchema.safeParse(data);
    if (!parsed.success) {
      throw new SmokeCheckError(
        "gateway.health",
        "Gateway /health payload failed schema validation.",
      );
    }
    const identity = [
      parsed.data.appVersion ? `appVersion=${parsed.data.appVersion}` : null,
      parsed.data.contractVersion
        ? `contractVersion=${parsed.data.contractVersion}`
        : null,
      parsed.data.gitSha ? `gitSha=${parsed.data.gitSha}` : null,
    ]
      .filter(Boolean)
      .join(", ");
    return `status=${parsed.data.status}, apiVersion=${parsed.data.apiVersion}${identity ? `, ${identity}` : ""}`;
  });

  // 2. MCP Worker /health
  await runStep("mcp.health", async () => {
    const res = await boundedFetch(
      fetchImpl,
      config.mcpHealthUrl,
      { method: "GET", headers: { Accept: "application/json" } },
      signal,
      config.timeoutMs,
    );
    if (res.status !== 200) {
      throw new SmokeCheckError(
        "mcp.health",
        `Expected HTTP 200, received HTTP ${res.status}.`,
      );
    }
    const data = await res.json();
    const parsed = mcpHealthResponseSchema.safeParse(data);
    if (!parsed.success) {
      throw new SmokeCheckError(
        "mcp.health",
        "MCP Worker /health payload did not match expected schema.",
      );
    }
    return `status=${parsed.data.status}, service=${parsed.data.service}, version=${parsed.data.version}${parsed.data.contractVersion ? `, contractVersion=${parsed.data.contractVersion}` : ""}`;
  });

  // 3. Gateway /v1/capabilities with valid Bearer auth
  await runStep("gateway.capabilities", async () => {
    const client = new GatewayClient(
      {
        baseUrl: config.gatewayBaseUrl,
        token: config.token,
        allowInsecureLocalhost: config.allowInsecureLocal,
        timeoutMs: config.timeoutMs,
      },
      { fetch: fetchImpl },
    );
    gatewayCapabilities = await client.capabilities(
      createStepSignal(signal, config.timeoutMs),
    );
    assertNoSecretLeak(gatewayCapabilities, secrets, "gateway.capabilities");
    const compatibility = isGatewayContractCompatible({
      clientMinContractVersion: GATEWAY_CONTRACT_MIN_REQUIRED,
      serverContractVersion: gatewayCapabilities.contractVersion,
    });
    if (!compatibility.compatible) {
      throw new SmokeCheckError(
        "gateway.capabilities",
        compatibility.reason ??
          "Gateway contractVersion is incompatible with this smoke client.",
      );
    }
    return `principalId=${gatewayCapabilities.principalId}, providers=${gatewayCapabilities.providers.length}, contractVersion=${gatewayCapabilities.contractVersion ?? "baseline"}, expected=${GATEWAY_CONTRACT_VERSION}`;
  });

  // 4. Rejection of missing and invalid authentication on /mcp
  await runStep("mcp.auth.reject_unauthenticated", async () => {
    const missingRes = await boundedFetch(
      fetchImpl,
      config.mcpEndpointUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 901,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "poros-smoke", version: "0.3.4" },
          },
        }),
      },
      signal,
      config.timeoutMs,
    );
    if (missingRes.status !== 401) {
      throw new SmokeCheckError(
        "mcp.auth.reject_unauthenticated",
        `Expected HTTP 401 for missing Authorization header, received HTTP ${missingRes.status}.`,
      );
    }
    const missingBody = await missingRes.json();
    if (missingBody?.error?.code !== "AUTHENTICATION_FAILED") {
      throw new SmokeCheckError(
        "mcp.auth.reject_unauthenticated",
        "Missing-auth 401 body did not contain AUTHENTICATION_FAILED.",
      );
    }
    if (!missingRes.headers.get("www-authenticate")?.includes("Bearer")) {
      throw new SmokeCheckError(
        "mcp.auth.reject_unauthenticated",
        "Missing-auth 401 response omitted WWW-Authenticate: Bearer header.",
      );
    }

    const invalidRes = await boundedFetch(
      fetchImpl,
      config.mcpEndpointUrl,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer pgw_smoke_invalid_token_000000000000",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 902,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "poros-smoke", version: "0.3.4" },
          },
        }),
      },
      signal,
      config.timeoutMs,
    );
    if (invalidRes.status !== 401) {
      throw new SmokeCheckError(
        "mcp.auth.reject_unauthenticated",
        `Expected HTTP 401 for invalid Bearer token, received HTTP ${invalidRes.status}.`,
      );
    }
    const invalidBody = await invalidRes.json();
    if (invalidBody?.error?.code !== "AUTHENTICATION_FAILED") {
      throw new SmokeCheckError(
        "mcp.auth.reject_unauthenticated",
        "Invalid-token 401 body did not contain AUTHENTICATION_FAILED.",
      );
    }
    return "missing=401, invalid=401";
  });

  // 5. Raw Streamable HTTP MCP initialize JSON-RPC check (validating JSON & SSE framing)
  await runStep("mcp.initialize.jsonrpc", async () => {
    const res = await boundedFetch(
      fetchImpl,
      config.mcpEndpointUrl,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "poros-smoke", version: "0.3.4" },
          },
        }),
      },
      signal,
      config.timeoutMs,
    );
    if (res.status !== 200) {
      throw new SmokeCheckError(
        "mcp.initialize.jsonrpc",
        `Expected HTTP 200, received HTTP ${res.status}.`,
      );
    }
    const { framing, messages } = await parseMcpRpcResponse(res);
    assertNoSecretLeak(messages, secrets, "mcp.initialize.jsonrpc");
    const initReply = messages.find(
      (msg) => msg && msg.jsonrpc === "2.0" && msg.id === 1,
    );
    if (!initReply || initReply.error || !initReply.result) {
      throw new SmokeCheckError(
        "mcp.initialize.jsonrpc",
        "Initialize response lacked a valid JSON-RPC 2.0 result object.",
      );
    }
    const serverInfo = initReply.result.serverInfo;
    if (
      typeof initReply.result.protocolVersion !== "string" ||
      !initReply.result.capabilities?.tools ||
      serverInfo?.name !== "poros" ||
      typeof serverInfo?.version !== "string"
    ) {
      throw new SmokeCheckError(
        "mcp.initialize.jsonrpc",
        "Initialize JSON-RPC result missing expected serverInfo or tool capabilities.",
      );
    }
    return `framing=${framing}, protocolVersion=${initReply.result.protocolVersion}, server=${serverInfo.name}@${serverInfo.version}`;
  });

  // 6-9. Official MCP TypeScript SDK client checks
  const sdkFetch = async (input, init) => {
    const req =
      input instanceof Request ? input : new Request(String(input), init);
    const headers = new Headers(req.headers);
    headers.set("Authorization", `Bearer ${config.token}`);
    const stepSignal = createStepSignal(signal, config.timeoutMs);
    const combinedSignal = req.signal
      ? AbortSignal.any([req.signal, stepSignal])
      : stepSignal;
    return fetchImpl(
      new Request(req, {
        headers,
        signal: combinedSignal,
        redirect: "manual",
        credentials: "omit",
      }),
    );
  };

  const transport = new StreamableHTTPClientTransport(
    new URL(config.mcpEndpointUrl),
    { fetch: sdkFetch },
  );
  const client = new Client({
    name: "poros-production-smoke",
    version: "0.3.4",
  });

  try {
    // 6. SDK connect + tool discovery
    await runStep("mcp.tools.list", async () => {
      await client.connect(transport);
      const { tools } = await client.listTools();
      assertNoSecretLeak(tools, secrets, "mcp.tools.list");
      const names = tools.map((t) => t.name).sort();
      for (const required of REQUIRED_TOOLS) {
        if (!names.includes(required)) {
          throw new SmokeCheckError(
            "mcp.tools.list",
            `Missing required MCP tool: ${required}.`,
          );
        }
      }
      return `tools=${names.join(",")}`;
    });

    // 7. poros_list_providers (zero upstream credits)
    await runStep("mcp.tool.poros_list_providers", async () => {
      const res = await client.callTool({
        name: "poros_list_providers",
        arguments: {},
      });
      assertNoSecretLeak(res, secrets, "mcp.tool.poros_list_providers");
      if (res.isError) {
        throw new SmokeCheckError(
          "mcp.tool.poros_list_providers",
          "poros_list_providers returned isError=true.",
        );
      }
      const sc = res.structuredContent;
      if (
        !sc ||
        sc.executionMode !== "gateway" ||
        sc.principalId !== gatewayCapabilities.principalId ||
        !Array.isArray(sc.providers)
      ) {
        throw new SmokeCheckError(
          "mcp.tool.poros_list_providers",
          "poros_list_providers structuredContent failed validation.",
        );
      }
      listedProviders = sc.providers;
      const available = listedProviders
        .filter(
          (p) => p.authorized && p.available && p.operations.includes("search"),
        )
        .map((p) => p.id);
      return `principalId=${sc.principalId}, availableSearchProviders=${available.join(",") || "none"}`;
    });

    // 8. poros_validate_request (zero upstream credits)
    await runStep("mcp.tool.poros_validate_request", async () => {
      const readyProvider = listedProviders.find(
        (p) =>
          p.authorized &&
          p.available &&
          !p.requiresConfig &&
          p.operations.includes("search"),
      );
      const fallbackAuthorized = listedProviders.find(
        (p) => p.authorized && p.operations.includes("search"),
      );
      const targetProvider =
        readyProvider?.id ?? fallbackAuthorized?.id ?? "exa";

      const res = await client.callTool({
        name: "poros_validate_request",
        arguments: {
          query: config.searchQuery,
          providers: [targetProvider],
          execution: {
            maxResults: 3,
            requestBudget: 1,
            totalRequestBudget: 1,
            retries: 0,
          },
          response: {
            projection: "compact",
            maxResponseBytes: 16_384,
          },
        },
      });
      assertNoSecretLeak(res, secrets, "mcp.tool.poros_validate_request");
      if (res.isError) {
        throw new SmokeCheckError(
          "mcp.tool.poros_validate_request",
          "poros_validate_request returned isError=true.",
        );
      }
      const sc = res.structuredContent;
      if (
        !sc ||
        sc.validationScope?.local !== true ||
        sc.validationScope?.gateway !== true ||
        typeof sc.valid !== "boolean"
      ) {
        throw new SmokeCheckError(
          "mcp.tool.poros_validate_request",
          "poros_validate_request structuredContent did not confirm local + gateway validation.",
        );
      }
      if (readyProvider && !sc.valid) {
        throw new SmokeCheckError(
          "mcp.tool.poros_validate_request",
          `Expected valid=true for available provider "${readyProvider.id}".`,
        );
      }
      return `provider=${targetProvider}, valid=${sc.valid}, gatewayValidated=${sc.validationScope.gateway}`;
    });

    // 9. Bounded real search (strictly opt-in)
    if (!config.enableRealSearch) {
      results.push({
        name: "mcp.tool.poros_search.opt_in",
        status: "skipped",
        durationMs: 0,
        detail:
          "Skipped by default to avoid paid upstream requests (set POROS_SMOKE_ENABLE_REAL_SEARCH=true and POROS_SMOKE_SEARCH_PROVIDER=<authorized-provider> to opt in).",
      });
      safeLog(
        "SKIP  [mcp.tool.poros_search.opt_in] — disabled by default (zero paid upstream requests dispatched).",
      );
    } else {
      await runStep("mcp.tool.poros_search.opt_in", async () => {
        if (!config.searchProvider) {
          throw new SmokeConfigError(
            "POROS_SMOKE_SEARCH_PROVIDER must be set explicitly when POROS_SMOKE_ENABLE_REAL_SEARCH=true.",
          );
        }
        const entry = listedProviders.find(
          (p) => p.id === config.searchProvider,
        );
        if (
          !entry ||
          !entry.authorized ||
          !entry.available ||
          !entry.operations.includes("search")
        ) {
          throw new SmokeCheckError(
            "mcp.tool.poros_search.opt_in",
            `Provider "${config.searchProvider}" is not authorized and available for search on this principal.`,
          );
        }

        const res = await client.callTool({
          name: "poros_search",
          arguments: {
            query: config.searchQuery,
            providers: [config.searchProvider],
            execution: {
              maxResults: 3,
              requestBudget: 1,
              totalRequestBudget: 1,
              retries: 0,
            },
            response: {
              projection: "compact",
              maxResponseBytes: 16_384,
            },
          },
        });
        assertNoSecretLeak(res, secrets, "mcp.tool.poros_search.opt_in");
        if (res.isError) {
          throw new SmokeCheckError(
            "mcp.tool.poros_search.opt_in",
            "Bounded real search returned isError=true.",
          );
        }
        const sc = res.structuredContent;
        if (
          !sc ||
          sc.schemaVersion !== 1 ||
          !["complete", "partial"].includes(sc.metadata?.status) ||
          !Array.isArray(sc.opportunities) ||
          sc.opportunities.length > 3 ||
          (sc.metadata?.usage?.requests ?? 0) > 1
        ) {
          throw new SmokeCheckError(
            "mcp.tool.poros_search.opt_in",
            "Bounded search result violated schema, status, result limit, or request budget assertions.",
          );
        }
        return `provider=${config.searchProvider}, status=${sc.metadata.status}, projection=${sc.metadata.projection ?? "full"}, opportunities=${sc.opportunities.length}, requests=${sc.metadata.usage.requests}`;
      });
    }
  } finally {
    await client.close().catch(() => {});
  }

  return { ok: true, results };
}

async function main() {
  const controller = new AbortController();
  const onSignal = () => {
    controller.abort(new DOMException("Cancelled by signal", "AbortError"));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    await runProductionSmokeTest({ signal: controller.signal });
    console.log("PASS: Poros production MCP smoke verification completed.");
    process.exitCode = 0;
  } catch (error) {
    const token = process.env.POROS_GATEWAY_TOKEN?.trim();
    const secrets = token ? [token] : [];
    const message = redactSecretText(
      error instanceof Error ? error.message : String(error),
      secrets,
    );
    if (controller.signal.aborted) {
      console.error(`CANCELLED: ${message}`);
      process.exitCode = 130;
    } else if (error instanceof SmokeConfigError) {
      console.error(`CONFIG ERROR: ${message}`);
      process.exitCode = 2;
    } else {
      console.error(`SMOKE FAILED: ${message}`);
      process.exitCode = 1;
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
