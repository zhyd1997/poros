/**
 * Trusted OAuth UI stylesheet. Hashed into CSP style-src; keep byte-stable.
 */
export const OAUTH_UI_CSS = /* css */ `:root {
  color-scheme: light dark;
  --poros-bg: #f7f7f5;
  --poros-surface: #ffffff;
  --poros-text: #171717;
  --poros-muted: #5c5c5c;
  --poros-subtle: #626262;
  --poros-border: #e4e4e1;
  --poros-border-strong: #d0d0cb;
  --poros-focus: #171717;
  --poros-primary: #171717;
  --poros-primary-text: #ffffff;
  --poros-secondary-bg: transparent;
  --poros-secondary-text: #171717;
  --poros-danger: #b42318;
  --poros-success: #067647;
  --poros-shadow: 0 1px 2px rgba(23, 23, 23, 0.04), 0 8px 24px rgba(23, 23, 23, 0.04);
  --poros-radius: 10px;
  --poros-font: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI",
    Roboto, "Helvetica Neue", Arial, sans-serif;
  --poros-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono",
    "Courier New", monospace;
}

@media (prefers-color-scheme: dark) {
  :root {
    --poros-bg: #0f0f0f;
    --poros-surface: #171717;
    --poros-text: #f5f5f4;
    --poros-muted: #a3a3a3;
    --poros-subtle: #a3a3a3;
    --poros-border: #2a2a2a;
    --poros-border-strong: #3f3f3f;
    --poros-focus: #f5f5f4;
    --poros-primary: #f5f5f4;
    --poros-primary-text: #171717;
    --poros-secondary-text: #f5f5f4;
    --poros-danger: #f97066;
    --poros-success: #47cd89;
    --poros-shadow: 0 1px 2px rgba(0, 0, 0, 0.35), 0 12px 32px rgba(0, 0, 0, 0.35);
  }
}

*,
*::before,
*::after {
  box-sizing: border-box;
}

html {
  -webkit-text-size-adjust: 100%;
}

body {
  margin: 0;
  min-height: 100vh;
  font-family: var(--poros-font);
  font-size: 15px;
  line-height: 1.5;
  color: var(--poros-text);
  background: var(--poros-bg);
}

a {
  color: inherit;
}

a:focus-visible,
button:focus-visible,
input:focus-visible {
  outline: 2px solid var(--poros-focus);
  outline-offset: 2px;
}

.page {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 32px 20px;
}

.shell {
  width: 100%;
  max-width: 440px;
}

.card {
  background: var(--poros-surface);
  border: 1px solid var(--poros-border);
  border-radius: var(--poros-radius);
  box-shadow: var(--poros-shadow);
  padding: 28px 28px 24px;
}

.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0 0 20px;
}

.brand-mark {
  display: inline-flex;
  width: 28px;
  height: 28px;
  flex: 0 0 auto;
  color: var(--poros-text);
}

.brand-mark svg {
  display: block;
  width: 28px;
  height: 28px;
}

.brand-wordmark {
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.eyebrow {
  margin: 0 0 8px;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--poros-subtle);
}

h1 {
  margin: 0 0 8px;
  font-size: 22px;
  line-height: 1.25;
  letter-spacing: -0.02em;
  font-weight: 650;
}

.lead {
  margin: 0 0 22px;
  color: var(--poros-muted);
}

.section {
  margin: 0 0 20px;
}

.section-title {
  margin: 0 0 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--poros-text);
}

.meta-list,
.perm-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.meta-list li,
.perm-list li {
  margin: 0;
  padding: 10px 0;
  border-top: 1px solid var(--poros-border);
}

.meta-list li:last-child,
.perm-list li:last-child {
  border-bottom: 1px solid var(--poros-border);
}

.meta-label,
.perm-label {
  display: block;
  font-size: 13px;
  font-weight: 600;
}

.meta-value,
.perm-desc {
  display: block;
  margin-top: 2px;
  color: var(--poros-muted);
  font-size: 13px;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.client-name,
.callback-host {
  font-family: var(--poros-mono);
  font-size: 12.5px;
  unicode-bidi: isolate;
}

.perm-scope {
  display: block;
  margin-top: 4px;
  font-family: var(--poros-mono);
  font-size: 11.5px;
  color: var(--poros-subtle);
}

.note {
  margin: 12px 0 0;
  font-size: 12.5px;
  color: var(--poros-subtle);
}

.field {
  display: block;
  margin: 0 0 18px;
}

.field-label {
  display: block;
  margin-bottom: 6px;
  font-size: 13px;
  font-weight: 600;
}

.field-help {
  display: block;
  margin: 0 0 8px;
  font-size: 12.5px;
  color: var(--poros-muted);
}

.field input[type="password"],
.field input[type="text"] {
  width: 100%;
  min-height: 44px;
  padding: 10px 12px;
  border: 1px solid var(--poros-border-strong);
  border-radius: 8px;
  background: var(--poros-bg);
  color: var(--poros-text);
  font: inherit;
}

.field input::placeholder {
  color: var(--poros-subtle);
}

.actions {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 8px;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  width: 100%;
  padding: 10px 14px;
  border-radius: 8px;
  border: 1px solid transparent;
  font: inherit;
  font-weight: 600;
  cursor: pointer;
  text-decoration: none;
}

.btn-primary {
  background: var(--poros-primary);
  color: var(--poros-primary-text);
  border-color: var(--poros-primary);
}

.btn-secondary {
  background: var(--poros-secondary-bg);
  color: var(--poros-secondary-text);
  border-color: var(--poros-border-strong);
}

.footer {
  margin: 18px 4px 0;
  font-size: 12px;
  color: var(--poros-subtle);
  text-align: center;
}

.footer a {
  color: var(--poros-muted);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.footer-links {
  margin-top: 6px;
}

.status {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 10px;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.03em;
  text-transform: uppercase;
}

.status-ok {
  color: var(--poros-success);
}

.status-warn {
  color: var(--poros-danger);
}

.status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: currentColor;
}

.progress {
  margin: 18px 0 0;
  height: 3px;
  border-radius: 999px;
  background: var(--poros-border);
  overflow: hidden;
}

.progress > span {
  display: block;
  width: 40%;
  height: 100%;
  background: var(--poros-text);
  transform-origin: left center;
  animation: poros-progress 1.1s ease-in-out infinite;
}

@media (prefers-reduced-motion: reduce) {
  .progress > span {
    width: 100%;
    animation: none;
    opacity: 0.45;
  }
}

@keyframes poros-progress {
  0% {
    transform: translateX(-120%) scaleX(0.4);
  }
  50% {
    transform: translateX(40%) scaleX(1);
  }
  100% {
    transform: translateX(220%) scaleX(0.4);
  }
}

.request-id {
  margin-top: 14px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px dashed var(--poros-border-strong);
  font-family: var(--poros-mono);
  font-size: 12px;
  color: var(--poros-muted);
  word-break: break-all;
}

@media (max-width: 479px) {
  .field input[type="password"],
  .field input[type="text"] {
    font-size: 16px;
  }
}

@media (min-width: 480px) {
  .actions {
    flex-direction: row;
  }

  .actions .btn {
    flex: 1 1 0;
  }
}
`;

let cachedStyleHash: string | undefined;

/** Exact style element whose text content matches {@link OAUTH_UI_CSS}. */
export function oauthUiStyleElement() {
  return `<style>${OAUTH_UI_CSS}</style>`;
}

/** CSP style-src token for the trusted stylesheet (sha256-<base64>). */
export async function oauthUiStyleHash(): Promise<string> {
  if (cachedStyleHash) return cachedStyleHash;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(OAUTH_UI_CSS),
  );
  let binary = "";
  for (const byte of new Uint8Array(digest))
    binary += String.fromCharCode(byte);
  cachedStyleHash = "sha256-" + btoa(binary);
  return cachedStyleHash;
}
