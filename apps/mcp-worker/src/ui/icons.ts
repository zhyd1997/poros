import { raw } from "hono/html";

/** Temporary monochromatic π mark for the OAuth surfaces. */
export function porosMark() {
  return raw(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28" role="img" aria-hidden="true" focusable="false">
  <rect width="28" height="28" rx="7" fill="currentColor" opacity="0.08"/>
  <path fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" d="M8.2 9.2h11.6M11.2 9.2v10.1c0 1.35-.7 2.35-2.1 2.35M16.8 9.2v10.1c0 1.35.7 2.35 2.1 2.35"/>
</svg>`);
}
