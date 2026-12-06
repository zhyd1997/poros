import { createGatewayApp } from "./app.js";

export { QuotaCoordinator } from "./quota/coordinator.js";
export { createGatewayApp } from "./app.js";

const app = createGatewayApp();

export default {
  fetch(
    request: Request,
    env: CloudflareBindings,
    ctx: ExecutionContext,
  ): Response | Promise<Response> {
    return app.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<CloudflareBindings>;
