#!/usr/bin/env node
/**
 * Real-browser regression for OAuth consent form submission.
 *
 * Chrome with Referrer-Policy: no-referrer sends Origin: null on native HTML
 * form POSTs. Consent HTML must use same-origin so Approve/Deny keep a real
 * Origin. The POST response is a same-origin completion page: Chrome applies
 * form-action to every hop of a form POST redirect chain and reports the
 * violation against the original action URL, so a 303 into a multi-hop
 * callback never finishes. location.replace is a new navigation.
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
import {
  accessSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const stylesSource = readFileSync(
  join(scriptDir, "../src/ui/styles.ts"),
  "utf8",
);
const oauthUiCss = stylesSource.match(
  /export const OAUTH_UI_CSS = \/\* css \*\/ `([\s\S]*?)`;/,
)?.[1];
if (!oauthUiCss) throw new Error("Unable to load OAuth UI CSS for browser probe");
const oauthUiStyleHash =
  "sha256-" + createHash("sha256").update(oauthUiCss).digest("base64");
const porosMarkSvg = `<span class="brand-mark"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28" role="img" aria-hidden="true" focusable="false">
  <rect width="28" height="28" rx="7" fill="currentColor" opacity="0.08"/>
  <path fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" d="M8.2 9.2h11.6M11.2 9.2v10.1c0 1.35-.7 2.35-2.1 2.35M16.8 9.2v10.1c0 1.35.7 2.35 2.1 2.35"/>
</svg></span>`;
const docsFooterHtml = `<footer class="footer">
    <p>
      Authorization runs on the Poros origin. Tokens stay in this form and are
      not sent to the requesting application.
    </p>
    <p class="footer-links">
      <a href="https://github.com/zhyd1997/poros/blob/main/docs/oauth.md" rel="noreferrer noopener" referrerpolicy="no-referrer">OAuth documentation</a>
      ·
      <a href="https://github.com/zhyd1997/poros" rel="noreferrer noopener" referrerpolicy="no-referrer">GitHub</a>
    </p>
  </footer>`;

const screenshotDir =
  process.env.POROS_OAUTH_SCREENSHOT_DIR ||
  join(scriptDir, "../../../.artifacts/oauth-ui");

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
      throw new Error(
        `Configured Chrome path is not executable: ${configured}`,
      );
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
        new Error(`Failed to launch Chrome at ${chromePath}: ${error.message}`),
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
    await cdp.send("Log.enable");
    await cdp.send("Network.enable");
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
      if (String(entry.name).toLowerCase() === wanted)
        return String(entry.value);
    }
    return undefined;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return String(value);
  }
  return undefined;
}

function decodeHtmlAttribute(value) {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">");
}

function scriptLiteral(value) {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

async function traceConsent(
  url,
  { credential, decision, until, timeoutMs = 8000 },
) {
  return withChromePage(async (cdp) => {
    const violations = [];
    const documents = [];
    let completionHref = "";
    let authorizeStatus = 0;
    let authorizeCsp = "";
    const state = () => ({
      violations,
      documents,
      completionHref,
      authorizeStatus,
    });
    let finish = () => {};
    const done = new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      finish = () => {
        clearTimeout(timer);
        setTimeout(resolve, 1500);
      };
    });
    const consider = () => {
      if (until && until(state())) finish();
    };
    cdp.on("Log.entryAdded", (params) => {
      const text = String(params?.entry?.text ?? "").trim();
      if (/content security policy|form-action|sending form data/i.test(text)) {
        violations.push(text);
        consider();
      }
    });
    cdp.on("Network.requestWillBeSent", (params) => {
      if (params?.type !== "Document") return;
      const requestUrl = String(params?.request?.url ?? "");
      if (!/^https?:/.test(requestUrl)) return;
      documents.push({
        url: requestUrl,
        method: String(params?.request?.method ?? ""),
        referrer: headerValue(params?.request?.headers, "referer") ?? null,
      });
      consider();
    });
    await cdp.send("Fetch.enable", {
      patterns: [{ urlPattern: "*", requestStage: "Response" }],
    });
    cdp.on("Fetch.requestPaused", (params) => {
      void (async () => {
        try {
          const status = params?.responseStatusCode ?? 0;
          const requestUrl = String(params?.request?.url ?? "");
          if (requestUrl.includes("/authorize") && status) {
            authorizeStatus = status;
            authorizeCsp =
              headerValue(params?.responseHeaders, "content-security-policy") ??
              "";
          }
          if (
            params?.request?.method === "POST" &&
            requestUrl.includes("/authorize") &&
            status === 200
          ) {
            const body = await cdp.send("Fetch.getResponseBody", {
              requestId: params.requestId,
            });
            const text = body.base64Encoded
              ? Buffer.from(body.body, "base64").toString("utf8")
              : String(body.body ?? "");
            const href = text.match(/<a[^>]*\shref="([^"]*)"/)?.[1];
            if (href) completionHref = decodeHtmlAttribute(href);
          }
        } catch {
          // The response body is only needed for the completion link.
        }
        await cdp
          .send("Fetch.continueResponse", { requestId: params.requestId })
          .catch(() => {});
        consider();
      })();
    });
    const loaded = cdp.once("Page.loadEventFired");
    await cdp.send("Page.navigate", { url });
    await loaded;
    const fill = credential
      ? `const input = document.querySelector('input[name="credential"]');
         if (input) input.value = ${JSON.stringify(credential)};`
      : "";
    const clicked = await cdp.send("Runtime.evaluate", {
      expression: `${fill}
        const button = document.querySelector('button[name="decision"][value=${JSON.stringify(decision)}]');
        if (!button) "missing";
        else { button.click(); "clicked"; }`,
      returnByValue: true,
    });
    if (clicked.result?.value === "missing") {
      throw new Error("decision button missing");
    }
    await done;
    return {
      violations,
      documents,
      completionHref,
      authorizeStatus,
      authorizeCsp,
    };
  });
}

async function browserSubmit(url, options) {
  const traced = await traceConsent(url, {
    ...options,
    until: (state) =>
      Boolean(state.completionHref) || state.violations.length > 0,
  });
  if (traced.violations.length) {
    throw new Error(traced.violations.join("\n"));
  }
  if (!traced.completionHref) {
    throw new Error("Timed out waiting for the same-origin completion page");
  }
  return { body: "", href: traced.completionHref, ...traced };
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function escapeAttr(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function completionPage(redirectTo, outcome = "approved") {
  const nonce = randomBytes(16).toString("base64url");
  const approved = outcome === "approved";
  const title = approved ? "Authorization approved" : "Authorization cancelled";
  return {
    nonce,
    html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<style>${oauthUiCss}</style>
<script nonce="${nonce}">location.replace(${scriptLiteral(redirectTo)})</script>
</head>
<body>
<div class="page"><div class="shell"><div class="card">
<div class="brand">${porosMarkSvg}<span class="brand-wordmark">Poros</span></div>
<p class="status ${approved ? "status-ok" : "status-warn"}" role="status">${approved ? "Approved" : "Cancelled"}</p>
<h1>${title}</h1>
<p class="lead">Returning you to the requesting application…</p>
<p><a class="btn btn-primary" href="${escapeAttr(redirectTo)}" rel="noreferrer">Continue</a></p>
</div></div></div>
</body>
</html>`,
  };
}

function errorPage() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Access token rejected</title>
<style>${oauthUiCss}</style>
</head>
<body>
<div class="page"><div class="shell"><div class="card">
<div class="brand">${porosMarkSvg}<span class="brand-wordmark">Poros</span></div>
<p class="status status-warn" role="alert">Authorization error</p>
<h1>Access token rejected</h1>
<p class="lead">The Poros Access Token could not be verified, or it is not allowed to authorize this connection.</p>
<p>Confirm the token with your Poros administrator, then restart the connection from the requesting application. Do not reuse this authorization page.</p>
${docsFooterHtml}
</div></div></div>
</body>
</html>`;
}

function consentPageHtml(handle, clientName = "Synthetic Agent") {
  const longName = escapeAttr(clientName);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Connect to Poros</title>
<style>${oauthUiCss}</style>
</head>
<body>
<div class="page"><div class="shell"><div class="card">
<div class="brand">${porosMarkSvg}<span class="brand-wordmark">Poros</span></div>
<p class="eyebrow">Authorization</p>
<h1>Connect to Poros</h1>
<p class="lead">Connect your AI agent to global job opportunities.</p>
<section class="section">
<h2 class="section-title">Requesting client</h2>
<ul class="meta-list">
<li><span class="meta-label">Client name</span><span class="meta-value client-name">${longName}</span></li>
<li><span class="meta-label">Callback host</span><span class="meta-value">127.0.0.1</span></li>
</ul>
<p class="note">This client is requesting access to Poros. Dynamically registered client names are self-reported and are not verified identities.</p>
</section>
<section class="section">
<h2 class="section-title">Requested permissions</h2>
<ul class="perm-list">
<li><span class="perm-label">poros:read</span><span class="perm-desc">Discover Poros tools and search capabilities.</span></li>
<li><span class="perm-label">poros:search</span><span class="perm-desc">Search job opportunities using your allocated provider quota.</span></li>
</ul>
<p class="note">Search operations may consume your allocated provider quota.</p>
</section>
<form method="post" action="/authorize" autocomplete="off">
<input type="hidden" name="handle" value="${handle}"/>
<label class="field" for="credential">
<span class="field-label">Poros Access Token</span>
<span class="field-help" id="credential-help">Enter the access token provided by your Poros administrator.</span>
<input id="credential" type="password" name="credential" maxlength="512" autocomplete="off" required aria-describedby="credential-help"/>
</label>
<div class="actions">
<button class="btn btn-primary" type="submit" name="decision" value="approve">Authorize</button>
<button class="btn btn-secondary" type="submit" name="decision" value="deny" formnovalidate>Cancel</button>
</div>
</form>
${docsFooterHtml}
</div></div></div>
</body>
</html>`;
}

function startProbeServer() {
  const posts = [];
  const traffic = [];
  const handles = new Map();
  const note = (role, req, body = "") => {
    traffic.push({
      role,
      method: req.method,
      url: req.url,
      origin: req.headers.origin ?? null,
      referer: req.headers.referer ?? null,
      credential:
        body.includes("synthetic-principal-proof") ||
        req.url.includes("synthetic-principal-proof"),
    });
  };
  let relay;
  let direct;
  const server = createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const relayCallback = `http://127.0.0.1:${relay.address().port}/callback`;
    const directCallback = `http://127.0.0.1:${direct.address().port}/land`;
    const url = new URL(req.url, origin);
    if (req.method === "GET" && url.pathname === "/screenshot/consent") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": `default-src 'none'; style-src '${oauthUiStyleHash}'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
      });
      res.end(
        consentPageHtml(
          "screenshot-handle",
          url.searchParams.get("client_name") || "Synthetic Agent",
        ),
      );
      return;
    }
    if (req.method === "GET" && url.pathname === "/screenshot/completion") {
      const page = completionPage(
        "https://agent.example/callback?code=fixture&state=s",
        "approved",
      );
      // Strip the auto-navigation script for a stable screenshot.
      const html = page.html.replace(/<script[\s\S]*?<\/script>/, "");
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": `default-src 'none'; style-src '${oauthUiStyleHash}'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
      });
      res.end(html);
      return;
    }
    if (req.method === "GET" && url.pathname === "/screenshot/error") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": `default-src 'none'; style-src '${oauthUiStyleHash}'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
      });
      res.end(errorPage());
      return;
    }
    if (req.method === "GET" && url.pathname === "/authorize") {
      const destination =
        url.searchParams.get("destination") === "relay" ? "relay" : "direct";
      const flow =
        url.searchParams.get("flow") === "legacy" ? "legacy" : "completion";
      const callback = destination === "relay" ? relayCallback : directCallback;
      const requested = url.searchParams.get("redirect_uri");
      if (requested && requested !== callback) {
        res.writeHead(400, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end("invalid_request");
        return;
      }
      const handle = randomBytes(16).toString("hex");
      const clientName =
        url.searchParams.get("client_name") || "Synthetic Agent";
      handles.set(handle, { callback, flow });
      const formAction = "form-action 'self'";
      const legacyAction =
        flow === "legacy"
          ? `${formAction} http://127.0.0.1:${relay.address().port}`
          : formAction;
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "same-origin",
        "x-content-type-options": "nosniff",
        "content-security-policy": `default-src 'none'; style-src '${oauthUiStyleHash}'; ${legacyAction}; frame-ancestors 'none'; base-uri 'none'`,
      });
      res.end(consentPageHtml(handle, clientName));
      return;
    }
    if (req.method === "POST" && url.pathname === "/authorize") {
      const body = await readBody(req);
      note("authorize", req, body);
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
        res.writeHead(403, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify({ error: { code: "ORIGIN_NOT_ALLOWED" } }));
        return;
      }
      if (
        !req.headers["content-type"]?.startsWith(
          "application/x-www-form-urlencoded",
        )
      ) {
        res.writeHead(403, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify({ error: "invalid_request" }));
        return;
      }
      const decision = form.get("decision");
      const handle = form.get("handle") ?? "";
      const saved = handles.get(handle);
      if (!saved || (decision !== "approve" && decision !== "deny")) {
        res.writeHead(400, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify({ error: "invalid_request" }));
        return;
      }
      handles.delete(handle);
      if (
        decision === "approve" &&
        (form.get("credential") ?? "") !== "synthetic-principal-proof"
      ) {
        const accept = req.headers.accept ?? "";
        const wantsHtml =
          accept.includes("text/html") &&
          (!accept.includes("application/json") ||
            accept.indexOf("text/html") <= accept.indexOf("application/json"));
        if (wantsHtml) {
          res.writeHead(403, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "referrer-policy": "same-origin",
            "x-content-type-options": "nosniff",
            "content-security-policy": `default-src 'none'; style-src '${oauthUiStyleHash}'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
          });
          res.end(errorPage());
          return;
        }
        res.writeHead(403, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify({ error: "access_denied" }));
        return;
      }
      const location =
        decision === "deny"
          ? `${saved.callback}?error=access_denied&state=client-state`
          : `${saved.callback}?code=browser-fixture&state=client-state`;
      if (saved.flow === "legacy") {
        res.writeHead(303, {
          location,
          "referrer-policy": "no-referrer",
          "cache-control": "no-store",
        });
        res.end();
        return;
      }
      const page = completionPage(
        location,
        decision === "deny" ? "denied" : "approved",
      );
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "content-security-policy": `default-src 'none'; style-src '${oauthUiStyleHash}'; script-src 'nonce-${page.nonce}'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
      });
      res.end(page.html);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const relayServer = createServer(async (req, res) => {
    note("relay", req);
    const target = new URL(req.url, `http://127.0.0.1:${relay.address().port}`);
    const next = new URL(`http://127.0.0.1:${direct.address().port}/done`);
    next.search = target.search;
    res.writeHead(302, {
      location: next.href,
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    });
    res.end();
  });
  const directServer = createServer(async (req, res) => {
    note("direct", req);
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    });
    res.end("<!doctype html><title>callback</title><p>arrived</p>");
  });
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      relayServer.listen(0, "127.0.0.1", () => {
        directServer.listen(0, "127.0.0.1", () => {
          relay = relayServer;
          direct = directServer;
          resolve({
            origin: `http://127.0.0.1:${server.address().port}`,
            relayOrigin: `http://127.0.0.1:${relayServer.address().port}`,
            directOrigin: `http://127.0.0.1:${directServer.address().port}`,
            posts,
            traffic,
            close: async () => {
              await Promise.all([
                closeServer(server),
                closeServer(relayServer),
                closeServer(directServer),
              ]);
            },
          });
        });
      });
    });
    server.on("error", reject);
    relayServer.on("error", reject);
    directServer.on("error", reject);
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

function since(probe, mark) {
  return probe.traffic.slice(mark);
}

async function runProbeSuite() {
  const probe = await startProbeServer();
  const proof = "synthetic-principal-proof";
  try {
    const consent = await fetch(`${probe.origin}/authorize`);
    assert.equal(consent.headers.get("referrer-policy"), "same-origin");
    assert.equal(
      consent.headers.get("content-security-policy"),
      `default-src 'none'; style-src '${oauthUiStyleHash}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    );
    const consentHtml = await consent.text();
    assert.match(consentHtml, /action="\/authorize"/);
    assert.match(consentHtml, /Poros Access Token/);
    assert.match(consentHtml, /formnovalidate/);
    assert.match(consentHtml, /value="approve"/);
    assert.match(consentHtml, /value="deny"/);

    const denied = await browserSubmit(`${probe.origin}/authorize`, {
      decision: "deny",
    });
    assert.match(denied.href, /error=access_denied/);
    assert.match(denied.href, /state=client-state/);
    assert.equal(new URL(denied.href).origin, probe.directOrigin);
    assert.equal(denied.authorizeStatus, 200);
    assert.match(denied.authorizeCsp, /form-action 'none'/);
    assert.match(denied.authorizeCsp, /script-src 'nonce-[A-Za-z0-9_-]+'/);
    assert.equal(/unsafe-inline/.test(denied.authorizeCsp), false);
    assert.equal(probe.posts.at(-1)?.origin, probe.origin);
    assert.notEqual(probe.posts.at(-1)?.origin, "null");
    assert.equal(probe.posts.at(-1)?.credential, "");

    const approved = await browserSubmit(`${probe.origin}/authorize`, {
      decision: "approve",
      credential: proof,
    });
    assert.match(approved.href, /code=browser-fixture/);
    assert.match(approved.href, /state=client-state/);
    assert.equal(new URL(approved.href).origin, probe.directOrigin);
    assert.equal(probe.posts.at(-1)?.origin, probe.origin);
    assert.equal(probe.posts.at(-1)?.credential, proof);
    const direct = probe.traffic.find(
      (hit) => hit.role === "direct" && hit.url.startsWith("/land?code="),
    );
    assert.ok(direct, "direct callback was not requested");
    assert.equal(direct.method, "GET");
    assert.equal(direct.credential, false);
    assert.equal(direct.referer, null);
    assert.equal(direct.origin, null);

    const nullOrigin = await rejectProgrammatic(
      `${probe.origin}/authorize`,
      { decision: "approve", credential: proof },
      "null",
    );
    assert.equal(nullOrigin.status, 403);
    assert.equal((await nullOrigin.json()).error.code, "ORIGIN_NOT_ALLOWED");

    const crossOrigin = await rejectProgrammatic(
      `${probe.origin}/authorize`,
      { decision: "approve", credential: proof },
      "https://other.example",
    );
    assert.equal(crossOrigin.status, 403);
    assert.equal((await crossOrigin.json()).error.code, "ORIGIN_NOT_ALLOWED");

    const invalidMark = probe.traffic.length;
    await withChromePage(async (cdp) => {
      const loaded = cdp.once("Page.loadEventFired");
      await cdp.send("Page.navigate", {
        url: `${probe.origin}/authorize?redirect_uri=${encodeURIComponent("https://evil.example/phish")}`,
      });
      await loaded;
      const inspected = await cdp.send("Runtime.evaluate", {
        expression:
          '({ text: document.body ? document.body.innerText : "", button: Boolean(document.querySelector("button")) })',
        returnByValue: true,
      });
      assert.equal(inspected.result.value.button, false);
      assert.match(inspected.result.value.text, /invalid_request/);
    });
    assert.equal(
      since(probe, invalidMark).some((hit) => hit.role !== "authorize"),
      false,
    );

    const badMark = probe.traffic.length;
    const badCredential = await traceConsent(`${probe.origin}/authorize`, {
      decision: "approve",
      credential: "wrong-proof-value",
      until: (state) => state.authorizeStatus === 403,
      timeoutMs: 5000,
    });
    assert.equal(badCredential.violations.length, 0);
    assert.equal(badCredential.completionHref, "");
    const badHits = since(probe, badMark);
    assert.ok(
      badHits.some((hit) => hit.role === "authorize" && hit.method === "POST"),
    );
    assert.equal(
      badHits.some((hit) => hit.role !== "authorize"),
      false,
    );
    assert.equal(
      badHits.some((hit) => hit.url.includes("wrong-proof-value")),
      false,
    );

    const hopMark = probe.traffic.length;
    const hopped = await browserSubmit(
      `${probe.origin}/authorize?destination=relay`,
      { decision: "approve", credential: proof },
    );
    assert.equal(new URL(hopped.href).origin, probe.relayOrigin);
    assert.match(hopped.href, /code=browser-fixture/);
    assert.match(hopped.href, /state=client-state/);
    const hops = since(probe, hopMark);
    const relayHit = hops.find((hit) => hit.role === "relay");
    const doneHit = hops.find(
      (hit) => hit.role === "direct" && hit.url.startsWith("/done"),
    );
    assert.ok(relayHit && doneHit, "multi-hop callback did not finish");
    assert.equal(relayHit.method, "GET");
    assert.equal(relayHit.credential, false);
    assert.equal(relayHit.referer, null);
    assert.equal(doneHit.method, "GET");
    assert.equal(doneHit.credential, false);
    assert.equal(doneHit.referer, null);
    assert.match(doneHit.url, /code=browser-fixture/);
    assert.match(doneHit.url, /state=client-state/);
    assert.equal(
      hops
        .filter((hit) => hit.credential)
        .map((hit) => hit.role)
        .join(),
      "authorize",
    );

    const legacyMark = probe.traffic.length;
    const legacy = await traceConsent(
      `${probe.origin}/authorize?flow=legacy&destination=relay`,
      {
        decision: "approve",
        credential: proof,
        until: (state) => state.violations.length > 0,
        timeoutMs: 5000,
      },
    );
    assert.ok(
      legacy.violations.some((text) =>
        /Sending form data to 'http:\/\/127\.0\.0\.1:\d+\/authorize'/.test(
          text,
        ),
      ),
      `expected Chrome to cite /authorize, got ${legacy.violations.join(" | ")}`,
    );
    assert.ok(legacy.violations.some((text) => text.includes("form-action")));
    const legacyHits = since(probe, legacyMark);
    assert.ok(
      legacyHits.some(
        (hit) =>
          hit.role === "authorize" && hit.method === "POST" && hit.credential,
      ),
    );
    assert.ok(
      legacyHits.some(
        (hit) =>
          hit.role === "relay" && hit.method === "GET" && !hit.credential,
      ),
    );
    assert.equal(
      legacyHits.some((hit) => hit.url.startsWith("/done")),
      false,
    );
    assert.equal(
      legacy.documents.some((doc) => doc.url.includes("/done")),
      false,
    );

    const hostileName =
      '<img src=x onerror=alert(1)>' + "X".repeat(120);
    const hostileConsent = await fetch(
      `${probe.origin}/authorize?client_name=${encodeURIComponent(hostileName)}`,
    );
    const hostileHtml = await hostileConsent.text();
    assert.equal(hostileHtml.includes("<img src=x"), false);
    assert.match(hostileHtml, /&lt;img src=x/);

    await withChromePage(async (cdp) => {
      const violations = [];
      cdp.on("Log.entryAdded", (params) => {
        const text = String(params?.entry?.text ?? "");
        if (/content security policy/i.test(text)) violations.push(text);
      });
      const loaded = cdp.once("Page.loadEventFired");
      await cdp.send("Page.navigate", {
        url: `${probe.origin}/authorize?client_name=${encodeURIComponent(hostileName)}`,
      });
      await loaded;
      await delay(300);
      const metrics = await cdp.send("Runtime.evaluate", {
        expression: `({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          label: document.querySelector('label[for="credential"], .field-label')?.textContent || "",
          cancelWorks: Boolean(document.querySelector('button[value="deny"][formnovalidate]'))
        })`,
        returnByValue: true,
      });
      assert.equal(violations.length, 0, violations.join("\n"));
      assert.ok(metrics.result.value.scrollWidth <= metrics.result.value.clientWidth + 1);
      assert.match(metrics.result.value.label, /Poros Access Token/);
      assert.equal(metrics.result.value.cancelWorks, true);

      await cdp.send("Emulation.setEmulatedMedia", {
        media: "screen",
        features: [{ name: "prefers-color-scheme", value: "dark" }],
      });
      await delay(100);
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
      });
      await delay(100);
      const mobile = await cdp.send("Runtime.evaluate", {
        expression:
          "({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth })",
        returnByValue: true,
      });
      assert.ok(
        mobile.result.value.scrollWidth <= mobile.result.value.clientWidth + 1,
      );
    });

    // Cancel without filling the required credential field.
    const cancelledEmpty = await browserSubmit(`${probe.origin}/authorize`, {
      decision: "deny",
    });
    assert.match(cancelledEmpty.href, /error=access_denied/);

    await captureOauthScreenshots(probe.origin);

    console.log(
      "PASS: same-origin consent POST, direct and multi-hop callbacks, legacy form-action block, invalid credential and redirect, origin checks, UI/CSP screenshots",
    );
  } finally {
    await probe.close();
  }
}

async function captureOauthScreenshots(origin) {
  mkdirSync(screenshotDir, { recursive: true });
  const shots = [
    {
      name: "consent-desktop-light",
      url: `${origin}/screenshot/consent`,
      width: 1280,
      height: 900,
      scheme: "light",
      mobile: false,
    },
    {
      name: "consent-desktop-dark",
      url: `${origin}/screenshot/consent`,
      width: 1280,
      height: 900,
      scheme: "dark",
      mobile: false,
    },
    {
      name: "consent-mobile",
      url: `${origin}/screenshot/consent`,
      width: 390,
      height: 1200,
      scheme: "light",
      mobile: true,
    },
    {
      name: "completion-approved",
      url: `${origin}/screenshot/completion`,
      width: 1280,
      height: 900,
      scheme: "light",
      mobile: false,
    },
    {
      name: "error-access-denied",
      url: `${origin}/screenshot/error`,
      width: 1280,
      height: 900,
      scheme: "light",
      mobile: false,
    },
  ];
  for (const shot of shots) {
    await withChromePage(async (cdp) => {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: shot.width,
        height: shot.height,
        deviceScaleFactor: shot.mobile ? 2 : 1,
        mobile: shot.mobile,
      });
      await cdp.send("Emulation.setEmulatedMedia", {
        media: "screen",
        features: [{ name: "prefers-color-scheme", value: shot.scheme }],
      });
      const loaded = cdp.once("Page.loadEventFired");
      await cdp.send("Page.navigate", { url: shot.url });
      await loaded;
      await delay(200);
      const image = await cdp.send("Page.captureScreenshot", {
        format: "png",
        fromSurface: true,
      });
      const target = join(screenshotDir, `${shot.name}.png`);
      writeFileSync(target, Buffer.from(image.data, "base64"));
      // Sanitized copies for PR artifacts (no credentials present in fixtures).
      const artifactDir = "/opt/cursor/artifacts/oauth-ui-screenshots";
      mkdirSync(artifactDir, { recursive: true });
      writeFileSync(
        join(artifactDir, `${shot.name}.png`),
        Buffer.from(image.data, "base64"),
      );
    });
  }
  console.log(`Wrote OAuth UI screenshots to ${screenshotDir}`);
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
  assert.ok(
    origin && token && clientId,
    "Worker mode requires origin, token, client id",
  );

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

  const plain = new URLSearchParams(query);
  plain.set("code_challenge_method", "plain");
  const plainResponse = await fetch(`${origin}/authorize?${plain}`, {
    redirect: "manual",
  });
  assert.equal(plainResponse.status, 303);
  assert.equal(
    new URL(plainResponse.headers.get("location")).searchParams.get("error"),
    "invalid_request",
  );
  const invalidRedirect = new URLSearchParams(query);
  invalidRedirect.set("redirect_uri", "https://evil.example/callback");
  assert.equal(
    (await fetch(`${origin}/authorize?${invalidRedirect}`)).status,
    400,
  );

  const denyPage = await fetch(`${origin}/authorize?${query}`);
  assert.equal(denyPage.headers.get("referrer-policy"), "same-origin");
  assert.match(
    denyPage.headers.get("content-security-policy") ?? "",
    /form-action 'self'/,
  );
  const denied = await browserSubmit(`${origin}/authorize?${query}`, {
    decision: "deny",
  });
  assert.equal(denied.authorizeStatus, 200);
  assert.match(denied.href, /error=access_denied/);
  assert.equal(new URL(denied.href).origin, new URL(redirectUri).origin);

  const approvePage = await fetch(`${origin}/authorize?${query}`);
  assert.equal(approvePage.headers.get("referrer-policy"), "same-origin");
  const approved = await browserSubmit(`${origin}/authorize?${query}`, {
    decision: "approve",
    credential: token,
  });
  assert.equal(approved.authorizeStatus, 200);
  assert.match(approved.authorizeCsp, /form-action 'none'/);
  assert.match(approved.href, /[?&]code=/);
  assert.equal(new URL(approved.href).origin, new URL(redirectUri).origin);
  assert.equal(new URL(approved.href).pathname, new URL(redirectUri).pathname);
  assert.equal(approved.href.includes(token), false);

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

export { browserSubmit, rejectProgrammatic, runProbeSuite, runAgainstWorker };

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const mode = process.env.POROS_MCP_ORIGIN ? "worker" : "probe";
  try {
    if (mode === "worker") await runAgainstWorker();
    else await runProbeSuite();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
