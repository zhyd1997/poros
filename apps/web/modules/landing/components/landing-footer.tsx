import type { FC } from "react";

import { siteLinks } from "../data/site-links";
import { PorosLogo } from "./poros-logo";

export const LandingFooter: FC = () => {
  return (
    <footer className="poros-section-border border-t">
      <div className="mx-auto flex max-w-6xl flex-col gap-4 px-4 py-8 text-sm text-[#555] sm:flex-row sm:items-center sm:justify-between md:px-6">
        <div className="flex items-center gap-2.5">
          <PorosLogo variant="mono" className="h-6 w-7 text-[#111]" />
          <span className="font-semibold text-[#111]">Poros</span>
        </div>
        <nav className="flex flex-wrap items-center gap-4" aria-label="Footer">
          <a
            href={siteLinks.license}
            target="_blank"
            rel="noopener noreferrer"
            className="hover:text-[#111]"
          >
            MIT License
          </a>
          <a
            href={siteLinks.docs}
            target="_blank"
            rel="noopener noreferrer"
            className="hover:text-[#111]"
          >
            Docs ↗
          </a>
          <a
            href={siteLinks.github}
            target="_blank"
            rel="noopener noreferrer"
            className="hover:text-[#111]"
          >
            GitHub ↗
          </a>
        </nav>
      </div>
    </footer>
  );
};
