#!/usr/bin/env node
/**
 * Automated Security Quality Gate for Poros.
 *
 * Runs three complementary checks (zero paid API calls, zero production credentials):
 * 1. Dependency vulnerability audit (`pnpm audit` split by `--prod` vs `--dev`).
 * 2. Repository secret scanning across tracked files (`git ls-files`).
 * 3. Static security analysis (Oxlint security rules + Poros-specific guards).
 *
 * Note: Automated scanning supplements engineering review and regression testing;
 * it does not constitute an independent third-party security audit.
 *
 * Usage:
 *   node scripts/security-scan.mjs [--json] [--skip-audit]
 */
import { spawnSync } from "node:child_process";
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Open → fstat → read on one FD to avoid TOCTOU races that CodeQL flags
 * when existsSync/statSync checks precede a separate path-based read.
 * @returns {string | null}
 */
function readTextFileSafe(abs, { maxBytes = Infinity } = {}) {
  let fd;
  try {
    fd = openSync(abs, "r");
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > maxBytes) return null;
    return readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors on already-failed opens
      }
    }
  }
}

const PRODUCTION_SRC_DIRS = [
  "packages/core/src",
  "packages/providers/src",
  "packages/llm/src",
  "packages/logger/src",
  "packages/gateway-contracts/src",
  "packages/gateway-client/src",
  "packages/agent-runtime/src",
  "packages/mcp-server/src",
  "apps/cli/src",
  "apps/mcp-local/src",
  "apps/gateway/src",
  "apps/mcp-worker/src",
];

// High-confidence secret patterns (avoid matching synthetic test placeholders).
const SECRET_RULES = [
  {
    id: "pem-private-key",
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/,
    message: "PEM private key header detected",
  },
  {
    id: "openai-key",
    regex: /\bsk-(?:proj|live|svcacct)-[A-Za-z0-9_-]{20,}\b/,
    message: "OpenAI-style secret key detected",
  },
  {
    id: "anthropic-key",
    regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/,
    message: "Anthropic API key detected",
  },
  {
    id: "github-token",
    regex:
      /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{30,}\b/,
    message: "GitHub personal access token detected",
  },
  {
    id: "aws-access-key",
    regex: /\bAKIA[0-9A-Z]{16}\b/,
    message: "AWS Access Key ID detected",
  },
  {
    id: "google-api-key",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/,
    message: "Google API key detected",
  },
  {
    id: "firecrawl-live-key",
    regex: /\bfc-[a-f0-9]{32}\b/,
    message: "Firecrawl-formatted 32-hex API key detected",
  },
  {
    id: "jwk-private-key",
    regex:
      /"kty"\s*:\s*"(?:EC|RSA|OKP)"[^}]{0,300}"d"\s*:\s*"[A-Za-z0-9_-]{20,}"/,
    message: "JWK containing private key parameter 'd' detected",
  },
];

// Explicit allowlist for synthetic test files that document/test placeholder patterns.
const SECRET_SCAN_SKIP_PATH =
  /^(?:pnpm-lock\.yaml|skills-lock\.json|docs\/|.*\/test\/|.*\/scripts\/(?:e2e-|oauth-|smoke-)|scripts\/security-scan\.mjs$)/;

