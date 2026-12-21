import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  resolveChromePath,
  resolveLaunchableChrome,
} from "../apps/mcp-worker/scripts/chrome-path.mjs";

const resolveScript = fileURLToPath(
  new URL("./resolve-chrome.mjs", import.meta.url),
);

function fakeFs(entries) {
  return (path) => Boolean(entries[path]);
}

test("valid explicitly configured Chrome path is accepted", async () => {
  const chrome = await resolveLaunchableChrome({
    env: { CHROME_PATH: "/opt/chrome" },
    executableExists: fakeFs({ "/opt/chrome": true }),
    readChromeVersion: () => "Google Chrome 1.0",
    assertHeadlessLaunch: async () => true,
    log: () => {},
  });
  assert.equal(chrome.path, "/opt/chrome");
  assert.match(chrome.version, /Chrome/);
});

test("missing configured binary fails closed", () => {
  assert.throws(
    () =>
      resolveChromePath({
        env: { CHROME_PATH: "/missing/chrome" },
        exists: () => false,
      }),
    /not executable/,
  );
});

test("non-executable binary is rejected", async () => {
  await assert.rejects(
    () =>
      resolveLaunchableChrome({
        env: { CHROME_PATH: "/opt/chrome" },
        executableExists: () => false,
        extraCandidates: [],
        which: () => "",
        log: () => {},
      }),
    /not executable|not found|No compatible/,
  );
});

test("successful system browser discovery works", async () => {
  const chrome = await resolveLaunchableChrome({
    env: {},
    executableExists: fakeFs({ "/usr/bin/google-chrome": true }),
    readChromeVersion: () => "Google Chrome 2.0",
    assertHeadlessLaunch: async () => true,
    which: () => "",
    log: () => {},
  });
  assert.equal(chrome.path, "/usr/bin/google-chrome");
});

test("failed version detection tries the next candidate", async () => {
  const launched = [];
  const chrome = await resolveLaunchableChrome({
    env: {},
    executableExists: fakeFs({
      "/usr/local/bin/google-chrome": true,
      "/usr/bin/google-chrome": true,
    }),
    readChromeVersion: (path) => {
      if (path.includes("/usr/local/")) throw new Error("version failed");
      return "Google Chrome 3.0";
    },
    assertHeadlessLaunch: async (path) => {
      launched.push(path);
      return true;
    },
    which: () => "",
    log: () => {},
  });
  assert.equal(chrome.path, "/usr/bin/google-chrome");
  assert.deepEqual(launched, ["/usr/bin/google-chrome"]);
});

test("failed headless launch tries additional candidates", async () => {
  const chrome = await resolveLaunchableChrome({
    env: {},
    executableExists: fakeFs({
      "/usr/local/bin/google-chrome": true,
      "/usr/bin/chromium": true,
    }),
    readChromeVersion: () => "Chromium 4.0",
    assertHeadlessLaunch: async (path) => {
      if (path.includes("google-chrome")) throw new Error("launch failed");
      return true;
    },
    which: () => "",
    log: () => {},
  });
  assert.equal(chrome.path, "/usr/bin/chromium");
});

test("no compatible browser available fails", async () => {
  await assert.rejects(
    () =>
      resolveLaunchableChrome({
        env: {},
        executableExists: () => false,
        which: () => "",
        log: () => {},
      }),
    /not found|No compatible/,
  );
});

test("successful fallback resolution uses the later candidate", async () => {
  const chrome = await resolveLaunchableChrome({
    env: { CHROME_PATH: "/broken/chrome" },
    executableExists: fakeFs({
      "/broken/chrome": true,
      "/usr/bin/google-chrome": true,
    }),
    readChromeVersion: (path) => {
      if (path === "/broken/chrome") throw new Error("broken");
      return "Google Chrome 5.0";
    },
    assertHeadlessLaunch: async () => true,
    which: () => "",
    log: () => {},
  });
  assert.equal(chrome.path, "/usr/bin/google-chrome");
});

test("required browser provisioning failure exits non-zero", () => {
  const result = spawnSync(process.execPath, [resolveScript], {
    encoding: "utf8",
    env: {
      ...process.env,
      CHROME_PATH: "/definitely/missing/chrome",
      POROS_CHROME_REQUIRED: "1",
    },
  });
  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr + result.stdout,
    /provisioning failed|not executable/,
  );
});

test("configured path helper accepts an executable fixture", () => {
  const dir = mkdtempSync(join(tmpdir(), "poros-chrome-fixture-"));
  const bin = join(dir, "chrome");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  assert.equal(resolveChromePath({ env: { CHROME_PATH: bin } }), bin);
});
