import { html, raw } from "hono/html";
import { oauthDocument } from "./layout.js";

export type CompletionOutcome = "approved" | "denied";

export function completionDocument(
  redirectTo: string,
  nonce: string,
  outcome: CompletionOutcome,
  serializedTarget: string,
) {
  const approved = outcome === "approved";
  return oauthDocument({
    title: approved ? "Authorization approved" : "Authorization cancelled",
    head: html`<script nonce="${nonce}">
      location.replace(${raw(serializedTarget)});
    </script>`,
    body: html`
      <p
        class="status ${approved ? "status-ok" : "status-warn"}"
        role="status"
        aria-live="polite"
      >
        <span class="status-dot" aria-hidden="true"></span>
        ${approved ? "Approved" : "Cancelled"}
      </p>
      <h1>
        ${approved ? "Authorization approved" : "Authorization cancelled"}
      </h1>
      <p class="lead">Returning you to the requesting application…</p>
      <p>
        <a class="btn btn-primary" href="${redirectTo}" rel="noreferrer"
          >Continue</a
        >
      </p>
      ${
        approved
          ? html`<div class="progress" aria-hidden="true"><span></span></div>`
          : null
      }
      <p class="note">
        If nothing happens, use Continue. The requesting application still needs
        to finish exchanging the authorization response.
      </p>
    `,
  });
}

export function completionOutcomeFromRedirect(
  redirectTo: string,
): CompletionOutcome {
  try {
    const url = new URL(redirectTo);
    if (url.searchParams.has("error")) return "denied";
  } catch {
    // Invalid URLs are rejected before rendering.
  }
  return "approved";
}
