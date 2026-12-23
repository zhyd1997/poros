# Automated Security Scanning

Poros `v0.5.3` hardens the automated security quality gates introduced in `v0.5.0` and eliminates all known production and development dependency advisories.

> [!NOTE]
> Automated dependency scanning, static analysis, secret scanning, and regression tests strengthen defense-in-depth, but they **do not constitute an independent third-party security audit**.

## Layers Implemented

| Layer                                 | Implementation                                                                                                                                                                                                                                                                                                                                          | Execution                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Dependency vulnerability audit        | `pnpm audit --prod` & `pnpm audit --dev` inside [`scripts/security-scan.mjs`](../../scripts/security-scan.mjs) with JSON schema validation, fail-closed error handling, full-path classification before display truncation, and strict `--json` output (tested by [`apps/cli/test/security-scan.test.mjs`](../../apps/cli/test/security-scan.test.mjs)) | Local (`pnpm security:scan`) & CI (`Quality & Security` workflow) |
| PR dependency diff review             | `actions/dependency-review-action@v5` (`fail-on-severity: high`) in [`.github/workflows/quality.yml`](../../.github/workflows/quality.yml)                                                                                                                                                                                                              | Pull requests                                                  |
| Automated dependency alerts & updates | [`.github/dependabot.yml`](../../.github/dependabot.yml) (weekly `npm` and `github-actions`)                                                                                                                                                                                                                                                            | GitHub Dependabot                                              |
| Static security analysis (SAST)       | [`.github/workflows/codeql.yml`](../../.github/workflows/codeql.yml) (`javascript-typescript`, `security-extended`) + Oxlint security rules + static anti-pattern checks in `scripts/security-scan.mjs`                                                                                                                                                 | GitHub Actions & local (`pnpm security:scan`)                  |
| Secret scanning                       | Tracked & untracked file scanner in `scripts/security-scan.mjs` checking PEM private keys, live provider API key prefixes, JWK private parameter `"d"`, and credential leaks                                                                                                                                                                            | Local (`pnpm security:scan`) & CI                              |
| Security regression tests             | [`apps/gateway/test/security-regression.test.ts`](../../apps/gateway/test/security-regression.test.ts) and [`apps/mcp-worker/test/security-regression.test.ts`](../../apps/mcp-worker/test/security-regression.test.ts) (alongside existing auth, OAuth, and browser consent tests)                                                                     | Local & CI                                                     |

## Running Security Checks Locally

```bash
# Run dependency audit, secret scan, and static security checks
pnpm security:scan

# Emit strict JSON report
node scripts/security-scan.mjs --json

# Run Gateway and MCP Worker security regression suites
pnpm --filter @workspace/gateway test
pnpm --filter @workspace/mcp-worker test
```

## Policy & Current Findings (`v0.5.3`)

- **Production dependencies (`pnpm audit --prod`)**: **0 critical, 0 high, 0 moderate, 0 low** vulnerabilities (baseline `v0.5.2`: 3 high, 2 moderate in Starter Kit `apps/web` paths). Any high or critical vulnerability in Poros production dependencies fails CI.
- **Development dependencies (`pnpm audit --dev`)**: **0 critical, 0 high, 0 moderate, 0 low** vulnerabilities (baseline `v0.5.2`: 1 critical, 19 high, 13 moderate, 2 low).
- **Scanner hardening**: Validates `pnpm audit` response shape and distinguishes audit failures from zero findings; classifies the complete deduplicated advisory path set before slicing displayed paths to 3.
- **Secret scan**: 0 findings across `984` scanned tracked and untracked non-ignored files.
- **Static security scan**: 0 Oxlint security errors and 0 unsafe pattern findings across all `204` production `src/` files.
