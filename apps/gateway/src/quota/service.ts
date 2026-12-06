import type {
  QuotaReservationInput,
  QuotaReservationResult,
} from "./coordinator.js";

export interface QuotaService {
  reserve(input: QuotaReservationInput): Promise<QuotaReservationResult>;
  markOutcome(
    reservationId: string,
    status: "completed" | "failed_upstream",
  ): Promise<void>;
}

export class QuotaUnavailableError extends Error {
  constructor(message = "Authoritative quota coordinator is unavailable.") {
    super(message);
    this.name = "QuotaUnavailableError";
  }
}

const GLOBAL_COORDINATOR_NAME = "global";

/**
 * Wrap the SQLite-backed `QuotaCoordinator` Durable Object with strict
 * fail-closed semantics: any infrastructure failure rejects the request before
 * upstream provider dispatch.
 */
export function createDurableObjectQuotaService(
  namespace:
    | DurableObjectNamespace<import("./coordinator.js").QuotaCoordinator>
    | undefined,
): QuotaService {
  return {
    async reserve(input): Promise<QuotaReservationResult> {
      if (!namespace) {
        throw new QuotaUnavailableError();
      }
      try {
        const stub = namespace.getByName(GLOBAL_COORDINATOR_NAME);
        return await stub.reserveQuota(input);
      } catch {
        throw new QuotaUnavailableError();
      }
    },
    async markOutcome(reservationId, status): Promise<void> {
      if (!namespace) return;
      try {
        const stub = namespace.getByName(GLOBAL_COORDINATOR_NAME);
        await stub.markReservationOutcome(reservationId, status);
      } catch {
        // Non-fatal post-dispatch status update; reservation was already recorded.
      }
    },
  };
}
