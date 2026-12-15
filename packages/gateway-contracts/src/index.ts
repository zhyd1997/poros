export {
  GATEWAY_ERROR_CODES,
  gatewayErrorCodeSchema,
  gatewayErrorDetailSchema,
  gatewayErrorEnvelopeSchema,
  gatewayErrorHttpStatus,
  gatewayErrorSourceSchema,
  gatewayErrorUsageSchema,
  gatewayTimeoutStageSchema,
  mapGatewayErrorToSearchError,
  type GatewayErrorCode,
  type GatewayErrorDetail,
  type GatewayErrorEnvelope,
  type GatewayErrorSource,
  type GatewayErrorUsage,
  type GatewayTimeoutStage,
} from "./errors.js";

export {
  GATEWAY_CONTRACT_BASELINE,
  GATEWAY_CONTRACT_COMPATIBILITY_MATRIX,
  GATEWAY_CONTRACT_MIN_REQUIRED,
  GATEWAY_CONTRACT_VERSION,
  gatewayContractVersionSchema,
  isGatewayContractCompatible,
  parseGatewayContractVersion,
  resolveGatewayContractVersion,
  type GatewayContractCompatibilityResult,
  type GatewayContractVersion,
  type ParsedSemver,
} from "./compatibility.js";

export {
  CURRENT_GATEWAY_CONTRACT_VERSION,
  FORBIDDEN_CLIENT_OPTION_KEYS,
  GATEWAY_API_VERSION,
  GATEWAY_LIMITS,
  capabilitiesResponseSchema,
  expandExecuteInputSchema,
  expandExecuteRequestSchema,
  expandExecuteResponseSchema,
  gatewayExecuteMetadataSchema,
  gatewayExecuteRequestSchema,
  gatewayExecuteResponseSchema,
  gatewayExpandDataSchema,
  gatewayOperationSchema,
  gatewayProviderCapabilitySchema,
  gatewayProviderCategorySchema,
  gatewayProviderIdSchema,
  gatewaySearchDataSchema,
  gatewaySearchErrorSchema,
  gatewayUsageMetricsSchema,
  healthResponseSchema,
  mcpHealthResponseSchema,
  providerCapabilitiesSummarySchema,
  searchExecuteInputSchema,
  searchExecuteRequestSchema,
  searchExecuteResponseSchema,
  serviceIdentityFieldsSchema,
  type CapabilitiesResponse,
  type ExpandExecuteInput,
  type ExpandExecuteRequest,
  type ExpandExecuteResponse,
  type GatewayExecuteMetadata,
  type GatewayExecuteRequest,
  type GatewayExecuteResponse,
  type GatewayExpandData,
  type GatewayOperation,
  type GatewayProviderCapability,
  type GatewayProviderCategory,
  type GatewaySearchData,
  type HealthResponse,
  type McpHealthResponse,
  type SearchExecuteInput,
  type SearchExecuteRequest,
  type SearchExecuteResponse,
  type ServiceIdentityFields,
} from "./schemas.js";

export {
  containsAnySecret,
  normalizeSecrets,
  redactSecretText,
  sanitizeOpportunitiesForGateway,
  type SanitizedOpportunitiesResult,
} from "./redaction.js";

export {
  buildGatewayOpenApiDocument,
  type GatewayOpenApiDocument,
} from "./openapi.js";

export { resolveServiceIdentity, type BuildIdentityEnv } from "./identity.js";

export { sanitizeCorrelationId } from "./correlation.js";
export {
  DELEGATION_ISSUANCE_TTL_MS,
  DELEGATION_MAX_TTL_MS,
  delegationBodyHash,
  signDelegation,
  verifyDelegation,
} from "./delegation.js";
