#!/usr/bin/env node
/**
 * Real-browser regression for OAuth consent form submission.
 *
 * Chrome with Referrer-Policy: no-referrer sends Origin: null on native HTML
 * form POSTs. Consent HTML must use same-origin so Approve/Deny keep a real
 * Origin while cross-origin redirects still use no-referrer.
 *
 * Usage:
 *   node scripts/oauth-consent-browser.mjs
 *   POROS_MCP_ORIGIN=http://127.0.0.1:PORT \
 *   POROS_GATEWAY_TOKEN=... \
 *   POROS_OAUTH_CLIENT_ID=... \
 *   POROS_OAUTH_REDIRECT_URI=https://agent.example/callback \
 *   node scripts/oauth-consent-browser.mjs
 *
 * When POROS_MCP_ORIGIN is unset, boots a local probe that mirrors Worker
 * consent Referrer-Policy and Origin checks (Approve/Deny + rejections).
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

function executableExists(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveChromePath() {
  const configured =
    process.env.CHROME_PATH ||
    process.env.GOOGLE_CHROME_BIN ||
    process.env.CHROMIUM_PATH;
  if (configured) {
    if (!executableExists(configured)) {
      throw new Error(`Configured Chrome path is not executable: ${configured}`);
    }
    return configured;
  }
  const candidates = [
    "/usr/local/bin/google-chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
  ];
  for (const candidate of candidates) {
    if (executableExists(candidate)) return candidate;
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

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
    server.on("error", reject);
  });
}

async function waitForJson(url, attempts = 100) {
  let lastError;
  for (let i = 0; i < attempts; i++) {
    try {
      const response = await fetch(url);
      if (response.ok) return response.json();
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await delay(100);
  }
  throw new Error(
    `Timed out waiting for ${url}${lastError ? `: ${lastError.message}` : ""}`,
  );
}

class Cdp {
  #ws;
  #nextId = 0;
  #pending = new Map();
  #listeners = new Map();

  static async connect(webSocketDebuggerUrl) {
    const cdp = new Cdp();
    cdp.#ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      cdp.#ws.addEventListener("open", resolve, { once: true });
      cdp.#ws.addEventListener("error", reject, { once: true });
    });
    cdp.#ws.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.method && cdp.#listeners.has(message.method)) {
        for (const listener of cdp.#listeners.get(message.method)) {
          listener(message.params);
        }
      }
      if (message.id == null || !cdp.#pending.has(message.id)) return;
      const { resolve, reject } = cdp.#pending.get(message.id);
      cdp.#pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    });
    return cdp;
  }

  send(method, params = {}) {
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, listener) {
    const listeners = this.#listeners.get(method) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(method, listeners);
    return () => listeners.delete(listener);
  }

  once(method, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Timed out waiting for ${method}`));
      }, timeoutMs);
      const off = this.on(method, (params) => {
        clearTimeout(timer);
        off();
        resolve(params);
      });
    });
  }

  close() {
    this.#ws.close();
  }
}

async function withChromePage(run) {
  const chromePath = resolveChromePath();
  const debugPort = await freePort();
  const userDataDir = mkdtempSync(join(tmpdir(), "poros-oauth-chrome-"));
  let stderr = "";
  const chrome = spawn(
    chromePath,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--remote-allow-origins=*",
      `--remote-debugging-address=127.0.0.1`,
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  chrome.stderr.setEncoding("utf8");
  chrome.stderr.on("data", (chunk) => {
    stderr += chunk;
    if (stderr.length > 8000) stderr = stderr.slice(-8000);
  });
  const spawnFailure = new Promise((_, reject) => {
    chrome.once("error", (error) => {
      reject(
        new Error(
          `Failed to launch Chrome at ${chromePath}: ${error.message}`,
        ),
      );
    });
    chrome.once("exit", (code, signal) => {
      reject(
        new Error(
          `Chrome exited before DevTools became ready (code=${code}, signal=${signal})${stderr ? `\n${stderr}` : ""}`,
        ),
      );
    });
  });
  try {
    await Promise.race([
      waitForJson(`http://127.0.0.1:${debugPort}/json/version`),
      spawnFailure,
    ]);
    // Once DevTools is up, an intentional later exit should not reject the suite.
    chrome.removeAllListeners("exit");
    const targets = await waitForJson(
      `http://127.0.0.1:${debugPort}/json/list`,
    );
    const pageTarget =
      targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ??
      targets.find((t) => t.webSocketDebuggerUrl);
    assert.ok(pageTarget, "Chrome page target missing");
    const cdp = await Cdp.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Fetch.enable", {
      patterns: [{ urlPattern: "*", requestStage: "Response" }],
    });
    try {
      return await run(cdp);
    } finally {
      cdp.close();
    }
  } catch (error) {
    if (stderr) {
      error.message = `${error.message}\nChrome stderr:\n${stderr}`;
    }
    throw error;
  } finally {
    chrome.kill("SIGKILL");
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  const wanted = name.toLowerCase();
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      if (String(entry.name).toLowerCase() === wanted) return String(entry.value);
    }
    return undefined;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return String(value);
  }
  return undefined;
}

async function browserSubmit(url, { credential, decision }) {
  return withChromePage(async (cdp) => {
    const loaded = cdp.once("Page.loadEventFired");
    const continueFetch = cdp.on("Fetch.requestPaused", (params) => {
      void cdp
        .send("Fetch.continueResponse", { requestId: params.requestId })
        .catch(() => {});
    });
    await cdp.send("Page.navigate", { url });
    await loaded;
    const fill = credential
      ? `const input = document.querySelector('input[name="credential"]');
         if (input) input.value = ${JSON.stringify(credential)};`
      : "";
    // Capture the consent POST redirect Location via Fetch.requestPaused. Chrome
    // no longer always exposes Location on Network.responseReceived, and the
    // external callback host may be unreachable in this environment.
    const redirectSeen = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for consent redirect")),
        8000,
      );
      const off = cdp.on("Fetch.requestPaused", (params) => {
        const status = params?.responseStatusCode;
        const location = headerValue(params?.responseHeaders, "location");
        const requestUrl = String(params?.request?.url ?? "");
        if (
          status >= 300 &&
          status < 400 &&
          location &&
          requestUrl.includes("/authorize")
        ) {
          clearTimeout(timer);
          off();
          resolve(location);
        }
      });
    });
    await cdp.send("Runtime.evaluate", {
      expression: `${fill}
        const button = document.querySelector('button[name="decision"][value=${JSON.stringify(decision)}]');
        if (!button) throw new Error('decision button missing');
        button.click();`,
      awaitPromise: false,
    });
    try {
      const href = await redirectSeen;
      return { body: "", href };
    } finally {
      continueFetch();
    }
  });
}

function startProbeServer() {
  const posts = [];
  const handles = new Map();
  const server = createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const url = new URL(req.url, origin);
    if (req.method === "GET" && url.pathname === "/authorize") {
      const handle = randomBytes(16).toString("hex");
      handles.set(handle, true);
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "same-origin",
        "content-security-policy":
          "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      });
      res.end(`<!doctype html>
<html lang="en"><body>
<main>
<h1>Connect to Poros</h1>
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${handle}"/>
<label>Gateway principal token
<input type="password" name="credential" maxlength="512" autocomplete="off"/>
</label>
<button name="decision" value="approve">Approve</button>
<button name="decision" value="deny">Deny</button>
</form>
</main>
</body></html>`);
      return;
    }
    if (req.method === "POST" && url.pathname === "/authorize") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString("utf8");
      const form = new URLSearchParams(body);
      const requestOrigin = req.headers.origin ?? "<missing>";
      posts.push({
        origin: requestOrigin,
        referer: req.headers.referer ?? "<missing>",
        decision: form.get("decision"),
        handle: form.get("handle"),
        credential: form.get("credential") ?? "",
      });
      const normalized = URL.canParse(requestOrigin)
        ? new URL(requestOrigin).origin.toLowerCase()
        : null;
      if (!normalized || normalized !== origin.toLowerCase()) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: { code: "ORIGIN_NOT_ALLOWED" },
          }),
        );
        return;
      }
      if (
        !req.headers["content-type"]?.startsWith(
          "application/x-www-form-urlencoded",
        )
      ) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_request" }));
        return;
      }
      const decision = form.get("decision");
      const handle = form.get("handle") ?? "";
      if (!handles.has(handle) || (decision !== "approve" && decision !== "deny")) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_request" }));
        return;
      }
      handles.delete(handle);
      if (decision === "deny") {
        res.writeHead(303, {
          location: "https://agent.example/callback?error=access_denied",
          "referrer-policy": "no-referrer",
        });
        res.end();
        return;
      }
      const credential = form.get("credential") ?? "";
      if (credential !== "synthetic-principal-proof") {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "access_denied" }));
        return;
      }
      res.writeHead(303, {
        location:
          "https://agent.example/callback?code=browser-fixture&state=client-state",
        "referrer-policy": "no-referrer",
      });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        origin: `http://127.0.0.1:${port}`,
        posts,
        close: () =>
          new Promise((r, j) => server.close((e) => (e ? j(e) : r()))),
      });
    });
  });
}

async function rejectProgrammatic(authorizeUrl, fields, requestOrigin) {
  const page = await fetch(authorizeUrl);
  const html = await page.text();
  const handle = html.match(/name="handle"\s+value="([^"]+)"/)?.[1];
  assert.ok(handle);
  const cookie = page.headers.getSetCookie?.()[0]?.split(";")[0];
  const headers = {
    origin: requestOrigin,
    "content-type": "application/x-www-form-urlencoded",
  };
  if (cookie) headers.cookie = cookie;
  const target = new URL(authorizeUrl);
  const response = await fetch(`${target.origin}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers,
    body: new URLSearchParams({ handle, ...fields }),
  });
  return response;
}

async function runProbeSuite() {
  const probe = await startProbeServer();
  try {
    const denied = await browserSubmit(`${probe.origin}/authorize`, {
      decision: "deny",
    });
    assert.match(denied.href, /error=access_denied/);
    assert.equal(probe.posts.at(-1)?.origin, probe.origin);
    assert.notEqual(probe.posts.at(-1)?.origin, "null");

    const approved = await browserSubmit(`${probe.origin}/authorize`, {
      decision: "approve",
      credential: "synthetic-principal-proof",
    });
    assert.match(approved.href, /code=browser-fixture/);
    assert.equal(probe.posts.at(-1)?.origin, probe.origin);
    assert.equal(probe.posts.at(-1)?.credential, "synthetic-principal-proof");

    const nullOrigin = await rejectProgrammatic(
      `${probe.origin}/authorize`,
      { decision: "approve", credential: "synthetic-principal-proof" },
      "null",
    );
    assert.equal(nullOrigin.status, 403);
    assert.equal((await nullOrigin.json()).error.code, "ORIGIN_NOT_ALLOWED");

    const crossOrigin = await rejectProgrammatic(
      `${probe.origin}/authorize`,
      { decision: "approve", credential: "synthetic-principal-proof" },
      "https://other.example",
    );
    assert.equal(crossOrigin.status, 403);
    assert.equal((await crossOrigin.json()).error.code, "ORIGIN_NOT_ALLOWED");

    console.log(
      "PASS: browser consent Approve/Deny send same-origin Origin; null and cross-origin remain rejected",
    );
  } finally {
    await probe.close();
  }
}

async function pkceChallenge(verifier) {
  return createHash("sha256").update(verifier).digest("base64url");
}

async function runAgainstWorker() {
  const origin = process.env.POROS_MCP_ORIGIN;
  const token = process.env.POROS_GATEWAY_TOKEN;
  const clientId = process.env.POROS_OAUTH_CLIENT_ID;
  const redirectUri =
    process.env.POROS_OAUTH_REDIRECT_URI ?? "https://agent.example/callback";
  assert.ok(origin && token && clientId, "Worker mode requires origin, token, client id");

  const verifier = "v".repeat(48);
  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    resource: `${origin}/mcp`,
    scope: "poros:read poros:search",
    state: "browser-fixture",
    code_challenge_method: "S256",
    code_challenge: await pkceChallenge(verifier),
  });

  const denyPage = await fetch(`${origin}/authorize?${query}`);
  assert.equal(denyPage.headers.get("referrer-policy"), "same-origin");
  const denied = await browserSubmit(`${origin}/authorize?${query}`, {
    decision: "deny",
  });
  assert.match(denied.href, /error=access_denied/);

  const approvePage = await fetch(`${origin}/authorize?${query}`);
  assert.equal(approvePage.headers.get("referrer-policy"), "same-origin");
  const approved = await browserSubmit(`${origin}/authorize?${query}`, {
    decision: "approve",
    credential: token,
  });
  assert.match(approved.href, /[?&]code=/);

  const nullOrigin = await rejectProgrammatic(
    `${origin}/authorize?${query}`,
    { decision: "approve", credential: token },
    "null",
  );
  assert.equal(nullOrigin.status, 403);

  const crossOrigin = await rejectProgrammatic(
    `${origin}/authorize?${query}`,
    { decision: "approve", credential: token },
    "https://other.example",
  );
  assert.equal(crossOrigin.status, 403);

  console.log(
    "PASS: worker browser consent Approve/Deny succeeded; null and cross-origin remain rejected",
  );
}

export {
  browserSubmit,
  rejectProgrammatic,
  runProbeSuite,
  runAgainstWorker,
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.env.POROS_MCP_ORIGIN ? "worker" : "probe";
  try {
    if (mode === "worker") await runAgainstWorker();
    else await runProbeSuite();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
