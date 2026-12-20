import { Hono } from "hono";
import { authorizeAndValidateExecution } from "../execute/authorize-and-validate.js";
import { resolveExecutionCredentials } from "../execute/credentials.js";
import { dispatchUpstreamExecution } from "../execute/dispatch.js";
import { parseExecuteRequest } from "../execute/parse-request.js";
import { reserveExecutionQuota } from "../execute/quota.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";

export function createExecuteRoute(deps: GatewayRuntimeDeps) {
  const route = new Hono<GatewayAppEnv>();

  route.post("/:providerId/execute", async (c) => {
    const parsed = await parseExecuteRequest(c, deps);
    if (!parsed.ok) return parsed.response;

    const authorized = await authorizeAndValidateExecution(
      c,
      deps,
      parsed.value,
    );
    if (!authorized.ok) return authorized.response;

    const creds = await resolveExecutionCredentials(c, deps, parsed.value);
    if (!creds.ok) return creds.response;

    const reserved = await reserveExecutionQuota(c, deps, parsed.value);
    if (!reserved.ok) return reserved.response;

    return await dispatchUpstreamExecution({
      c,
      deps,
      ctx: parsed.value,
      credentials: creds.credentials,
      quota: reserved.handle,
    });
  });

  return route;
}
