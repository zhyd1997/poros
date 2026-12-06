import { GATEWAY_API_VERSION } from "@workspace/gateway-contracts";
import { Hono } from "hono";
import type { GatewayAppEnv } from "../types.js";

export function createHealthRoute() {
  const route = new Hono<GatewayAppEnv>();
  route.get("/", (c) => {
    return c.json(
      {
        status: "ok" as const,
        apiVersion: GATEWAY_API_VERSION,
      },
      200,
    );
  });
  return route;
}
