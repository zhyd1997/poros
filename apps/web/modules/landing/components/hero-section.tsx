import { ArrowRight, Terminal } from "lucide-react";
import Link from "next/link";
import type { FC } from "react";

import { siteLinks } from "../data/site-links";
import { HeroArtwork } from "../artwork/hero-artwork";

export const HeroSection: FC = () => {
  return (
    <section className="poros-section-border border-b">
      <div className="mx-auto grid max-w-6xl gap-10 px-4 py-12 md:grid-cols-2 md:items-center md:gap-8 md:px-6 md:py-16 lg:py-20">
        <div className="flex flex-col gap-6">
          <p className="poros-label flex items-center gap-2 text-[#333]">
            <span className="poros-accent-dot" aria-hidden>
              ■
            </span>
            OPEN SOURCE / MIT
          </p>
          <h1 className="text-4xl font-semibold leading-[1.05] tracking-tight md:text-5xl lg:text-[3.25rem]">
            The open-source job search engine for AI agents
            <span className="poros-accent-dot">.</span>
          </h1>
          <p className="max-w-xl text-base leading-relaxed text-[#444] md:text-lg">
            Search multiple sources, merge duplicates, and rank jobs through one
            MCP server.
          </p>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <Link
              href={siteLinks.quickStart}
              className="poros-btn-primary inline-flex items-center justify-center gap-2 rounded-full px-6 py-3 text-sm font-medium transition-opacity"
            >
              Get started
              <ArrowRight className="h-4 w-4" aria-hidden />
            </Link>
            <Link
              href={siteLinks.selfHosting}
              className="poros-btn-secondary inline-flex items-center justify-center gap-2 rounded-full px-6 py-3 text-sm font-medium"
            >
              <Terminal className="h-4 w-4" aria-hidden />
              Self-host
            </Link>
          </div>
        </div>

        <div className="min-h-[280px] md:min-h-[360px] lg:min-h-[420px]">
          <HeroArtwork className="h-full min-h-[280px] rounded-sm border border-[#ebe8e3] bg-[#fbfbfa] md:min-h-[360px]" />
        </div>
      </div>
    </section>
  );
};