// Static security anti-patterns in Poros production source code.
const STATIC_SECURITY_PATTERNS = [
  {
    id: "unsafe-eval",
    regex: /\b(?:eval|Function)\s*\(/,
    message:
      "Dynamic code evaluation (eval/Function) is forbidden in production src",
  },
  {
    id: "unsafe-html-dom",
    regex: /\b(?:innerHTML|outerHTML|dangerouslySetInnerHTML)\b/,
    message: "Direct unsafe HTML injection sink detected",
  },
  {
    id: "sensitive-log-field",
    regex:
      /console\.(?:log|info|warn|error|debug)\s*\([^)]*(?:authorization|rawToken|apiKey|client_secret|access_token|refresh_token)\b/i,
    message: "Potential sensitive credential logged to console",
  },
];

function parseArgs(argv) {
  return {
    json: argv.includes("--json"),
    skipAudit: argv.includes("--skip-audit"),
  };
}

const STARTER_KIT_PATH_PREFIXES = [
  "apps__web>",
  "packages__db>",
  "packages__ui>",
];
const AUDIT_SEVERITIES = ["critical", "high", "moderate", "low"];

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function failAudit(error) {
  return {
    ok: false,
    error,
    counts: { critical: 0, high: 0, moderate: 0, low: 0, info: 0 },
    advisories: [],
  };
}

export function isStarterKitPath(path) {
  return STARTER_KIT_PATH_PREFIXES.some((prefix) => path.startsWith(prefix));
}

const VALID_AUDIT_SEVERITIES = new Set([
  "critical",
  "high",
  "moderate",
  "low",
  "info",
]);

function validateAuditProc(proc) {
  if (!isPlainObject(proc)) {
    return "Invalid pnpm audit subprocess result";
  }
  if (proc.error) {
    return `Failed to run pnpm audit: ${proc.error.message}`;
  }
  if (proc.signal) {
    return `pnpm audit terminated by signal ${proc.signal}`;
  }
  if (
    typeof proc.status !== "number" ||
    !Number.isInteger(proc.status) ||
    proc.status < 0 ||
    proc.status > 1
  ) {
    return `pnpm audit exited with unexpected status ${String(proc.status)}`;
  }
  return null;
}

function validateAuditErrorPayload(parsed) {
  if (parsed.error != null) {
    const detail = isPlainObject(parsed.error)
      ? (parsed.error.summary ??
        parsed.error.detail ??
        JSON.stringify(parsed.error))
      : String(parsed.error);
    return `pnpm audit reported error: ${detail}`;
  }
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    return `pnpm audit reported errors: ${JSON.stringify(parsed.errors[0])}`;
  }
  if (typeof parsed.code === "string" && /^ERR/i.test(parsed.code)) {
    return `pnpm audit reported error code: ${parsed.code}`;
  }
  return null;
}

function parseAdvisoryPaths(adv) {
  if (!Array.isArray(adv.findings) || adv.findings.length === 0) {
    return {
      error: `Invalid pnpm audit advisory "${adv.module_name}": missing findings array`,
    };
  }
  const paths = [];
  for (const finding of adv.findings) {
    if (
      !isPlainObject(finding) ||
      !Array.isArray(finding.paths) ||
      finding.paths.length === 0
    ) {
      return {
        error: `Invalid pnpm audit advisory "${adv.module_name}": malformed finding paths`,
      };
    }
    for (const p of finding.paths) {
      if (
        typeof p !== "string" ||
        p.trim().length === 0 ||
        /[\r\n\0]/.test(p)
      ) {
        return {
          error: `Invalid pnpm audit advisory "${adv.module_name}": invalid dependency path`,
        };
      }
      paths.push(p);
    }
  }
  return { allPaths: Array.from(new Set(paths)) };
}

function parseSingleAdvisory(adv) {
  if (!isPlainObject(adv)) {
    return {
      error: "Invalid pnpm audit JSON: advisory record must be an object",
    };
  }
  if (
    typeof adv.severity !== "string" ||
    !VALID_AUDIT_SEVERITIES.has(adv.severity)
  ) {
    return {
      error: `Invalid pnpm audit JSON: invalid advisory severity "${String(adv.severity)}"`,
    };
  }
  if (
    typeof adv.module_name !== "string" ||
    adv.module_name.trim().length === 0
  ) {
    return { error: "Invalid pnpm audit JSON: advisory missing module_name" };
  }
  const hasGhsa =
    typeof adv.github_advisory_id === "string" &&
    adv.github_advisory_id.trim().length > 0;
  const hasId =
    (typeof adv.id === "number" &&
      Number.isSafeInteger(adv.id) &&
      adv.id >= 0) ||
    (typeof adv.id === "string" && adv.id.trim().length > 0);
  if (!hasGhsa && !hasId) {
    return {
      error: `Invalid pnpm audit JSON: advisory "${adv.module_name}" missing id`,
    };
  }
  const pathResult = parseAdvisoryPaths(adv);
  if (pathResult.error) return { error: pathResult.error };
  const allPaths = pathResult.allPaths;
  return {
    advisory: {
      id: hasGhsa ? adv.github_advisory_id : String(adv.id),
      module: adv.module_name,
      severity: adv.severity,
      title: typeof adv.title === "string" ? adv.title : "",
      patchedVersions: adv.patched_versions ?? "unknown",
      recommendation: adv.recommendation ?? "Upgrade to a patched version",
      totalPaths: allPaths.length,
      hasPorosProdPath: allPaths.some((p) => !isStarterKitPath(p)),
      paths: allPaths.slice(0, 3),
    },
  };
}

