/**
 * Brand and asset sourcing inventory for the Poros marketing site.
 * Provider marks are shown text-only until official SVG/wordmarks are verified and stored under public/.
 */
export const brandInventory = [
  {
    asset: "Poros nested-arch logo",
    source: "Original SVG in apps/web/public/brand/",
    license: "MIT (repository)",
  },
  {
    asset: "Provider wordmarks",
    source:
      "Text-only per trademark policy; names match packages/providers catalog",
    license: "Third-party trademarks of respective owners",
  },
] as const;
