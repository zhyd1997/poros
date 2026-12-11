/**
 * Entry used by the OAuth browser regression script to render production UI
 * templates without duplicating consent, completion, or error HTML.
 */
export { completionDocument } from "../src/ui/completion.js";
export { consentDocument } from "../src/ui/consent.js";
export {
  oauthErrorDocument,
  oauthUiErrorFromAuthFailure,
  prefersHtml,
  type OAuthUiErrorKind,
} from "../src/ui/error.js";
export { displayClientName, displayHostname } from "../src/ui/layout.js";
export { OAUTH_UI_CSS, oauthUiStyleHash } from "../src/ui/styles.js";
