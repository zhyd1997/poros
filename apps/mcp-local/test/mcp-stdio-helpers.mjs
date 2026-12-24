import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const mcpBin = fileURLToPath(
  new URL("../bin/poros-mcp", import.meta.url),
);
export const cliBin = fileURLToPath(
  new URL("../../cli/bin/poros", import.meta.url),
);

export function runCliJson(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliBin, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

export function isChildClosed(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

export function trackChild(child) {
  let stderr = "";
  let spawnError = null;
  let closedResult = null;
  const stderrWaiters = new Set();
  let resolveClosed;
  const closed = new Promise((resolve) => {
    resolveClosed = resolve;
  });

  const notify = () => {
    for (const waiter of stderrWaiters) waiter();
  };

  if (child.stderr) {
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      notify();
    });
  }

  child.once("error", (error) => {
    spawnError = error;
    notify();
  });
  child.once("close", (code, signal) => {
    closedResult = { code, signal, error: spawnError };
    resolveClosed(closedResult);
    notify();
  });

  function withTimeout(promise, timeoutMs, message) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  return {
    child,
    closed,
    get stderr() {
      return stderr;
    },
    get spawnError() {
      return spawnError;
    },
    async waitUntilClosed(timeoutMs, message) {
      return closedResult ?? (await withTimeout(closed, timeoutMs, message));
    },
    async waitForClose(timeoutMs, message) {
      if (spawnError) throw spawnError;
      const result = await this.waitUntilClosed(timeoutMs, message);
      if (result.error) throw result.error;
      return result;
    },
    waitForStderr(predicate, timeoutMs, message) {
      if (predicate(stderr)) return Promise.resolve(stderr);
      if (spawnError) return Promise.reject(spawnError);
      if (closedResult) {
        return Promise.reject(
          closedResult.error ??
            new Error(
              `${message}: process closed before expected stderr (code=${closedResult.code}, signal=${closedResult.signal})`,
            ),
        );
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(message));
        }, timeoutMs);
        const check = () => {
          if (predicate(stderr)) {
            cleanup();
            resolve(stderr);
            return;
          }
          if (spawnError) {
            cleanup();
            reject(spawnError);
            return;
          }
          if (closedResult) {
            cleanup();
            reject(
              closedResult.error ??
                new Error(
                  `${message}: process closed before expected stderr (code=${closedResult.code}, signal=${closedResult.signal})`,
                ),
            );
          }
        };
        const cleanup = () => {
          clearTimeout(timer);
          stderrWaiters.delete(check);
        };
        stderrWaiters.add(check);
      });
    },
  };
}

export function cleanEnv(overrides = {}) {
  const env = { ...process.env };
  delete env.POROS_EXECUTION_MODE;
  delete env.POROS_GATEWAY_URL;
  delete env.POROS_GATEWAY_TOKEN;
  delete env.POROS_GATEWAY_ALLOW_INSECURE_LOCAL;
  delete env.EXA_API_KEY;
  delete env.FIRECRAWL_API_KEY;
  return { ...env, ...overrides };
}

export function assertLocalAuth(result, scheme) {
  const auth = result.structuredContent.authentication;
  assert.equal(auth.scheme, scheme);
  assert.equal(auth.oauthSupported, false);
  assert.match(auth.oauthExtensionBoundary, /Gateway|direct|fixture/);
  assert.ok(result.content[0].text.includes(`scheme=${scheme}`));
  assert.ok(result.content[0].text.includes("oauthSupported=false"));
  assert.ok(result.content[0].text.includes(auth.oauthExtensionBoundary));
  assert.doesNotMatch(JSON.stringify(result), /v0\.3|OIDC|planned behind/);
}

export async function stopChild(
  tracked,
  { termMs = 2000, killMs = 2000 } = {},
) {
  const { child } = tracked;
  if (!tracked.spawnError && !isChildClosed(child) && child.pid) {
    child.kill("SIGTERM");
    try {
      await tracked.waitUntilClosed(termMs, "SIGTERM shutdown timed out");
    } catch (error) {
      if (!isChildClosed(child) && child.pid) child.kill("SIGKILL");
      await tracked.waitUntilClosed(killMs, "SIGKILL shutdown timed out");
      if (!isChildClosed(child)) throw error;
    }
  }
  await tracked.waitUntilClosed(killMs, "Child close wait timed out");
}
