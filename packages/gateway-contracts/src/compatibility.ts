import { z } from "zod";

/**
 * Wire-contract semver for the Trusted Provider Gateway.
 *
 * Distinct from:
 * - `GATEWAY_API_VERSION` (`"v1"` path / OpenAPI major)
 * - application release version (`POROS_VERSION` / package.json)
 * - MCP protocol versions negotiated by the MCP SDK
 *
 * 1.0.0 = baseline implied when an older Gateway omits `contractVersion`.
 * 1.1.0 = additive identity/compatibility metadata on health & capabilities.
 * 1.2.0 = signed request delegation and opt-in execution profile metadata.
 */
export const GATEWAY_CONTRACT_VERSION = "1.2.0" as const;
export const GATEWAY_CONTRACT_BASELINE = "1.0.0" as const;

/**
 * Minimum Gateway contract this release's MCP Worker / client requires.
 * Remains at baseline while 1.1.0 changes are additive-only so rolling
 * upgrades with older Gateways stay compatible.
 */
export const GATEWAY_CONTRACT_MIN_REQUIRED = GATEWAY_CONTRACT_BASELINE;

export const gatewayContractVersionSchema = z
  .string()
  .regex(/^\d+\.\d+\.\d+$/, "contractVersion must be semver MAJOR.MINOR.PATCH")
  .max(32);

export type GatewayContractVersion = z.infer<
  typeof gatewayContractVersionSchema
>;

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

export function parseGatewayContractVersion(
  raw: string | null | undefined,
): ParsedSemver | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!gatewayContractVersionSchema.safeParse(trimmed).success) return null;
  const parts = trimmed.split(".");
  if (parts.length !== 3) return null;
  const major = Number(parts[0]);
  const minor = Number(parts[1]);
  const patch = Number(parts[2]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  return { major, minor, patch };
}

/**
 * Resolve the effective Gateway contract version for compatibility checks.
 * Older Gateways that omit the field are treated as baseline 1.0.0.
 */
export function resolveGatewayContractVersion(
  raw: string | null | undefined,
): string {
  const parsed = parseGatewayContractVersion(raw);
  if (!parsed) return GATEWAY_CONTRACT_BASELINE;
  return `${parsed.major}.${parsed.minor}.${parsed.patch}`;
}

function isAtLeast(server: ParsedSemver, required: ParsedSemver): boolean {
  if (server.major !== required.major) return false;
  if (server.minor > required.minor) return true;
  if (server.minor < required.minor) return false;
  return server.patch >= required.patch;
}

export interface GatewayContractCompatibilityResult {
  readonly compatible: boolean;
  readonly clientMinContractVersion: string;
  readonly serverContractVersion: string;
  readonly reason?: string;
}

/**
 * Lightweight compatibility check between a client's minimum required contract
 * and a Gateway-advertised contract version.
 *
 * Rules:
 * - Same major required.
 * - Server must be >= client's minimum required version within that major.
 * - Missing server version resolves to baseline 1.0.0.
 * - Additive Gateway upgrades (higher minor/patch) remain compatible with older
 *   clients that require a lower minimum.
 */
export function isGatewayContractCompatible(params: {
  readonly clientMinContractVersion: string;
  readonly serverContractVersion?: string | null;
}): GatewayContractCompatibilityResult {
  const clientRaw = params.clientMinContractVersion.trim();
  const required = parseGatewayContractVersion(clientRaw);
  if (!required) {
    return {
      compatible: false,
      clientMinContractVersion: clientRaw,
      serverContractVersion: resolveGatewayContractVersion(
        params.serverContractVersion,
      ),
      reason: "Client minimum contractVersion is not a valid semver.",
    };
  }

  const serverVersion = resolveGatewayContractVersion(
    params.serverContractVersion,
  );
  const server = parseGatewayContractVersion(serverVersion)!;

  if (server.major !== required.major) {
    return {
      compatible: false,
      clientMinContractVersion: clientRaw,
      serverContractVersion: serverVersion,
      reason: `Gateway contract major ${server.major} is incompatible with required major ${required.major}.`,
    };
  }

  if (!isAtLeast(server, required)) {
    return {
      compatible: false,
      clientMinContractVersion: clientRaw,
      serverContractVersion: serverVersion,
      reason: `Gateway contract ${serverVersion} is older than required minimum ${clientRaw}.`,
    };
  }

  return {
    compatible: true,
    clientMinContractVersion: clientRaw,
    serverContractVersion: serverVersion,
  };
}

/**
 * Compatibility matrix covering adjacent rolling-upgrade combinations.
 */
export const GATEWAY_CONTRACT_COMPATIBILITY_MATRIX = [
  {
    id: "old-mcp-new-gateway",
    clientMinContractVersion: GATEWAY_CONTRACT_BASELINE,
    serverContractVersion: GATEWAY_CONTRACT_VERSION,
    compatible: true,
  },
  {
    id: "new-mcp-old-gateway-missing-metadata",
    clientMinContractVersion: GATEWAY_CONTRACT_MIN_REQUIRED,
    serverContractVersion: null,
    compatible: true,
  },
  {
    id: "new-mcp-old-gateway-explicit-baseline",
    clientMinContractVersion: GATEWAY_CONTRACT_MIN_REQUIRED,
    serverContractVersion: GATEWAY_CONTRACT_BASELINE,
    compatible: true,
  },
  {
    id: "new-mcp-new-gateway",
    clientMinContractVersion: GATEWAY_CONTRACT_MIN_REQUIRED,
    serverContractVersion: GATEWAY_CONTRACT_VERSION,
    compatible: true,
  },
  {
    id: "unsupported-major",
    clientMinContractVersion: "2.0.0",
    serverContractVersion: GATEWAY_CONTRACT_VERSION,
    compatible: false,
  },
  {
    id: "future-min-vs-baseline",
    clientMinContractVersion: "1.2.0",
    serverContractVersion: GATEWAY_CONTRACT_BASELINE,
    compatible: false,
  },
] as const;
