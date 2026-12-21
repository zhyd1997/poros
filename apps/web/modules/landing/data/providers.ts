export type ProviderGroupId = "web-search" | "job-apis" | "job-boards";

export type ProviderEntry = {
  id: string;
  name: string;
  href?: string;
  presentation: "text" | "logo";
  logoSrc?: string;
};

export type ProviderGroup = {
  id: ProviderGroupId;
  label: string;
  providers: readonly ProviderEntry[];
  extensibilityNote: string;
};

export const providerGroups: readonly ProviderGroup[] = [
  {
    id: "web-search",
    label: "Web search",
    extensibilityNote:
      "Add web discovery adapters behind the provider catalog; Poros maps scopes and credentials per upstream contract.",
    providers: [
      { id: "firecrawl", name: "Firecrawl", presentation: "text" },
      { id: "exa", name: "Exa", presentation: "text" },
      { id: "serpapi", name: "SerpApi", presentation: "text" },
    ],
  },
  {
    id: "job-apis",
    label: "Job APIs",
    extensibilityNote:
      "Job API adapters share one normalized request schema; register new providers in the catalog with capability metadata.",
    providers: [
      { id: "headcount-labs", name: "Headcount Labs", presentation: "text" },
      { id: "jobo", name: "Jobo", presentation: "text" },
      { id: "jobpostings", name: "JobPostings", presentation: "text" },
      { id: "jobspipe", name: "JobsPipe", presentation: "text" },
      { id: "theirstack", name: "TheirStack", presentation: "text" },
    ],
  },
  {
    id: "job-boards",
    label: "Job boards",
    extensibilityNote:
      "ATS board adapters accept board tokens in provider options; public boards require no upstream API key.",
    providers: [{ id: "greenhouse", name: "Greenhouse", presentation: "text" }],
  },
] as const;

export const providersHeadline = "Multiple providers, one interface.";
