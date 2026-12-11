import { html, raw } from "hono/html";
import { porosMark } from "./icons.js";
import { oauthUiStyleElement } from "./styles.js";

export type OAuthPageOptions = {
  title: string;
  body: ReturnType<typeof html>;
  /** Extra head tags such as a navigation script. */
  head?: ReturnType<typeof html>;
};

function brandHeader() {
  return html`<div class="brand">
    <span class="brand-mark">${porosMark()}</span>
    <span class="brand-wordmark">Poros</span>
  </div>`;
}

export function oauthDocument(options: OAuthPageOptions) {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <meta name="color-scheme" content="light dark" />
        <title>${options.title}</title>
        ${raw(oauthUiStyleElement())} ${options.head ?? raw("")}
      </head>
      <body>
        <div class="page">
          <div class="shell">
            <div class="card">${brandHeader()}${options.body}</div>
          </div>
        </div>
      </body>
    </html>`;
}

export function docsFooter() {
  return html`<footer class="footer">
    <p>
      Authorization runs on the Poros origin. Tokens stay in this form and are
      not sent to the requesting application.
    </p>
    <p class="footer-links">
      <a
        href="https://github.com/zhyd1997/poros/blob/main/docs/oauth.md"
        rel="noreferrer noopener"
        referrerpolicy="no-referrer"
        >OAuth documentation</a
      >
      ·
      <a
        href="https://github.com/zhyd1997/poros"
        rel="noreferrer noopener"
        referrerpolicy="no-referrer"
        >GitHub</a
      >
    </p>
  </footer>`;
}

const BIDI_CONTROLS = /[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

function stripControlCharacters(value: string) {
  let cleaned = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) continue;
    cleaned += value[index];
  }
  return cleaned.replace(BIDI_CONTROLS, "").trim();
}

/** Sanitize self-reported client metadata for safe display. */
export function displayClientName(name: string) {
  const cleaned = stripControlCharacters(name);
  if (!cleaned) return "Unnamed OAuth client";
  return cleaned.length > 80 ? cleaned.slice(0, 77) + "…" : cleaned;
}

/** Show the full callback hostname; CSS wraps long values safely. */
export function displayHostname(host: string) {
  const cleaned = stripControlCharacters(host);
  if (!cleaned) return "unknown host";
  return cleaned;
}
