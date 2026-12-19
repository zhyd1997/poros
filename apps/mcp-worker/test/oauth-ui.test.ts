import { describe, expect, it } from "vitest";
import { consentDocument } from "../src/ui/consent.js";
import {
  oauthErrorDocument,
  oauthUiErrorFromAuthFailure,
  prefersHtml,
} from "../src/ui/error.js";
import { displayClientName, displayHostname } from "../src/ui/layout.js";
import { OAUTH_UI_CSS } from "../src/ui/styles.js";

function relativeLuminance(hex: string) {
  const raw = hex.replace("#", "");
  const channels = [0, 2, 4].map((offset) => {
    const value = Number.parseInt(raw.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrastRatio(foreground: string, background: string) {
  const left = relativeLuminance(foreground);
  const right = relativeLuminance(background);
  const lighter = Math.max(left, right);
  const darker = Math.min(left, right);
  return (lighter + 0.05) / (darker + 0.05);
}

function cssVar(block: string, name: string) {
  const match = block.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`));
  if (!match) throw new Error(`Missing ${name} in ${block.slice(0, 40)}`);
  return match[1]!;
}

describe("OAuth UI contrast", () => {
  it("keeps subtle text above WCAG AA on card surfaces", () => {
    const root = OAUTH_UI_CSS.slice(0, OAUTH_UI_CSS.indexOf("@media"));
    const dark = OAUTH_UI_CSS.slice(
      OAUTH_UI_CSS.indexOf("@media (prefers-color-scheme: dark)"),
    );
    const lightSubtle = cssVar(root, "--poros-subtle");
    const lightSurface = cssVar(root, "--poros-surface");
    const darkSubtle = cssVar(dark, "--poros-subtle");
    const darkSurface = cssVar(dark, "--poros-surface");
    expect(lightSubtle).toBe("#626262");
    expect(darkSubtle).toBe("#a3a3a3");
    expect(contrastRatio(lightSubtle, lightSurface)).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(contrastRatio(darkSubtle, darkSurface)).toBeGreaterThanOrEqual(4.5);
  });

  it("uses a 16px credential input on narrow viewports", () => {
    expect(OAUTH_UI_CSS).toMatch(
      /@media \(max-width: 479px\) \{[\s\S]*font-size: 16px;/,
    );
  });
});

describe("prefersHtml Accept negotiation", () => {
  const cases: Array<{ accept: string | null; html: boolean; label: string }> =
    [
      { accept: null, html: false, label: "missing Accept" },
      { accept: "", html: false, label: "empty Accept" },
      { accept: "application/json", html: false, label: "json only" },
      { accept: "text/html", html: true, label: "html only" },
      {
        accept: "text/html, application/json;q=0.9",
        html: true,
        label: "html preferred over json",
      },
      {
        accept: "application/json, text/html;q=0.8",
        html: false,
        label: "json preferred over html",
      },
      {
        accept: "text/html;q=0, application/json",
        html: false,
        label: "html excluded with q=0",
      },
      {
        accept: "text/*, application/json;q=0.5",
        html: true,
        label: "text/* wildcard",
      },
      {
        accept: "*/*",
        html: false,
        label: "wildcard alone stays on json default",
      },
      {
        accept: "application/json;q=0.1, text/html;q=0.1",
        html: false,
        label: "equal q keeps first listed supported type",
      },
      {
        accept: "text/html;q=0.1, application/json;q=0.1",
        html: true,
        label: "equal q with html first",
      },
      {
        accept: "text/plain, application/xml",
        html: false,
        label: "unsupported types",
      },
      {
        accept: "TEXT/HTML;Q=0.9, application/json;q=0.8",
        html: true,
        label: "case-insensitive type and q",
      },
      {
        accept: "application/json;q=abc, text/html;q=0.2",
        html: false,
        label: "malformed json q treated as 1",
      },
    ];

  for (const entry of cases) {
    it(entry.label, () => {
      const headers = new Headers();
      if (entry.accept !== null) headers.set("accept", entry.accept);
      expect(
        prefersHtml(
          new Request("https://poros.example/authorize", { headers }),
        ),
      ).toBe(entry.html);
    });
  }
});

describe("oauthUiErrorFromAuthFailure", () => {
  it("prefers structured authenticator codes over status alone", () => {
    expect(
      oauthUiErrorFromAuthFailure({
        status: 503,
        code: "AUTHENTICATION_FAILED",
      }),
    ).toBe("access_denied");
    expect(
      oauthUiErrorFromAuthFailure({
        status: 401,
        code: "GATEWAY_UNAVAILABLE",
      }),
    ).toBe("temporarily_unavailable");
    expect(
      oauthUiErrorFromAuthFailure({ status: 429, code: "QUOTA_EXCEEDED" }),
    ).toBe("rate_limited");
    expect(
      oauthUiErrorFromAuthFailure({ status: 504, code: "REQUEST_TIMEOUT" }),
    ).toBe("verification_timeout");
    expect(
      oauthUiErrorFromAuthFailure({
        status: 409,
        code: "PROTOCOL_INCOMPATIBLE",
      }),
    ).toBe("protocol_incompatible");
    expect(
      oauthUiErrorFromAuthFailure({
        status: 403,
        code: "AUTHORIZATION_FAILED",
      }),
    ).toBe("authorization_denied");
    expect(
      oauthUiErrorFromAuthFailure({ status: 408, code: "REQUEST_CANCELLED" }),
    ).toBe("authorization_interrupted");
  });

  it("falls back to HTTP status when no code is present", () => {
    expect(oauthUiErrorFromAuthFailure({ status: 401 })).toBe("access_denied");
    expect(oauthUiErrorFromAuthFailure({ status: 403 })).toBe(
      "authorization_denied",
    );
    expect(oauthUiErrorFromAuthFailure({ status: 408 })).toBe(
      "authorization_interrupted",
    );
    expect(oauthUiErrorFromAuthFailure({ status: 409 })).toBe(
      "protocol_incompatible",
    );
    expect(oauthUiErrorFromAuthFailure({ status: 429 })).toBe("rate_limited");
    expect(oauthUiErrorFromAuthFailure({ status: 503 })).toBe(
      "temporarily_unavailable",
    );
    expect(oauthUiErrorFromAuthFailure({ status: 504 })).toBe(
      "verification_timeout",
    );
  });

  it("avoids telling users to replace a token when the gateway is down", async () => {
    const html = String(
      await oauthErrorDocument({ kind: "temporarily_unavailable" }),
    );
    expect(html).toContain("temporarily unavailable");
    expect(html).toContain("same Poros Access Token");
    expect(html).not.toMatch(/invalid, expired, or revoked/i);
    expect(html).not.toMatch(
      /Confirm the token with your Poros administrator/i,
    );
  });
});

describe("client identity presentation", () => {
  it("shows the full callback hostname without truncation", () => {
    const host = `${"a".repeat(40)}.${"b".repeat(40)}.example`;
    expect(displayHostname(host)).toBe(host);
    expect(displayHostname(host)).not.toContain("…");
  });

  it("strips bidirectional controls from self-reported client names", () => {
    const poisoned = "Safe\u202Etxt.gpj";
    expect(displayClientName(poisoned)).toBe("Safetxt.gpj");
    expect(displayClientName("\u2066evil\u2069")).toBe("evil");
  });

  it("keeps the unverified-identity disclosure and escapes hostile metadata", async () => {
    const longHost = `${"callback-".repeat(12)}.example`;
    const html = String(
      await consentDocument({
        handle: "handle",
        clientName: "<img src=x onerror=alert(1)>" + "\u202E" + "X".repeat(100),
        redirectHost: longHost,
        scopes: ["poros:read", "poros:search", "offline_access"],
      }),
    );
    expect(html).toContain("are not verified identities");
    expect(html).toContain(longHost);
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x");
    expect(html).toContain("Discover Poros tools");
    expect(html).toContain("Search job opportunities");
    expect(html).toContain("Maintain connection");
    expect(html).toContain("obtaining new access tokens");
    expect(html).toContain("revoke this authorization");
    expect(html).toContain("poros:read");
    expect(html).toContain("poros:search");
    expect(html).toContain("offline_access");
    expect(html).toContain("allocated provider quota");

    const withoutOfflineHtml = String(
      await consentDocument({
        handle: "handle",
        clientName: "Access Token Only Client",
        redirectHost: "client.example",
        scopes: ["poros:read", "poros:search"],
      }),
    );
    expect(withoutOfflineHtml).toContain("Discover Poros tools");
    expect(withoutOfflineHtml).toContain("Search job opportunities");
    expect(withoutOfflineHtml).not.toContain("Maintain connection");
    expect(withoutOfflineHtml).not.toContain("offline_access");
  });
});
