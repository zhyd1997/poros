# HiringCafe

Verified against the publisher's connector documentation, terms, and HiringCafe
plugin manifest and skill on 2026-12-06.

## Integration methods

For interactive job search, prefer the publisher's
`hiringcafe:hiringcafe-job-search` skill when available. It ships with the
HiringCafe plugin. Consult its current tool schemas for that workflow.
HiringCafe documents remote MCP connectors for ChatGPT and Claude. Public
search needs no sign-in. Optional account tools use OAuth and are outside
the Poros public-job use case. [Documentation](https://hiringcafe.com/documentation),
[ChatGPT connector](https://hiringcafe.com/documentation/hiringcafe-chatgpt-app),
and [Claude connector](https://hiringcafe.com/documentation/hiringcafe-claude-connector).

## Verified connector behavior

- The ChatGPT connector supports keywords, location, workplace type,
  employment type, posted age, and disclosed pay filters. Search can return
  one job per company. Its documented limit is 1–25 with a default of 20.
  Results include IDs and links. A details tool accepts a job ID or HiringCafe
  slug. Follow the plugin skill for rendering and preserving returned links.
  [Search and result details](https://hiringcafe.com/documentation/hiringcafe-chatgpt-app).
- MCP exposes a machine-readable tool inventory through `tools/list`.
  A result limit and a full-results URL do not establish a continuation
  contract for a server-side adapter. The Claude connector documents per-IP
  throttling and HTTP 429 with Retry-After. A numerical allowance, a
  per-record credit schedule, and commercial API pricing remain unverified.
  [Claude connector](https://hiringcafe.com/documentation/hiringcafe-claude-connector).

## Poros decision and open questions

The published terms permit personal use and prohibit copying, republication,
sale, sublicensing and redistribution of website material. The connector
documentation points to those terms. Keep a production Poros provider disabled
unless HiringCafe supplies a supported programmatic interface and written
rights covering the intended commercial use, caching, display, attribution,
and redistribution. Do not scrape the site, replay private web requests, or
treat MCP search output as a licensed data feed.
[Terms, section 6](https://hiringcafe.com/terms-and-conditions).

A public commercial REST contract, OpenAPI document, provider TypeScript SDK,
and official `llms.txt` were not verified. Request the service authentication,
paging and response schemas, rate card, retention period, and removal rules
if pursuing a partnership. Until then, use synthetic data for design work and
leave any proposed field mappings unverified.