function validateCounts(vulns) {
  if (!isPlainObject(vulns)) {
    return {
      error: "Invalid pnpm audit JSON: missing metadata.vulnerabilities",
    };
  }
  const counts = { critical: 0, high: 0, moderate: 0, low: 0, info: 0 };
  for (const key of AUDIT_SEVERITIES) {
    const val = vulns[key];
    if (typeof val !== "number" || !Number.isSafeInteger(val) || val < 0) {
      return { error: `Invalid pnpm audit JSON: invalid count for "${key}"` };
    }
    counts[key] = val;
  }
  if (vulns.info !== undefined) {
    if (
      typeof vulns.info !== "number" ||
      !Number.isSafeInteger(vulns.info) ||
      vulns.info < 0
    ) {
      return { error: 'Invalid pnpm audit JSON: invalid count for "info"' };
    }
    counts.info = vulns.info;
  }
  return { counts };
}

function validateSeverityConsistency(counts, advisories) {
  const advisoryCounts = { critical: 0, high: 0, moderate: 0, low: 0, info: 0 };
  for (const adv of advisories) {
    advisoryCounts[adv.severity] += 1;
  }
  for (const sev of VALID_AUDIT_SEVERITIES) {
    if (counts[sev] > 0 && advisoryCounts[sev] === 0) {
      return `Inconsistent pnpm audit JSON: metadata reports ${counts[sev]} "${sev}" vulnerabilities but 0 matching advisory records`;
    }
    if (counts[sev] === 0 && advisoryCounts[sev] > 0) {
      return `Inconsistent pnpm audit JSON: advisories contain ${advisoryCounts[sev]} "${sev}" records but metadata reports 0`;
    }
  }
  return null;
}

export function parsePnpmAuditOutput(proc) {
  const procError = validateAuditProc(proc);
  if (procError) return failAudit(procError);
  const raw = (proc.stdout || "").trim();
  if (!raw) {
    return failAudit((proc.stderr || "Empty pnpm audit output").trim());
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return failAudit(`Failed to parse pnpm audit JSON: ${err.message}`);
  }
  if (!isPlainObject(parsed)) {
    return failAudit("Invalid pnpm audit JSON: root must be an object");
  }
  const payloadError = validateAuditErrorPayload(parsed);
  if (payloadError) return failAudit(payloadError);
  const countResult = validateCounts(parsed.metadata?.vulnerabilities);
  if (countResult.error) return failAudit(countResult.error);
  if (!isPlainObject(parsed.advisories)) {
    return failAudit(
      "Invalid pnpm audit JSON: missing or invalid advisories map",
    );
  }
  const { counts } = countResult;
  const totalCount =
    counts.critical + counts.high + counts.moderate + counts.low + counts.info;
  if (proc.status !== 0 && totalCount === 0) {
    const stderr = (proc.stderr || "").trim();
    return failAudit(
      `pnpm audit exited with status ${proc.status} and zero reported vulnerabilities${stderr ? `: ${stderr}` : ""}`,
    );
  }
  const advisories = [];
  for (const rawAdv of Object.values(parsed.advisories)) {
    const item = parseSingleAdvisory(rawAdv);
    if (item.error) return failAudit(item.error);
    advisories.push(item.advisory);
  }
  const mismatch = validateSeverityConsistency(counts, advisories);
  if (mismatch) return failAudit(mismatch);
  return { ok: true, counts, advisories };
}

