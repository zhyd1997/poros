import { html } from "hono/html";
import { docsFooter, oauthDocument } from "./layout.js";

export type OAuthUiErrorKind =
  | "access_denied"
  | "invalid_request"
  | "temporarily_unavailable"
  | "session_consumed";

const COPY: Record<
  OAuthUiErrorKind,
  { title: string; what: string; next: string }
> = {
  access_denied: {
    title: "Access token rejected",
    what: "The Poros Access Token could not be verified, or it is not allowed to authorize this connection.",
    next: "Confirm the token with your Poros administrator, then restart the connection from the requesting application. Do not reuse this authorization page.",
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
  temporarily_unavailable: {
    title: "Authorization temporarily unavailable",
    what: "Poros could not complete authorization right now because the service is busy or temporarily unavailable.",
    next: "Wait a moment, then restart the connection from the requesting application.",
  },
};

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

export function prefersHtml(request: Request) {
  const accept = request.headers.get("accept") ?? "";
  if (!accept) return false;
  const htmlIndex = accept.indexOf("text/html");
  if (htmlIndex < 0) return false;
  const jsonIndex = accept.indexOf("application/json");
  if (jsonIndex < 0) return true;
  return htmlIndex <= jsonIndex;
}
