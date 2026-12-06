import { buildGatewayOpenApiDocument } from "@workspace/gateway-contracts";
import { Hono } from "hono";
import type { GatewayAppEnv } from "../types.js";

export function createOpenApiRoute() {
  const route = new Hono<GatewayAppEnv>();
  const document = buildGatewayOpenApiDocument();
  route.get("/", (c) => {
    return c.json(document, 200);
  });
  return route;
}
