import assert from "node:assert/strict";
import test from "node:test";
import {
  makeGreenhouseGatewayCaps,
  makeGatewayRuntime,
} from "./v053-runtime-regressions-helpers.mjs";

test("operation context: isolates principals across operations and retries after discovery failure", async () => {
  const seenTokens = [];
  let failOnce = true;
  const runtime = makeGatewayRuntime(async (url, init) => {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    const token = auth.replace(/^Bearer\s+/i, "");
    seenTokens.push(token);
    if (token === "pgw_flaky_token_0123456789abcdef" && failOnce) {
      failOnce = false;
      return new Response(
        JSON.stringify({
          error: { code: "UPSTREAM_UNAVAILABLE", message: "transient" },
        }),
        { status: 503, headers: { "content-type": "application/json" } },
      );
    }
    const base = makeGreenhouseGatewayCaps();
    return Response.json({
      ...base,
      principalId: token.includes("alpha")
        ? "principal-alpha"
        : "principal-beta",
      providers: base.providers.filter((p) => p.id === "mock"),
    });
  });

  const [alpha, beta] = await Promise.all([
    runtime.listProviders(
      { includeUnsupported: false },
      { gatewayToken: "pgw_alpha_token_0123456789abcdef" },
    ),
    runtime.listProviders(
      { includeUnsupported: false },
      { gatewayToken: "pgw_beta_token_0123456789abcdef" },
    ),
  ]);
  assert.equal(alpha.principalId, "principal-alpha");
  assert.equal(beta.principalId, "principal-beta");
  assert.equal(seenTokens.length, 2);

  // First call fails; subsequent call retries cleanly and succeeds (no sticky failure cache)
  await assert.rejects(
    () =>
      runtime.listProviders(
        { includeUnsupported: false },
        { gatewayToken: "pgw_flaky_token_0123456789abcdef" },
      ),
    (error) => error.code === "GATEWAY_UNAVAILABLE",
  );
  const retried = await runtime.listProviders(
    { includeUnsupported: false },
    { gatewayToken: "pgw_flaky_token_0123456789abcdef" },
  );
  assert.equal(retried.principalId, "principal-beta");
  assert.equal(seenTokens.length, 4);
});
