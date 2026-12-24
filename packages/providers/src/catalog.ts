import type { ProviderCapabilities, SearchProvider } from "@workspace/core";
import { createExaProvider, exaCapabilities, exaOptions } from "./exa.js";
import { createFirecrawlProvider, firecrawlCapabilities } from "./firecrawl.js";
import {
  createGreenhouseProvider,
  greenhouseCapabilities,
} from "./greenhouse.js";
import {
  createHeadcountLabsProvider,
  headcountLabsCapabilities,
} from "./headcount-labs.js";
import type { ProviderRuntimeDependencies } from "./http.js";
import { createJoboProvider, joboCapabilities } from "./jobo.js";
import {
  createJobPostingsProvider,
  jobpostingsCapabilities,
} from "./jobpostings.js";
import {
  createJobsPipeProvider,
  jobspipeCapabilities,
  jobsPipeOptions,
} from "./jobspipe.js";
import { createMockProvider } from "./mock.js";
import { createSerpApiProvider, serpapiCapabilities } from "./serpapi.js";
import {
  createTheJobsApiProvider,
  theJobsApiCapabilities,
} from "./thejobsapi.js";
import {
  createTheirStackProvider,
  theirstackCapabilities,
} from "./theirstack.js";

export interface ProviderDescriptor {
  readonly id: string;
  readonly optionNames?: string[];
  readonly category: "job-search" | "web-search" | "ats" | "fixture";
  readonly capabilities: ProviderCapabilities;
  readonly credentialEnvVars: readonly string[];
  readonly requiresConfig: boolean;
  readonly fixture?: boolean;
  readonly defaultTimeoutMs?: number;
  readonly recommendedMaxTimeoutMs?: number;
  readonly setupHint?: string;
  create(options: unknown, deps: ProviderRuntimeDependencies): SearchProvider;
}

export const builtInProviders: readonly ProviderDescriptor[] = [
  {
    id: "exa",
    category: "web-search",
    capabilities: exaCapabilities,
    optionNames: exaOptions,
    credentialEnvVars: ["EXA_API_KEY"],
    requiresConfig: false,
    setupHint: "Set EXA_API_KEY in the runtime environment.",
    create: (options, deps) => createExaProvider(options, deps),
  },
  {
    id: "firecrawl",
    category: "web-search",
    capabilities: firecrawlCapabilities,
    credentialEnvVars: ["FIRECRAWL_API_KEY"],
    requiresConfig: false,
    setupHint: "Set FIRECRAWL_API_KEY in the runtime environment.",
    create: (options, deps) => createFirecrawlProvider(options, deps),
  },
  {
    id: "greenhouse",
    category: "ats",
    capabilities: greenhouseCapabilities,
    credentialEnvVars: [],
    requiresConfig: true,
    setupHint: "Configure greenhouse.options.boards with public board tokens.",
    create: (options, deps) => createGreenhouseProvider(options, deps),
  },
  {
    id: "headcount-labs",
    category: "job-search",
    capabilities: headcountLabsCapabilities,
    credentialEnvVars: ["HEADCOUNTLABS_API_KEY"],
    requiresConfig: false,
    setupHint: "Set HEADCOUNTLABS_API_KEY in the runtime environment.",
    create: (options, deps) => createHeadcountLabsProvider(options, deps),
  },
  {
    id: "jobo",
    category: "job-search",
    capabilities: joboCapabilities,
    credentialEnvVars: ["JOBO_API_KEY"],
    requiresConfig: false,
    setupHint: "Set JOBO_API_KEY in the runtime environment.",
    create: (options, deps) => createJoboProvider(options, deps),
  },
  {
    id: "jobpostings",
    category: "job-search",
    capabilities: jobpostingsCapabilities,
    credentialEnvVars: ["JOBPOSTINGS_API_KEY"],
    requiresConfig: false,
    setupHint: "Set JOBPOSTINGS_API_KEY in the runtime environment.",
    create: (options, deps) => createJobPostingsProvider(options, deps),
  },
  {
    id: "jobspipe",
    category: "job-search",
    capabilities: jobspipeCapabilities,
    optionNames: jobsPipeOptions,
    credentialEnvVars: ["JOBSPIPE_API_KEY"],
    requiresConfig: false,
    setupHint:
      "Set JOBSPIPE_API_KEY in the runtime environment (or options.sandbox=true for sample data).",
    create: (options, deps) => createJobsPipeProvider(options, deps),
  },
  {
    id: "mock",
    category: "fixture",
    capabilities: { pagination: true, filters: [] },
    credentialEnvVars: [],
    requiresConfig: false,
    fixture: true,
    create: (options) => createMockProvider(options),
  },
  {
    id: "serpapi",
    category: "web-search",
    capabilities: serpapiCapabilities,
    credentialEnvVars: ["SERPAPI_API_KEY", "SERPAPI_KEY"],
    requiresConfig: false,
    defaultTimeoutMs: 18_000,
    recommendedMaxTimeoutMs: 20_000,
    setupHint:
      "Set SERPAPI_API_KEY (or SERPAPI_KEY) in the runtime environment.",
    create: (options, deps) => createSerpApiProvider(options, deps),
  },
  {
    id: "theirstack",
    category: "job-search",
    capabilities: theirstackCapabilities,
    credentialEnvVars: ["THEIRSTACK_API_KEY"],
    requiresConfig: false,
    setupHint: "Set THEIRSTACK_API_KEY in the runtime environment.",
    create: (options, deps) => createTheirStackProvider(options, deps),
  },
  {
    id: "thejobsapi",
    category: "job-search",
    capabilities: theJobsApiCapabilities,
    optionNames: ["country", "sandbox"],
    credentialEnvVars: ["THEJOBSAPI_KEY"],
    requiresConfig: false,
    setupHint:
      "Set THEJOBSAPI_KEY or use options.sandbox=true for free US sample jobs.",
    create: (options, deps) => createTheJobsApiProvider(options, deps),
  },
];

export function findBuiltInProvider(
  id: string,
): ProviderDescriptor | undefined {
  return builtInProviders.find((entry) => entry.id === id);
}
