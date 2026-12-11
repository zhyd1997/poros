import { z } from "zod";
import { gatewayErrorEnvelopeSchema } from "./errors.js";
import {
  GATEWAY_API_VERSION,
  capabilitiesResponseSchema,
  gatewayExecuteRequestSchema,
  gatewayExecuteResponseSchema,
  gatewayProviderIdSchema,
  healthResponseSchema,
} from "./schemas.js";

function toSchemaObject(schema: z.ZodType): Record<string, unknown> {
  const jsonSchema = z.toJSONSchema(schema, {
    target: "draft-2020-12",
    io: "input",
  }) as Record<string, unknown>;
  const { $schema: _ignored, ...rest } = jsonSchema;
  return rest;
}

function toOutputSchemaObject(schema: z.ZodType): Record<string, unknown> {
  const jsonSchema = z.toJSONSchema(schema, {
    target: "draft-2020-12",
    io: "output",
  }) as Record<string, unknown>;
  const { $schema: _ignored, ...rest } = jsonSchema;
  return rest;
}

export interface GatewayOpenApiDocument {
  openapi: "3.1.0";
  info: {
    title: string;
    version: string;
    description: string;
  };
  components: {
    securitySchemes: Record<string, unknown>;
    schemas: Record<string, Record<string, unknown>>;
  };
  paths: Record<string, unknown>;
}

/**
 * Generate the Gateway's OpenAPI 3.1.0 document directly from the shared Zod
 * schemas (single source of truth; no manually duplicated contract definitions).
 */
export function buildGatewayOpenApiDocument(): GatewayOpenApiDocument {
  const errorResponseRef = {
    content: {
      "application/json": {
        schema: { $ref: "#/components/schemas/GatewayErrorEnvelope" },
      },
    },
  };

  return {
    openapi: "3.1.0",
    info: {
      title: "Poros Trusted Provider Gateway API",
      version: GATEWAY_API_VERSION,
      description:
        "Versioned trusted provider execution boundary isolating upstream job-search credentials from external clients and agents.",
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description:
            "Operator-provisioned high-entropy Poros Gateway Bearer token (Authorization: Bearer <POROS_GATEWAY_TOKEN>).",
        },
        mcpDelegation: {
          type: "http",
          scheme: "Poros-Delegation",
          description:
            "Internal per-request credential signed by an operator-authorized MCP Worker.",
        },
      },
      schemas: {
        HealthResponse: toOutputSchemaObject(healthResponseSchema),
        CapabilitiesResponse: toOutputSchemaObject(capabilitiesResponseSchema),
        ProviderId: toSchemaObject(gatewayProviderIdSchema),
        GatewayExecuteRequest: toSchemaObject(gatewayExecuteRequestSchema),
        GatewayExecuteResponse: toOutputSchemaObject(
          gatewayExecuteResponseSchema,
        ),
        GatewayErrorEnvelope: toOutputSchemaObject(gatewayErrorEnvelopeSchema),
      },
    },
    paths: {
      "/health": {
        get: {
          operationId: "getHealth",
          summary: "Minimal service liveness check",
          responses: {
            "200": {
              description: "Service is live",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/HealthResponse" },
                },
              },
            },
          },
        },
      },
      "/v1/capabilities": {
        get: {
          operationId: "getCapabilities",
          summary:
            "List providers, operations, and public limits available to the authenticated principal",
          security: [{ bearerAuth: [] }, { mcpDelegation: [] }],
          parameters: [
            {
              name: "Poros-Capability-Features",
              in: "header",
              schema: { type: "string", enum: ["profiles"] },
              description:
                "Opt in to the principal's allowedProfiles field (contract 1.2.0).",
            },
          ],
          responses: {
            "200": {
              description: "Caller-scoped provider capabilities",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/CapabilitiesResponse" },
                },
              },
            },
            "401": {
              description: "Authentication failed",
              ...errorResponseRef,
            },
            "429": {
              description: "Rate limit exceeded",
              ...errorResponseRef,
            },
            "500": {
              description: "Internal gateway error",
              ...errorResponseRef,
            },
          },
        },
      },
      "/v1/providers/{providerId}/execute": {
        post: {
          operationId: "executeProviderOperation",
          summary:
            "Execute a validated, authorized operation on a known provider",
          security: [{ bearerAuth: [] }, { mcpDelegation: [] }],
          parameters: [
            {
              name: "providerId",
              in: "path",
              required: true,
              schema: { $ref: "#/components/schemas/ProviderId" },
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/GatewayExecuteRequest" },
              },
            },
          },
          responses: {
            "200": {
              description: "Normalized provider execution result",
              content: {
                "application/json": {
                  schema: {
                    $ref: "#/components/schemas/GatewayExecuteResponse",
                  },
                },
              },
            },
            "400": {
              description: "Invalid request or unsupported operation",
              ...errorResponseRef,
            },
            "401": {
              description: "Authentication failed",
              ...errorResponseRef,
            },
            "403": {
              description: "Authorization failed",
              ...errorResponseRef,
            },
            "408": {
              description: "Request cancelled by caller",
              ...errorResponseRef,
            },
            "413": {
              description: "Request body exceeds Gateway limit",
              ...errorResponseRef,
            },
            "429": {
              description: "Gateway edge rate limit or daily quota exceeded",
              ...errorResponseRef,
            },
            "502": {
              description:
                "Upstream provider authentication, rate-limit, credit, invalid-request, or invalid-response failure",
              ...errorResponseRef,
            },
            "503": {
              description:
                "Provider, upstream service, rate-limit binding, or quota subsystem unavailable",
              ...errorResponseRef,
            },
            "504": {
              description: "Upstream provider timeout",
              ...errorResponseRef,
            },
            "500": {
              description: "Internal gateway error",
              ...errorResponseRef,
            },
          },
        },
      },
    },
  };
}
