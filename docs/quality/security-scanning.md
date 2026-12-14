# Automated Security Scanning

Poros `v0.5.0` adds automated security quality gates in CI and local development.

> [!NOTE]
> Automated dependency scanning, static analysis, secret scanning, and regression tests strengthen defense-in-depth, but they **do not constitute an independent third-party security audit**.

## Layers Implemented

| Layer | Implementation | Execution |
|---|---|---|
| Dependency vulnerability audit | `pnpm audit --prod` & `pnpm audit --dev` inside [`scripts/security-scan.mjs`](../../scripts/security-scan.mjs) | Local (`pnpm security:scan`) & CI (`quality-and-security` job) |
| PR dependency diff review | `actions/dependency-review-action@v4` (`fail-on-severity: high`) in [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) | Pull requests |
| Automated dependency alerts & updates | [`.github/dependabot.yml`](../../.github/dependabot.yml) (weekly `npm` and `github-actions`) | GitHub Dependabot |
| Static security analysis (SAST) | [`.github/workflows/codeql.yml`](../../.github/workflows/codeql.yml) (`javascript-typescript`, `security-extended`) + Oxlint security rules + static anti-pattern checks in `scripts/security-scan.mjs` | GitHub Actions & local (`pnpm security:scan`) |
| Secret scanning | Tracked & untracked file scanner in `scripts/security-scan.mjs` checking PEM private keys, live provider API key prefixes, JWK private parameter `"d"`, and credential leaks | Local (`pnpm security:scan`) & CI |
| Security regression tests | [`apps/gateway/test/security-regression.test.ts`](../../apps/gateway/test/security-regression.test.ts) and [`apps/mcp-worker/test/security-regression.test.ts`](../../apps/mcp-worker/test/security-regression.test.ts) (alongside existing auth, OAuth, and browser consent tests) | Local & CI |

## Running Security Checks Locally

```bash
# Run dependency audit, secret scan, and static security checks
pnpm security:scan

# Emit JSON report
node scripts/security-scan.mjs --json

# Run Gateway and MCP Worker security regression suites
pnpm --filter @workspace/gateway test
pnpm --filter @workspace/mcp-worker test
```

## Policy & Current Findings (`v0.5.0`)

- **Poros production dependencies** (`packages/core`, `providers`, `llm`, `gateway-*`, `agent-runtime`, `apps/cli`, `apps/mcp`, `apps/gateway`, `apps/mcp-worker`): **0 critical, 0 high** vulnerabilities. Any high or critical vulnerability in Poros production dependencies fails CI.
- **Starter Kit production dependencies (`apps/web`, untouched / out of scope for v0.5.0)**: 3 high advisories reported transparently (`ws` via `@supabase/realtime-js` and `source-map-js` via `next`/`postcss`).
- **Development dependencies**: 1 critical (`cross-spawn` Windows-only transitive dev tool) and 19 high advisories (`prisma`, `wrangler`, `vitest` transitive dev tooling) are reported with GHSA IDs and upgrade guidance without being hidden.
- **Secret scan**: 0 findings across tracked and untracked non-ignored files.
- **Static security scan**: 0 Oxlint security errors and 0 unsafe pattern findings across all 134 production `src/` files.
