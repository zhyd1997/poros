# Synthetic Poros Search Workflows

All examples below use synthetic profiles, placeholders, and bounded budgets. Always run `poros_list_providers` and `poros_validate_request` first to match your principal's authorized providers and host limits.

## 1. Full-Time Employment (Multi-Provider + Per-Scope ATS/Career Discovery)

```json
{
  "query": "Senior Backend Engineer Distributed Systems",
  "providers": ["exa", "jobspipe"],
  "filters": {
    "employmentTypes": ["full-time"],
    "remote": true,
    "unknownPolicy": "include"
  },
  "preferences": {
    "skills": ["Go", "PostgreSQL", "Kubernetes"],
    "seniority": "senior",
    "preferRecent": true
  },
  "providerOptions": {
    "exa": {
      "scopeStrategy": "per-scope",
      "scopes": ["ats", "career-sites", "job-boards"]
    }
  },
  "execution": {
    "maxResults": 15,
    "providerBudgets": { "exa": 3, "jobspipe": 2 },
    "totalRequestBudget": 5
  }
}
```

## 2. Direct Hiring & Employee Referrals (Community + Career Sites)

```json
{
  "query": "hiring referral Staff TypeScript Engineer",
  "providers": ["exa"],
  "filters": {
    "employmentTypes": ["full-time"],
    "unknownPolicy": "include"
  },
  "preferences": {
    "skills": ["TypeScript", "Node.js"],
    "preferRecent": true,
    "preferEvidenceQuality": true
  },
  "providerOptions": {
    "exa": {
      "scopeStrategy": "per-scope",
      "scopes": ["community", "career-sites"]
    }
  },
  "execution": {
    "maxResults": 15,
    "providerBudgets": { "exa": 2 },
    "totalRequestBudget": 2
  }
}
```

## 3. Contract & Freelance Opportunities

```json
{
  "query": "React Next.js Frontend Engineer",
  "providers": ["exa", "jobo"],
  "filters": {
    "employmentTypes": ["contract", "freelance"],
    "remote": true,
    "unknownPolicy": "include"
  },
  "preferences": {
    "skills": ["React", "Next.js", "TypeScript"],
    "timezones": ["UTC-5", "UTC+0"],
    "workingHourOverlap": ["4h overlap with EST"]
  },
  "providerOptions": {
    "exa": {
      "scopeStrategy": "per-scope",
      "scopes": ["job-boards", "community"]
    }
  },
  "execution": {
    "maxResults": 15,
    "providerBudgets": { "exa": 2, "jobo": 2 },
    "totalRequestBudget": 4
  }
}
```

## 4. Long-Term Part-Time Roles

```json
{
  "query": "Part-Time Platform Engineer",
  "providers": ["exa", "jobspipe"],
  "filters": {
    "employmentTypes": ["part-time"],
    "remote": true,
    "unknownPolicy": "include"
  },
  "preferences": {
    "skills": ["Python", "AWS"],
    "preferRecent": true
  },
  "providerOptions": {
    "exa": {
      "scopeStrategy": "combined",
      "scopes": ["job-boards", "community", "career-sites"]
    }
  },
  "execution": {
    "maxResults": 10,
    "requestBudget": 2,
    "totalRequestBudget": 4
  }
}
```

## 5. Short-Term Projects

```json
{
  "query": "short-term freelance Rust CLI audit project",
  "providers": ["firecrawl"],
  "filters": {
    "employmentTypes": ["freelance", "contract"],
    "unknownPolicy": "include"
  },
  "preferences": {
    "skills": ["Rust", "CLI"],
    "preferRecent": true
  },
  "providerOptions": {
    "firecrawl": {
      "scopeStrategy": "per-scope",
      "scopes": ["community", "open-source"]
    }
  },
  "execution": {
    "maxResults": 10,
    "providerBudgets": { "firecrawl": 2 },
    "totalRequestBudget": 2
  }
}
```

## 6. Paid Open-Source Development & Bounties

```json
{
  "query": "paid open source bounty TypeScript maintainer",
  "providers": ["exa"],
  "filters": {
    "employmentTypes": ["paid-open-source", "freelance"],
    "unknownPolicy": "include"
  },
  "preferences": {
    "skills": ["TypeScript", "Open Source"],
    "preferRecent": true
  },
  "providerOptions": {
    "exa": {
      "scopeStrategy": "per-scope",
      "scopes": ["open-source", "community"]
    }
  },
  "execution": {
    "maxResults": 15,
    "providerBudgets": { "exa": 2 },
    "totalRequestBudget": 2
  }
}
```

## 7. Multilingual Discovery (Chinese + English)

When searching roles advertised in Chinese communities (e.g., V2EX, Eleduck) alongside global ATS/job boards, run focused queries in the matching language rather than mixing unrelated phrases into one noisy query:

```json
{
  "query": "远程 全栈工程师 TypeScript Node.js 兼职 长期合作",
  "providers": ["exa"],
  "filters": {
    "remote": true,
    "employmentTypes": ["full-time", "part-time", "contract", "freelance"],
    "language": "zh",
    "unknownPolicy": "include"
  },
  "preferences": {
    "skills": ["TypeScript", "Node.js", "React"],
    "timezones": ["UTC+8"],
    "preferRecent": true
  },
  "providerOptions": {
    "exa": {
      "scopeStrategy": "per-scope",
      "scopes": ["community", "job-boards"]
    }
  },
  "execution": {
    "maxResults": 15,
    "providerBudgets": { "exa": 2 },
    "totalRequestBudget": 2
  }
}
```
