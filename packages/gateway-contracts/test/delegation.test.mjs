import assert from "node:assert/strict";
import test from "node:test";
import {
  delegationBodyHash,
  signDelegation,
  verifyDelegation,
} from "../dist/index.js";
test("delegations are signed for an issuer, Gateway, operation and 30 second window", async () => {
  const { publicKey, privateKey } = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const now = Date.now(),
    path = "/v1/providers/mock/execute";
  const claims = {
    iss: "https://mcp.example",
    aud: "gateway-fixture",
    sub: "member",
    method: "POST",
    path,
    kid: "v1",
    scope: "poros:search",
    exp: now + 30000,
    body: await delegationBodyHash("{}"),
  };
  const secret = await crypto.subtle.exportKey("jwk", privateKey);
  const policy = {
    issuer: claims.iss,
    audience: claims.aud,
    keys: JSON.stringify({
      v1: await crypto.subtle.exportKey("jwk", publicKey),
    }),
  };
  const header = await signDelegation(claims, secret);
  assert.deepEqual(
    await verifyDelegation(header, policy, "POST", path, now),
    claims,
  );
  for (const [presented, config, method, route, time] of [
    [header, { ...policy, issuer: "elsewhere" }, "POST", path, now],
    [header, { ...policy, audience: "other" }, "POST", path, now],
    [header, { ...policy, keys: "{}" }, "POST", path, now],
    [header, policy, "POST", path, now + 30000],
    [header, policy, "GET", path, now],
    [header, policy, "POST", "/v1/providers/exa/execute", now],
    [
      header.replace(/\.(.)/, (_, ch) => (ch === "A" ? ".B" : ".A")),
      policy,
      "POST",
      path,
      now,
    ],
    [
      await signDelegation({ ...claims, scope: "poros:read" }, secret),
      policy,
      "POST",
      path,
      now,
    ],
  ])
    assert.equal(
      await verifyDelegation(presented, config, method, route, time),
      null,
    );
});
