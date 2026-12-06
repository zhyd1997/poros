declare module "cloudflare:workers" {
  interface ProvidedEnv extends CloudflareBindings {
    GATEWAY_PRINCIPALS_JSON?: string;
    GATEWAY_LLM_POLICY_JSON?: string;
  }
}
export {};
