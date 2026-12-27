import type { FieldState, JobOpportunity, JobSource } from "../result.js";
import { sourceRequisitionScope } from "./identity.js";

export interface RecordedEvidence {
  field: string;
  excerpt: string;
  status: FieldState;
}

export interface EvidenceCollector {
  add(
    recordIndex: number,
    field: string,
    excerpt: string,
    status: FieldState,
  ): void;
  getForRecord(recordIndex: number): RecordedEvidence[];
}

export function createEvidenceCollector(): EvidenceCollector {
  const byRecord = new Map<number, RecordedEvidence[]>();

  return {
    add(recordIndex, field, excerpt, status) {
      const list = byRecord.get(recordIndex) ?? [];
      const exists = list.some(
        (e) =>
          e.field === field && e.excerpt === excerpt && e.status === status,
      );
      if (!exists) {
        list.push({ field, excerpt, status });
        byRecord.set(recordIndex, list);
      }
    },
    getForRecord(recordIndex) {
      return byRecord.get(recordIndex) ?? [];
    },
  };
}

/**
 * Assemble deduplicated source provenance preserving retrieval evidence and
 * conflict observations without silently discarding source evidence.
 */
export function assembleDedupedSources(
  records: readonly JobOpportunity[],
  evidence: EvidenceCollector,
): JobSource[] {
  const sourceMap = new Map<string, JobSource>();
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    const extras = evidence.getForRecord(i);
    for (const source of record.sources) {
      const mergedEvidence =
        record.sources.length === 1 && extras.length > 0
          ? [...source.evidence, ...extras]
          : [...source.evidence];
      const dedupedEvidence = [
        ...new Map(mergedEvidence.map((e) => [JSON.stringify(e), e])).values(),
      ];
      const enriched: JobSource = { ...source, evidence: dedupedEvidence };
      // Disputes are reapplied by key after merging. They do not distinguish observations.
      delete enriched.urlDisputed;
      delete enriched.postingIdDisputed;
      if (source.employerRequisitionId && records.length > 1) {
        enriched.requisitionScopeConfirmed =
          sourceRequisitionScope(record, source) !== null;
      }
      const key = JSON.stringify(enriched);
      if (!sourceMap.has(key)) sourceMap.set(key, enriched);
    }
  }
  return [...sourceMap.values()];
}
