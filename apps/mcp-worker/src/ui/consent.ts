import { html } from "hono/html";
import {
  OAUTH_SCOPE_OFFLINE_ACCESS,
  OAUTH_SCOPE_READ,
  OAUTH_SCOPE_SEARCH,
} from "../oauth-provider.js";
import {
  displayClientName,
  displayHostname,
  docsFooter,
  oauthDocument,
} from "./layout.js";

const SCOPE_COPY: Record<string, { label: string; description: string }> = {
  [OAUTH_SCOPE_READ]: {
    label: "Discover Poros tools",
    description: "Discover Poros tools and search capabilities.",
  },
  [OAUTH_SCOPE_SEARCH]: {
    label: "Search job opportunities",
    description:
      "Search job opportunities using your allocated provider quota.",
  },
  [OAUTH_SCOPE_OFFLINE_ACCESS]: {
    label: "Maintain connection",
    description:
      "Maintain the connection by obtaining new access tokens without repeated manual authorization. You can revoke this authorization at any time.",
  },
};

export type ConsentPageInput = {
  handle: string;
  clientName: string;
  redirectHost: string;
  scopes: string[];
};

function permissionItems(scopes: string[]) {
  const requested = scopes.filter((scope) => SCOPE_COPY[scope]);
  return requested.map((scope) => {
    const copy = SCOPE_COPY[scope]!;
    return html`<li>
      <span class="perm-label">${copy.label}</span>
      <span class="perm-desc">${copy.description}</span>
      <span class="perm-scope">${scope}</span>
    </li>`;
  });
}

export function consentDocument(input: ConsentPageInput) {
  const name = displayClientName(input.clientName);
  const host = displayHostname(input.redirectHost);
  const permissions = permissionItems(input.scopes);
  const showsSearch = input.scopes.includes(OAUTH_SCOPE_SEARCH);

  return oauthDocument({
    title: "Connect to Poros",
    body: html`
      <p class="eyebrow">Authorization</p>
      <h1>Connect to Poros</h1>
      <p class="lead">Connect your AI agent to global job opportunities.</p>

      <section class="section" aria-labelledby="client-heading">
        <h2 id="client-heading" class="section-title">Requesting client</h2>
        <ul class="meta-list">
          <li>
            <span class="meta-label">Client name</span>
            <span class="meta-value client-name" dir="auto">${name}</span>
          </li>
          <li>
            <span class="meta-label">Callback host</span>
            <span class="meta-value callback-host">${host}</span>
          </li>
        </ul>
        <p class="note">
          This client is requesting access to Poros. Dynamically registered
          client names are self-reported and are not verified identities.
        </p>
      </section>

      <section class="section" aria-labelledby="permissions-heading">
        <h2 id="permissions-heading" class="section-title">
          Requested permissions
        </h2>
        <ul class="perm-list">
          ${permissions}
        </ul>
        ${
          showsSearch
            ? html`<p class="note">
                Search operations may consume your allocated provider quota.
              </p>`
            : null
        }
      </section>

      <form method="post" action="/authorize" autocomplete="off">
        <input type="hidden" name="handle" value="${input.handle}" />
        <label class="field" for="credential">
          <span class="field-label">Poros Access Token</span>
          <span class="field-help" id="credential-help"
            >Enter the access token provided by your Poros administrator.</span
          >
          <input
            id="credential"
            type="password"
            name="credential"
            maxlength="512"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            required
            aria-describedby="credential-help"
          />
        </label>
        <div class="actions">
          <button
            class="btn btn-primary"
            type="submit"
            name="decision"
            value="approve"
          >
            Authorize
          </button>
          <button
            class="btn btn-secondary"
            type="submit"
            name="decision"
            value="deny"
            formnovalidate
          >
            Cancel
          </button>
        </div>
      </form>
      ${docsFooter()}
    `,
  });
}
