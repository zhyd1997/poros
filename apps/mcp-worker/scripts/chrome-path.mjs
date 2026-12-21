/**
 * Shared Chrome/Chromium discovery and headless launch validation.
 *
 * Used by the OAuth browser regression suite and CI browser provisioning.
 */
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export function executableExists(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveChromePath({
  env = process.env,
  extraCandidates = [],
} = {}) {
  const configured =
    env.CHROME_PATH || env.GOOGLE_CHROME_BIN || env.CHROMIUM_PATH;
  if (configured) {
    if (!executableExists(configured)) {
      throw new Error(
        `Configured Chrome path is not executable: ${configured}`,
      );
    }
    return configured;
  }
  const candidates = [
    ...extraCandidates,
    "/usr/local/bin/google-chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/opt/google/chrome/chrome",
  ];
  for (const candidate of candidates) {
    if (candidate && executableExists(candidate)) return candidate;
  }
  for (const name of [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
  ]) {
    const found = spawnSync("which", [name], { encoding: "utf8" });
    const path = found.stdout?.trim();
    if (found.status === 0 && path && executableExists(path)) return path;
  }
  throw new Error(
    "Chrome/Chromium not found. Set CHROME_PATH to a headless-capable browser binary.",
  );
}

export function readChromeVersion(chromePath) {
  const result = spawnSync(chromePath, ["--version"], {
    encoding: "utf8",
    timeout: 15000,
  });
  if (result.status !== 0) {
    throw new Error(
      `Failed to read Chrome version from ${chromePath}: ${result.stderr || result.stdout || result.error}`,
    );
  }
  return String(result.stdout || result.stderr || "").trim();
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
    server.on("error", reject);
  });
}

export async function assertHeadlessLaunch(chromePath) {
  const userDataDir = mkdtempSync(join(tmpdir(), "poros-chrome-launch-"));
  const debugPort = await freePort();
  const chrome = spawn(
    chromePath,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--remote-allow-origins=*",
      "--remote-debugging-address=127.0.0.1",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  chrome.stderr.setEncoding("utf8");
  chrome.stderr.on("data", (chunk) => {
    stderr += chunk;
    if (stderr.length > 4000) stderr = stderr.slice(-4000);
  });
  try {
    const deadline = Date.now() + 15000;
    let lastError;
    while (Date.now() < deadline) {
      if (chrome.exitCode != null) {
        throw new Error(
          `Chrome exited before DevTools became ready (code=${chrome.exitCode})${stderr ? `\n${stderr}` : ""}`,
        );
      }
      try {
        const response = await fetch(
          `http://127.0.0.1:${debugPort}/json/version`,
        );
        if (response.ok) return true;
        lastError = new Error(`HTTP ${response.status}`);
      } catch (error) {
        lastError = error;
      }
      await delay(100);
    }
    throw new Error(
      `Chrome at ${chromePath} failed to launch in headless mode${lastError ? `: ${lastError.message}` : ""}${stderr ? `\n${stderr}` : ""}`,
    );
  } finally {
    chrome.kill("SIGKILL");
    rmSync(userDataDir, { recursive: true, force: true });
  }
}

export async function resolveLaunchableChrome(options = {}) {
  const tried = [];
  const configured =
    (options.env ?? process.env).CHROME_PATH ||
    (options.env ?? process.env).GOOGLE_CHROME_BIN ||
    (options.env ?? process.env).CHROMIUM_PATH;
  const candidates = [];
  if (configured) candidates.push(configured);
  try {
    candidates.push(
      resolveChromePath({
        ...options,
        env: {
          ...(options.env ?? process.env),
          CHROME_PATH: "",
          GOOGLE_CHROME_BIN: "",
          CHROMIUM_PATH: "",
        },
      }),
    );
  } catch {
    // Fall through to explicit candidate probing below.
  }
  candidates.push(
    "/usr/local/bin/google-chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/opt/google/chrome/chrome",
  );
  for (const candidate of [...new Set(candidates.filter(Boolean))]) {
    if (!executableExists(candidate)) continue;
    try {
      const version = readChromeVersion(candidate);
      await assertHeadlessLaunch(candidate);
      return { path: candidate, version };
    } catch (error) {
      tried.push(
        `${candidate}: ${error instanceof Error ? error.message : error}`,
      );
    }
  }
  throw new Error(
    tried.length > 0
      ? `No compatible Chrome/Chromium binary launched in headless mode. Tried: ${tried.join(" | ")}`
      : "Chrome/Chromium not found. Set CHROME_PATH to a headless-capable browser binary.",
  );
}