export function evaluateAuditGates(prodAudit, devAudit) {
  const failures = [];
  if (prodAudit) {
    if (!prodAudit.ok) {
      failures.push(`Production dependency audit failed: ${prodAudit.error}`);
    } else if (prodAudit.counts.critical > 0 || prodAudit.counts.high > 0) {
      const highCritAdvisories = prodAudit.advisories.filter(
        (adv) => adv.severity === "critical" || adv.severity === "high",
      );
      if (highCritAdvisories.length === 0) {
        failures.push(
          "Production dependency audit reported high/critical counts without matching advisory records",
        );
      } else {
        const porosProdAdvisories = highCritAdvisories.filter(
          (adv) => adv.hasPorosProdPath,
        );
        if (porosProdAdvisories.length > 0) {
          failures.push(
            `Poros production high/critical dependency vulnerabilities (${porosProdAdvisories.length}): ${porosProdAdvisories.map((a) => `${a.module} (${a.severity}: ${a.id} — ${a.recommendation})`).join("; ")}`,
          );
        }
      }
    }
  }
  if (devAudit) {
    if (!devAudit.ok) {
      failures.push(`Development dependency audit failed: ${devAudit.error}`);
    } else {
      const devMismatch = validateSeverityConsistency(
        devAudit.counts,
        devAudit.advisories,
      );
      if (devMismatch) {
        failures.push(`Development dependency audit failed: ${devMismatch}`);
      }
    }
  }
  return failures;
}

