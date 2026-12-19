export const readScope = "poros:read";
export const searchScope = "poros:search";
export const offlineScope = "offline_access";

export const resourceScopes = [readScope, searchScope] as const;
export const supportedScopes = [...resourceScopes, offlineScope] as const;

export type ResourceScope = (typeof resourceScopes)[number];
export type OAuthScope = (typeof supportedScopes)[number];

// A persistent search connection needs refresh. Execution and step-up do not.
export const initialConnectionScope = supportedScopes.join(" ");
export const resourceChallengeScope = resourceScopes.join(" ");
