// Discovery is read-only. Set POROS_OAUTH_ACCESS_TOKEN to also run authenticated
// SDK discovery. Interactive consent is performed by the operator's Agent.
import assert from "node:assert/strict";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";

const endpoint = new URL(process.env.POROS_MCP_URL);
assert.equal(endpoint.protocol, "https:");
assert.equal(endpoint.href, endpoint.origin + "/mcp");
const metadata = endpoint.origin + "/.well-known/oauth-protected-resource/mcp";
const options = { redirect: "error", signal: AbortSignal.timeout(15000) };
const challenge = await fetch(endpoint, { ...options, method: "POST" });
assert.equal(challenge.status, 401);
assert.ok(
  challenge.headers
    .get("www-authenticate")
    ?.includes('resource_metadata="' + metadata + '"'),
);
assert.ok(
  challenge.headers
    .get("www-authenticate")
    ?.includes('scope="poros:read poros:search offline_access"'),
);
const resource = await (await fetch(metadata, options)).json();
assert.equal(resource.resource, endpoint.href);
assert.deepEqual(resource.authorization_servers, [endpoint.origin]);
assert.deepEqual(resource.scopes_supported, ["poros:read", "poros:search"]);
assert.deepEqual(resource.bearer_methods_supported, ["header"]);
const as = await (
  await fetch(
    endpoint.origin + "/.well-known/oauth-authorization-server",
    options,
  )
).json();
assert.equal(as.issuer, endpoint.origin);
assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
assert.equal(as.registration_endpoint, endpoint.origin + "/oauth/register");
assert.deepEqual(as.scopes_supported, [
  "poros:read",
  "poros:search",
  "offline_access",
]);
console.log(
  "PASS OAuth protected resource, challenge and authorization server discovery",
);
if (process.env.POROS_OAUTH_ACCESS_TOKEN) {
  const client = new Client({ name: "poros-oauth-smoke", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(endpoint, {
        requestInit: {
          headers: {
            authorization: "Bearer " + process.env.POROS_OAUTH_ACCESS_TOKEN,
          },
          redirect: "error",
          signal: options.signal,
        },
      }),
    );
    const tools = await client.listTools();
    assert.ok(tools.tools.some((t) => t.name === "poros_search"));
    for (const name of ["poros_get_capabilities", "poros_list_providers"]) {
      const result = await client.callTool({ name, arguments: {} });
      assert.ok(!result.isError);
    }
    console.log(
      "PASS authenticated initialization, tool and provider discovery",
    );
  } finally {
    await client.close();
  }
}