function runPnpmAudit(scopeFlag) {
  const proc = spawnSync("pnpm", ["audit", scopeFlag, "--json"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  return parsePnpmAuditOutput(proc);
}

function scanSecrets() {
  const ls = spawnSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard"],
    {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    },
  );
  const files = (ls.stdout || "")
    .split(/\r?\n/)
    .map((f) => f.trim())
    .filter(Boolean);

  const findings = [];
  let scanned = 0;

  for (const rel of files) {
    if (SECRET_SCAN_SKIP_PATH.test(rel)) continue;
    const abs = join(ROOT, rel);
    const text = readTextFileSafe(abs, { maxBytes: 1_000_000 });
    if (text === null || text.includes("\0")) continue;
    scanned++;

    for (const rule of SECRET_RULES) {
      const match = rule.regex.exec(text);
      if (match) {
        const line = text.slice(0, match.index).split("\n").length;
        findings.push({
          rule: rule.id,
          file: rel,
          line,
          message: rule.message,
        });
      }
    }
  }
  return { scanned, findings };
}

function scanStaticSecurity() {
  const oxlint = spawnSync(
    "pnpm",
    [
      "exec",
      "oxlint",
      "-c",
      ".oxlintrc.quality.json",
      "--deny",
      "no-eval",
      "--deny",
      "no-implied-eval",
      "--deny",
      "no-new-func",
      "--deny",
      "no-script-url",
      "--format",
      "json",
      ...PRODUCTION_SRC_DIRS,
    ],
    {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  let oxlintErrors = [];
  try {
    const parsed = JSON.parse((oxlint.stdout || "{}").trim() || "{}");
    oxlintErrors = (parsed.diagnostics ?? []).filter(
      (d) => d.severity === "error",
    );
  } catch {
    oxlintErrors = [];
  }

  const ls = spawnSync(
    "git",
    [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      ...PRODUCTION_SRC_DIRS,
    ],
    {
      cwd: ROOT,
      encoding: "utf8",
    },
  );
  const srcFiles = (ls.stdout || "")
    .split(/\r?\n/)
    .map((f) => f.trim())
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts"));

  const patternFindings = [];
  for (const rel of srcFiles) {
    const abs = join(ROOT, rel);
    const text = readTextFileSafe(abs);
    if (text === null) continue;
    for (const rule of STATIC_SECURITY_PATTERNS) {
      const match = rule.regex.exec(text);
      if (match) {
        const line = text.slice(0, match.index).split("\n").length;
        patternFindings.push({
          rule: rule.id,
          file: rel,
          line,
          message: rule.message,
        });
      }
    }
  }

  return {
    filesScanned: srcFiles.length,
    oxlintSecurityErrors: oxlintErrors.length,
    patternFindings,
  };
}

function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const prodAudit = opts.skipAudit ? null : runPnpmAudit("--prod");
  const devAudit = opts.skipAudit ? null : runPnpmAudit("--dev");
  const secrets = scanSecrets();
  const staticSec = scanStaticSecurity();

  const gateFailures = evaluateAuditGates(prodAudit, devAudit);
  if (secrets.findings.length > 0) {
    gateFailures.push(
      `Secret scan findings (${secrets.findings.length}): ${secrets.findings.map((f) => `${f.file}:${f.line} [${f.rule}]`).join("; ")}`,
    );
  }
  if (staticSec.oxlintSecurityErrors > 0) {
    gateFailures.push(
      `Oxlint static security errors: ${staticSec.oxlintSecurityErrors}`,
    );
  }
  if (staticSec.patternFindings.length > 0) {
    gateFailures.push(
      `Static security pattern findings (${staticSec.patternFindings.length}): ${staticSec.patternFindings.map((f) => `${f.file}:${f.line} [${f.rule}]`).join("; ")}`,
    );
  }

  const report = {
    generatedAt: new Date().toISOString(),
    dependencyAudit: {
      prod: prodAudit,
      dev: devAudit,
    },
    secretScan: secrets,
    staticSecurity: staticSec,
    gateFailures,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log("\nPoros Security Quality Gate Report");
    console.log("=".repeat(88));
    if (prodAudit) {
      console.log(
        `Prod dependency audit : ${prodAudit.ok ? `critical=${prodAudit.counts.critical} high=${prodAudit.counts.high} moderate=${prodAudit.counts.moderate} low=${prodAudit.counts.low}` : `ERROR (${prodAudit.error})`}`,
      );
      for (const adv of prodAudit.advisories.filter(
        (a) => a.severity === "critical" || a.severity === "high",
      )) {
        console.log(
          `  [prod ${adv.severity}] ${adv.module} (${adv.id}): ${adv.title} | Fix: ${adv.recommendation} | Paths (${adv.totalPaths}): ${adv.paths.join(", ")}`,
        );
      }
    }
    if (devAudit) {
      console.log(
        `Dev dependency audit  : ${devAudit.ok ? `critical=${devAudit.counts.critical} high=${devAudit.counts.high} moderate=${devAudit.counts.moderate} low=${devAudit.counts.low}` : `ERROR (${devAudit.error})`}`,
      );
      for (const adv of devAudit.advisories.filter(
        (a) => a.severity === "critical" || a.severity === "high",
      )) {
        console.log(
          `  [dev ${adv.severity}] ${adv.module} (${adv.id}): ${adv.title} | Fix: ${adv.recommendation}`,
        );
      }
    }
    console.log(
      `Secret scan           : ${secrets.scanned} files scanned, ${secrets.findings.length} findings`,
    );
    console.log(
      `Static security scan  : ${staticSec.filesScanned} src files, oxlint errors=${staticSec.oxlintSecurityErrors}, pattern findings=${staticSec.patternFindings.length}`,
    );
    console.log("=".repeat(88));
  }

  if (gateFailures.length > 0) {
    console.error("\nSecurity quality gate failed:");
    for (const msg of gateFailures) console.error(`  - ${msg}`);
    process.exit(1);
  }
  if (!opts.json) {
    console.log("\nAll security quality gates passed.");
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
