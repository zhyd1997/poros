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
  "packages/gateway-contracts/src",
  "packages/gateway-client/src",
  "packages/agent-runtime/src",
  "apps/cli/src",
  "apps/mcp/src",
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

function runPnpmAudit(scopeFlag) {
  const proc = spawnSync("pnpm", ["audit", scopeFlag, "--json"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  const raw = (proc.stdout || "").trim();
  if (!raw) {
    return {
      ok: false,
      error: (proc.stderr || "Empty pnpm audit output").trim(),
      counts: { critical: 0, high: 0, moderate: 0, low: 0, info: 0 },
      advisories: [],
    };
  }
  try {
    const parsed = JSON.parse(raw);
    const vulns = parsed.metadata?.vulnerabilities ?? {
      critical: 0,
      high: 0,
      moderate: 0,
      low: 0,
      info: 0,
    };
    const advisories = Object.values(parsed.advisories ?? {}).map((adv) => ({
      id: adv.github_advisory_id ?? String(adv.id),
      module: adv.module_name,
      severity: adv.severity,
      title: adv.title,
      patchedVersions: adv.patched_versions ?? "unknown",
      recommendation: adv.recommendation ?? "Upgrade to a patched version",
      paths: (adv.findings ?? []).flatMap((f) => f.paths ?? []).slice(0, 3),
    }));
    return {
      ok: true,
      counts: {
        critical: vulns.critical ?? 0,
        high: vulns.high ?? 0,
        moderate: vulns.moderate ?? 0,
        low: vulns.low ?? 0,
        info: vulns.info ?? 0,
      },
      advisories,
    };
  } catch (err) {
    return {
      ok: false,
      error: `Failed to parse pnpm audit JSON: ${err.message}`,
      counts: { critical: 0, high: 0, moderate: 0, low: 0, info: 0 },
      advisories: [],
    };
  }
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

const opts = parseArgs(process.argv.slice(2));
const prodAudit = opts.skipAudit ? null : runPnpmAudit("--prod");
const devAudit = opts.skipAudit ? null : runPnpmAudit("--dev");
const secrets = scanSecrets();
const staticSec = scanStaticSecurity();

const gateFailures = [];
if (prodAudit) {
  if (!prodAudit.ok) {
    gateFailures.push(`Production dependency audit failed: ${prodAudit.error}`);
  } else if (prodAudit.counts.critical > 0 || prodAudit.counts.high > 0) {
    // Only fail on advisories affecting Poros production workspaces (excluding untouched Starter Kit web/db/ui).
    const porosProdAdvisories = prodAudit.advisories.filter(
      (adv) =>
        (adv.severity === "critical" || adv.severity === "high") &&
        adv.paths.some(
          (p) =>
            !p.startsWith("apps__web>") &&
            !p.startsWith("packages__db>") &&
            !p.startsWith("packages__ui>"),
        ),
    );
    if (porosProdAdvisories.length > 0) {
      gateFailures.push(
        `Poros production high/critical dependency vulnerabilities (${porosProdAdvisories.length}): ${porosProdAdvisories.map((a) => `${a.module} (${a.severity}: ${a.id} — ${a.recommendation})`).join("; ")}`,
      );
    }
  }
}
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
      `Prod dependency audit : critical=${prodAudit.counts.critical} high=${prodAudit.counts.high} moderate=${prodAudit.counts.moderate} low=${prodAudit.counts.low}`,
    );
    for (const adv of prodAudit.advisories.filter(
      (a) => a.severity === "critical" || a.severity === "high",
    )) {
      console.log(
        `  [prod ${adv.severity}] ${adv.module} (${adv.id}): ${adv.title} | Fix: ${adv.recommendation} | Paths: ${adv.paths.join(", ")}`,
      );
    }
  }
  if (devAudit) {
    console.log(
      `Dev dependency audit  : critical=${devAudit.counts.critical} high=${devAudit.counts.high} moderate=${devAudit.counts.moderate} low=${devAudit.counts.low}`,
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
console.log("\nAll security quality gates passed.");
