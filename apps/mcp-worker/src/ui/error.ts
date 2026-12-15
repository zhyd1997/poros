import { accepts } from "hono/accepts";
import { html } from "hono/html";
import { docsFooter, oauthDocument } from "./layout.js";

export type OAuthUiErrorKind =
  | "access_denied"
  | "authorization_denied"
  | "authorization_interrupted"
  | "protocol_incompatible"
  | "rate_limited"
  | "temporarily_unavailable"
  | "verification_timeout"
  | "invalid_request"
  | "session_consumed";

const COPY: Record<
  OAuthUiErrorKind,
  { title: string; what: string; next: string }
> = {
  access_denied: {
    title: "Access token rejected",
    what: "The Poros Access Token is invalid, expired, or revoked, so it cannot authorize this connection.",
    next: "Confirm the token with your Poros administrator, then restart the connection from the requesting application. Do not reuse this authorization page.",
  },
  authorization_denied: {
    title: "Authorization denied",
    what: "This Poros Access Token is valid but is not allowed to authorize this connection.",
    next: "Ask your Poros administrator to grant the required access, then restart the connection from the requesting application. Do not reuse this authorization page.",
  },
  authorization_interrupted: {
    title: "Authorization interrupted",
    what: "Authorization stopped before verification finished, usually because the request was cancelled.",
    next: "Restart the connection from the requesting application to begin a fresh authorization request.",
  },
  protocol_incompatible: {
    title: "Authorization service misconfigured",
    what: "Poros could not complete authorization because the authorization service configuration is incompatible.",
    next: "Contact your Poros administrator. Restart the connection from the requesting application after the configuration is corrected. Do not reuse this authorization page.",
  },
  rate_limited: {
    title: "Authorization rate limited",
    what: "Too many authorization attempts were made, or the allocated authorization quota was exceeded.",
    next: "Wait a short time, then restart the connection from the requesting application. Do not reuse this authorization page.",
  },
  temporarily_unavailable: {
    title: "Authorization temporarily unavailable",
    what: "Poros could not verify authorization right now because the authorization service is temporarily unavailable. Your access token was not rejected as invalid.",
    next: "Wait a moment, then restart the connection from the requesting application using the same Poros Access Token. Do not reuse this authorization page.",
  },
  verification_timeout: {
    title: "Authorization verification timed out",
    what: "Poros could not finish verifying the Poros Access Token before the request deadline. Your access token was not rejected as invalid.",
    next: "Wait a moment, then restart the connection from the requesting application using the same Poros Access Token. Do not reuse this authorization page.",
  },
  invalid_request: {
    title: "Authorization request invalid",
    what: "This authorization session is missing, expired, or was already used.",
    next: "Return to the requesting application and start a new connection. Submitting this page again will not work.",
  },
  session_consumed: {
    title: "Authorization session already used",
    what: "This one-time authorization handle was already consumed, so the request cannot continue from here.",
    next: "Restart the connection from the requesting application to begin a fresh authorization request.",
  },
};

/** Map authenticator failure codes/status onto browser-facing error copy. */
export function oauthUiErrorFromAuthFailure(failure: {
  readonly status: number;
  readonly code?: string;
}): OAuthUiErrorKind {
  switch (failure.code) {
    case "AUTHENTICATION_FAILED":
      return "access_denied";
    case "AUTHORIZATION_FAILED":
      return "authorization_denied";
    case "REQUEST_CANCELLED":
      return "authorization_interrupted";
    case "PROTOCOL_INCOMPATIBLE":
      return "protocol_incompatible";
    case "RATE_LIMIT_EXCEEDED":
    case "QUOTA_EXCEEDED":
      return "rate_limited";
    case "GATEWAY_UNAVAILABLE":
    case "SERVICE_UNAVAILABLE":
      return "temporarily_unavailable";
    case "REQUEST_TIMEOUT":
      return "verification_timeout";
    default:
      break;
  }
  switch (failure.status) {
    case 401:
      return "access_denied";
    case 403:
      return "authorization_denied";
    case 408:
      return "authorization_interrupted";
    case 409:
      return "protocol_incompatible";
    case 429:
      return "rate_limited";
    case 504:
      return "verification_timeout";
    case 503:
    default:
      return "temporarily_unavailable";
  }
}

export type OAuthErrorPageInput = {
  kind: OAuthUiErrorKind;
  requestId?: string;
};

export function oauthErrorDocument(input: OAuthErrorPageInput) {
  const copy = COPY[input.kind];
  return oauthDocument({
    title: copy.title,
    body: html`
      <p class="status status-warn" role="alert">
        <span class="status-dot" aria-hidden="true"></span>
        Authorization error
      </p>
      <h1>${copy.title}</h1>
      <p class="lead">${copy.what}</p>
      <p>${copy.next}</p>
      ${
        input.requestId
          ? html`<p class="request-id">
              Request ID: <span>${input.requestId}</span>
            </p>`
          : null
      }
      ${docsFooter()}
    `,
  });
}

/**
 * Prefer HTML only when Accept negotiation clearly selects text/html.
 * Missing or ambiguous Accept headers stay on JSON.
 */
export function prefersHtml(request: Request) {
  // Hono's accepts() only reads c.req.header(); avoid depending on a full Context.
  const context = {
    req: {
      header: (name: string) => request.headers.get(name) ?? undefined,
    },
  } as Parameters<typeof accepts>[0];
  return (
    accepts(context, {
      header: "Accept",
      supports: ["text/html", "application/json"],
      default: "application/json",
    }) === "text/html"
  );
}
