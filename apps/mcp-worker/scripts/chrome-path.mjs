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

export const SYSTEM_CHROME_CANDIDATES = [
  "/usr/local/bin/google-chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
  "/opt/google/chrome/chrome",
];

const PATH_CHROME_NAMES = [
  "google-chrome",
  "google-chrome-stable",
  "chromium",
  "chromium-browser",
];

function nowMs() {
  return Date.now();
}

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
  exists = executableExists,
  which = defaultWhich,
} = {}) {
  const configured =
    env.CHROME_PATH || env.GOOGLE_CHROME_BIN || env.CHROMIUM_PATH;
  if (configured) {
    if (!exists(configured)) {
      throw new Error(
        `Configured Chrome path is not executable: ${configured}`,
      );
    }
    return configured;
  }
  const candidates = [...extraCandidates, ...SYSTEM_CHROME_CANDIDATES];
  for (const candidate of candidates) {
    if (candidate && exists(candidate)) return candidate;
  }
  for (const name of PATH_CHROME_NAMES) {
    const path = which(name);
    if (path && exists(path)) return path;
  }
  throw new Error(
    "Chrome/Chromium not found. Set CHROME_PATH to a headless-capable browser binary.",
  );
}

function defaultWhich(name) {
  const found = spawnSync("which", [name], { encoding: "utf8" });
  const path = found.stdout?.trim();
  return found.status === 0 && path ? path : "";
}

export function readChromeVersion(
  chromePath,
  { spawnSyncFn = spawnSync } = {},
) {
  const result = spawnSyncFn(chromePath, ["--version"], {
    encoding: "utf8",
    timeout: 15000,
  });
  if (result.error) {
    throw new Error(
      `Failed to read Chrome version from ${chromePath}: ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `Failed to read Chrome version from ${chromePath}: ${result.stderr || result.stdout || "non-zero exit"}`,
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

async function waitForExit(child, timeoutMs) {
  if (child.exitCode != null || child.signalCode != null) return;
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    delay(timeoutMs),
  ]);
}

async function removeDirWithRetry(path) {
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      rmSync(path, { recursive: true, force: true });
      return;
    } catch (error) {
      lastError = error;
      await delay(50 * (attempt + 1));
    }
  }
  if (lastError) throw lastError;
}

export async function assertHeadlessLaunch(
  chromePath,
  { spawnFn = spawn, timeoutMs = 15000, fetchFn = fetch } = {},
) {
  const started = nowMs();
  const userDataDir = mkdtempSync(join(tmpdir(), "poros-chrome-launch-"));
  const debugPort = await freePort();
  const chrome = spawnFn(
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
  chrome.stderr?.setEncoding?.("utf8");
  chrome.stderr?.on?.("data", (chunk) => {
    stderr += chunk;
    if (stderr.length > 4000) stderr = stderr.slice(-4000);
  });
  const spawnFailure = new Promise((_, reject) => {
    chrome.once("error", (error) => {
      reject(
        new Error(`Failed to launch Chrome at ${chromePath}: ${error.message}`),
      );
    });
  });
  try {
    const deadline = Date.now() + timeoutMs;
    let lastError;
    while (Date.now() < deadline) {
      if (chrome.exitCode != null) {
        throw new Error(
          `Chrome exited before DevTools became ready (code=${chrome.exitCode})${stderr ? `\n${stderr}` : ""}`,
        );
      }
      try {
        const response = await Promise.race([
          fetchFn(`http://127.0.0.1:${debugPort}/json/version`),
          spawnFailure,
        ]);
        if (response?.ok) {
          return {
            ok: true,
            startupMs: nowMs() - started,
          };
        }
        lastError = new Error(`HTTP ${response?.status}`);
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.startsWith("Failed to launch Chrome")
        ) {
          throw error;
        }
        lastError = error;
      }
      await delay(100);
    }
    throw new Error(
      `Chrome at ${chromePath} failed to launch in headless mode${lastError ? `: ${lastError.message}` : ""}${stderr ? `\n${stderr}` : ""}`,
    );
  } finally {
    const cleanupStarted = nowMs();
    try {
      chrome.kill("SIGKILL");
    } catch {
      // The process may already have exited.
    }
    await waitForExit(chrome, 2000);
    await removeDirWithRetry(userDataDir);
    assertHeadlessLaunch.lastCleanupMs = nowMs() - cleanupStarted;
  }
}

export async function resolveLaunchableChrome(options = {}) {
  const env = options.env ?? process.env;
  const exists = options.executableExists ?? executableExists;
  const readVersion = options.readChromeVersion ?? readChromeVersion;
  const launch = options.assertHeadlessLaunch ?? assertHeadlessLaunch;
  const which = options.which ?? defaultWhich;
  const log = options.log ?? console.log;
  const timings = {
    discoveryMs: 0,
    versionMs: 0,
    launchMs: 0,
    cleanupMs: 0,
  };
  const tried = [];
  const discoveryStarted = nowMs();
  const configured =
    env.CHROME_PATH || env.GOOGLE_CHROME_BIN || env.CHROMIUM_PATH;
  if (configured && !exists(configured)) {
    throw new Error(`Configured Chrome path is not executable: ${configured}`);
  }
  const candidates = [];
  if (configured) candidates.push(configured);
  try {
    candidates.push(
      resolveChromePath({
        env: {
          ...env,
          CHROME_PATH: "",
          GOOGLE_CHROME_BIN: "",
          CHROMIUM_PATH: "",
        },
        extraCandidates: options.extraCandidates ?? [],
        exists,
        which,
      }),
    );
  } catch {
    // Fall through to explicit candidate probing below.
  }
  candidates.push(...SYSTEM_CHROME_CANDIDATES);
  timings.discoveryMs = nowMs() - discoveryStarted;

  for (const candidate of new Set(candidates.filter(Boolean))) {
    if (!exists(candidate)) {
      if (configured && candidate === configured) {
        tried.push(`${candidate}: not executable`);
      }
      continue;
    }
    try {
      const versionStarted = nowMs();
      const version = readVersion(candidate);
      timings.versionMs += nowMs() - versionStarted;
      const launchStarted = nowMs();
      await launch(candidate);
      timings.launchMs += nowMs() - launchStarted;
      timings.cleanupMs += assertHeadlessLaunch.lastCleanupMs ?? 0;
      log(
        `Chrome timing: discovery=${timings.discoveryMs}ms version=${timings.versionMs}ms launch=${timings.launchMs}ms cleanup=${timings.cleanupMs}ms`,
      );
      return { path: candidate, version, timings };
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
