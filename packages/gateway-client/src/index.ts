export {
  GatewayConfigError,
  validateGatewayClientConfig,
  type GatewayClientConfig,
  type ValidatedGatewayClientConfig,
} from "./config.js";

export {
  GatewayClient,
  GatewayClientError,
  type GatewayClientDependencies,
  type GatewayClientFailureKind,
  type GatewayResponseMeta,
} from "./client.js";

export { sanitizeCorrelationId } from "@workspace/gateway-contracts";

export {
  createGatewayProviderExecutor,
  createGatewayQueryExpander,
  createGatewaySearchProvider,
  type GatewaySearchProviderConfig,
} from "./executor.js";
