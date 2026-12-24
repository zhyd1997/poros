# Mapping Host Memory & Candidate Preferences to Poros Contracts

Poros does not store user memory or profiles. Translate relevant attributes from your host context strictly into supported `@workspace/core` fields, and handle unsupported subjective criteria in your own reasoning layer after search execution.

## Supported Direct Mappings

| Candidate Context | Poros Field | Notes |
| --- | --- | --- |
| Target role & keywords | `query` | Concise 1–512 char query; supports English, Chinese, and technical symbols (`C++`, `C#`, `Next.js`, `Go`). |
| Technical skills & stack | `preferences.skills` | Soft ranking signal; use `filters.includeKeywords` only when a skill is a strict must-have. |
| Preferred job categories / titles | `query`, `preferences.preferTitleRelevance` | Keep `preferences.mode: "augment"` (default) so query/title relevance remain active. |
| Geographic eligibility (countries/regions) | `filters.locations`, `filters.geoRestrictions`, `preferences.locations`, `preferences.geoRestrictions` | Preserves territory distinctions (`CN` vs `HK`/`TW`/`MO`, `UK` vs `EU`) and explicit exclusions. |
| Remote-work requirement / preference | `filters.remote` (hard) or `preferences.remote` (soft) | Combine `filters.remote: true` with `filters.unknownPolicy: "include"` if postings often omit explicit remote flags. |
| Timezone compatibility | `preferences.timezones` | Soft ranking preference (e.g., `["UTC+8", "APAC"]`). |
| Working-hour overlap | `preferences.workingHourOverlap` | Preserved as structured text (not evaluated by a full calendar/DST solver). |
| Visa sponsorship | `filters.visaSponsorship` (hard) or `preferences.visaSponsorship` (soft) | Many postings omit sponsorship info; consider `unknownPolicy: "include"` when recall matters. |
| Employment preferences | `filters.employmentTypes` or `preferences.employmentTypes` | Valid values: `full-time`, `part-time`, `contract`, `internship`, `temporary`, `freelance`, `contract-to-hire`, `paid-open-source`. |
| Seniority level | `preferences.seniority` | Soft ranking signal (e.g., `"senior"`, `"staff"`, `"mid"`). |
| Posting freshness | `filters.publishedFrom`, `filters.publishedUntil`, `preferences.preferRecent` | ISO-8601 timestamps with offset (e.g., `"2026-11-29T00:00:00Z"`). |
| Posting language | `filters.language` | Optional language filter (e.g., `"en"`, `"zh"`). |
| Explicit exclusions | `filters.excludeKeywords`, `providerOptions.<web>.excludeDomains` | Exclude unwanted terms or specific domains cleanly. |
| Search strategy & channels | `providers`, `providerOptions.<id>.scopes`, `providerOptions.<id>.scopeStrategy` | Choose scopes (`ats`, `career-sites`, `job-boards`, `community`, `open-source`, `web`, `custom`) and align budgets. |

## What Remains an External-Agent Responsibility

Poros intentionally does **not** fabricate evaluation fields for criteria that cannot be deterministically verified across heterogeneous job APIs:

- **Compensation thresholds & equity preferences**: Poros normalizes reported `salary` when present, but does not filter out postings with undisclosed salaries. Inspect `job.salary` and `fieldStates.salary` yourself.
- **Company stage, culture, mission, or employer blocklists**: Unless excluded via `excludeKeywords` or `excludeDomains`, evaluate company fit in your own reasoning after retrieval.
- **Detailed resume-to-JD gap analysis**: Use the returned `job.excerpt`, `job.requiredSkills`, and `evidence[]` to summarize alignment or gaps for the user.
- **Exact calendar/DST overlap math**: Poros stores `workingHourOverlap` as structured text; confirm exact schedule overlap with the user.
- **Application tracking & memory updates**: Saving shortlisted roles or updating preferred search strategies belongs in your host memory, not Poros.

## Explicit provider constraints

JobsPipe `countryCodes` limits job location, independent of employment eligibility. `seniorities`, `companyNames`, `partialCompanyNames`, `excludeTitles` and `excludeDescriptions` use provider matching rules and can reduce recall even with `include`. Keep preferences soft. `includeTotalResults` requests an optional provider count.

Exa `discovery` and `enrichment` each require `enabled: true`. Allow a spare request per enabled step and check `poros_validate_request` before spending. Only Exa-sourced public URLs qualify. Extracted observations remain inferred. Never infer global hiring or sponsorship from remote work.
