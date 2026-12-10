import {
  GATEWAY_API_VERSION,
  healthResponseSchema,
} from "@workspace/gateway-contracts";
import { Hono } from "hono";
import { resolveGatewayIdentity } from "../identity.js";
import type { GatewayAppEnv } from "../types.js";

export function createHealthRoute() {
  const route = new Hono<GatewayAppEnv>();
  route.get("/", (c) => {
    const identity = resolveGatewayIdentity(c.env);
    const payload = healthResponseSchema.parse({
      status: "ok" as const,
      apiVersion: GATEWAY_API_VERSION,
      ...identity,
    });
    return c.json(payload, 200);
  });
  return route;
}
